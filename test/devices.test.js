import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DEVHUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'devhub-config-'))
process.env.DEVHUB_STATE_DIR = mkdtempSync(join(tmpdir(), 'devhub-state-'))

/** Ein adb, das ein Testgerät und ein Alltagstelefon vorspielt. Kein Test darf ein echtes Gerät anfassen. */
const adb = join(mkdtempSync(join(tmpdir(), 'devhub-adb-')), 'adb')
writeFileSync(
  adb,
  `#!/bin/sh
if [ "$1" = devices ]; then
  printf 'List of devices attached\\nTEST1 device usb:1 model:Eins\\nALLTAG device usb:2 model:Zwei\\n10.0.0.5:5555 device model:Eins\\n'
  exit 0
fi
if [ "$3" = exec-out ]; then echo $2 >>"$0.bilder"; base64 -d <<B64
iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==
B64
exit 0; fi
serial=$2; [ "$serial" = 10.0.0.5:5555 ] && serial=TEST1
case "$4" in
  *ro.serialno*) echo $serial ;;
  *manufacturer*) printf 'Hersteller\\n%s\\n12\\n' $serial ;;
  *SurfaceFlinger*) echo '   powerMode=On (2)' ;;
  *'dumpsys window'*) [ $serial = ALLTAG ] && echo ' isKeyguardShowing=true' || echo ' isKeyguardShowing=false' ;;
  *'dumpsys power'*) echo 'mWakefulness=Awake mStayOn=false' ;;
  *stay_on*) echo 0 ;;
esac
`
)
chmodSync(adb, 0o755)
process.env.ADB = adb
process.env.SCRCPY = '/usr/bin/true'

const parse = await import('../src/devices/parse.js')
const { listDevices, markAsTest, screenshot, setDisplay } = await import('../src/devices/index.js')
const { activeClaims, claim, release } = await import('../src/devices/claims.js')
const { createHub } = await import('../src/server/index.js')
const registryStore = await import('../src/registry.js')

const android = () => listDevices({ apple: false })
const byId = async (id) => (await android()).find((d) => d.id === id)

test('trennt bereit, dunkel, gesperrt und nicht erreichbar', () => {
  const { readiness } = parse
  assert.equal(readiness({ reachable: false }), 'nicht erreichbar')
  assert.equal(readiness({ reachable: true, locked: true, panel: 'off' }), 'gesperrt')
  assert.equal(readiness({ reachable: true, locked: false, panel: 'off', awake: true }), 'dunkel')
  assert.equal(readiness({ reachable: true, locked: false, panel: 'on', awake: false }), 'dunkel')
  assert.equal(readiness({ reachable: true, locked: false, panel: 'on', awake: true }), 'bereit')
  assert.equal(readiness({ reachable: true, locked: null, panel: 'on' }), 'unklar', 'unbekannte Sperre ist kein „bereit"')
})

test('liest Panel, Sperre und devicectl, und hält keine Antwort für keine Aussage', () => {
  assert.equal(parse.parsePanelPower('   powerMode=Off (0)\n'), 'off')
  assert.equal(parse.parsePanelPower(''), null)
  assert.equal(parse.parseLocked('  isKeyguardShowing=true\n'), true)
  assert.equal(parse.parseLocked(''), null)
  assert.equal(parse.parseLockState('{"result":{"passcodeRequired":false}}'), false)
  assert.equal(parse.parseLockState('{"error":{}}'), null)
})

test('der Wächter startet nach einem Wackler neu und gibt nach langem Abriss auf', () => {
  const { keeperStep, RECONNECT_MS } = parse
  assert.equal(keeperStep({ connected: true, goneMs: 5000, shortRuns: 1 }), 'restart')
  assert.equal(keeperStep({ connected: false, goneMs: 5000, shortRuns: 0 }), 'wait')
  assert.equal(keeperStep({ connected: true, goneMs: RECONNECT_MS + 1, shortRuns: 0 }), 'quit')
  assert.equal(keeperStep({ connected: true, goneMs: 5000, shortRuns: 3 }), 'quit')
})

test('zählt ein Telefon an Kabel und Netz einmal, das Kabel gewinnt', async () => {
  const devices = await android()
  assert.deepEqual(devices.map((d) => [d.id, d.serial, d.state]), [
    ['TEST1', 'TEST1', 'bereit'],
    ['ALLTAG', 'ALLTAG', 'gesperrt']
  ])
  assert.equal(devices[0].routes.length, 2)
})

test('rät bei mehreren Geräten nicht', async () => {
  const devices = await android()
  assert.throws(() => parse.selectDevice(devices, undefined), /Mehrere/)
  assert.throws(() => parse.selectDevice(devices, 'hersteller'), /mehrere/)
  assert.equal(parse.selectDevice(devices, 'alltag').id, 'ALLTAG')
})

test('eine fremde Belegung hält Belegen, Freigeben und Schalten ab', async () => {
  const device = await byId('TEST1')
  await claim(device, { owner: '/a', note: 'Messung' })
  await assert.rejects(claim(device, { owner: '/b' }), { status: 409 })
  await assert.rejects(release(device, { owner: '/b' }), /Messung/)
  await assert.rejects(setDisplay(device, 'on', { owner: '/b' }), { status: 409 })
  assert.equal((await byId('TEST1')).claim.owner, '/a')
  await release(device, { owner: '/a' })
  assert.deepEqual(activeClaims(), {})
})

test('von zwei gleichzeitigen Belegungen gewinnt genau eine', async () => {
  const device = await byId('TEST1')
  const results = await Promise.allSettled([claim(device, { owner: '/a' }), claim(device, { owner: '/b' })])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  await release(device, { owner: '', force: true })
})

test('eine abgelaufene Belegung sperrt niemanden', async () => {
  const device = await byId('TEST1')
  await claim(device, { owner: '/a', hours: 1 })
  assert.deepEqual(activeClaims(Date.now() + 3601_000), {})
  await release(device, { owner: '/a' })
})

test('dunkel bleibt nur ein eingetragenes Testgerät, und nur wenn es nicht einschläft', async () => {
  await assert.rejects(setDisplay(await byId('TEST1'), 'off', { owner: '/a' }), /kein Testgerät/)
  await markAsTest(await byId('TEST1'), true)
  const device = await byId('TEST1')
  assert.match(device.problem, /Aktiv lassen/)
  await assert.rejects(setDisplay(device, 'off', { owner: '/a' }), /einschlafen/)
  await markAsTest(await byId('ALLTAG'), true)
  await assert.rejects(setDisplay(await byId('ALLTAG'), 'off', { owner: '/a' }), /gesperrt/)
  registryStore.save(registryStore.load())
  assert.deepEqual(registryStore.load().settings.devices.test, ['TEST1', 'ALLTAG'])
})

test('ein Bildschirmfoto kommt als JPEG und achtet die Belegung', async () => {
  const device = (await android()).find((d) => d.id === 'TEST1')
  await claim(device, { owner: '/a', note: 'Messung' })
  await assert.rejects(screenshot(device, { owner: '/b' }), { status: 409 })
  const jpeg = await screenshot(device, { owner: '/b', force: true })
  assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff])
  await release(device, { owner: '/a' })
  await assert.rejects(screenshot({ ...device, screenshot: false }, { owner: '/b' }), /keine Bildschirmfotos/)
})

test('die Schnittstelle meldet eine fremde Belegung als 409 und ein fremdes Gerät als 404', async (t) => {
  const server = createHub()
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  const post = (path, body) =>
    fetch(`http://127.0.0.1:${server.address().port}/api/devices/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
  assert.equal((await post('TEST1/claim', { owner: '/a', note: 'x' })).status, 200)
  assert.equal((await post('TEST1/display', { display: 'on' })).status, 409)
  assert.equal((await post('TEST1/release', { owner: '/a' })).status, 200)
  const android = await (await fetch(`http://127.0.0.1:${server.address().port}/api/devices?apple=0`)).json()
  assert.deepEqual(android.devices.map((d) => d.platform), ['android', 'android'])
  assert.equal((await post('GIBTSNICHT/release', {})).status, 404)
})

test('die Fernbedienung sagt, wer das Gerät belegt und bis wann, ohne den Pfad', async (t) => {
  const { createCode, createRemote } = await import('../src/remote.js')
  const server = createRemote({ overview: async () => ({}), forgetOverview() {}, monitors: { state: async () => 'off' } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  const post = async (path, body, token) => {
    const answer = await fetch(`http://127.0.0.1:${server.address().port}/remote/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body)
    })
    return { status: answer.status, ...(await answer.json()) }
  }
  const { token } = await post('pair', { code: await createCode(), name: 'Handy' })
  const url = `http://127.0.0.1:${server.address().port}/remote/devices`
  assert.equal((await fetch(url)).status, 401)
  const list = await (await fetch(url, { headers: { authorization: `Bearer ${token}` } })).json()
  assert.equal(list.monitors, 'off')
  assert.ok(list.devices.length)
  await claim({ id: 'TEST1', name: 'x' }, { owner: '/Volumes/geheim/wetter' })
  const refused = await post('devices/TEST1/screenshot', {}, token)
  await release({ id: 'TEST1', name: 'x' }, { owner: '/Volumes/geheim/wetter' })
  assert.equal(refused.status, 409)
  assert.equal(refused.claim.by, 'wetter')
  assert.ok(refused.claim.until > Date.now())
  assert.match(refused.name, /TEST1/)
  assert.doesNotMatch(JSON.stringify(refused), /geheim/)
})
