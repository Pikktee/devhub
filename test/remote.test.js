import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DEVHUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'devhub-config-'))
process.env.DEVHUB_STATE_DIR = mkdtempSync(join(tmpdir(), 'devhub-state-'))
// Ob dieser Rechner gerade Speicher übrig hat, soll kein Testergebnis ändern.
process.env.DEVHUB_MIN_MEMORY = '0'
process.env.ADB = '/usr/bin/false'

const remote = await import('../src/remote.js')
const registryStore = await import('../src/registry.js')
const { acquire, snapshot } = await import('../src/queue.js')

const overview = async () => ({
  queue: await snapshot(),
  projects: [
    { name: 'a', title: 'Alpha', path: '/geheim/a', adopted: true, worktree: null, profiles: [{ profile: 'default', state: 'läuft', startedAt: 'x', processes: [{ logFile: '/geheim/log', foreign: false }] }] },
    { name: 'b', title: 'Beta', path: '/geheim/b', adopted: false, profiles: [{ profile: 'default', processes: [] }] }
  ]
})

async function withRemote(run) {
  let forgotten = 0
  const server = remote.createRemote({ overview, forgetOverview: () => forgotten++ })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const call = async (path, { token, body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/remote/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: body && JSON.stringify(body)
    })
    return { status: res.status, ...(await res.json()) }
  }
  try {
    await run(call, () => forgotten)
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

test('ohne Kopplung gibt es nur ping', () =>
  withRemote(async (call) => {
    assert.equal((await call('ping')).status, 200)
    for (const path of ['state', 'devices', 'overview']) assert.equal((await call(path)).status, 401, path)
    assert.equal((await call('servers/a/down', { body: {} })).status, 401)
    assert.equal((await call('state', { token: 'falsch' })).status, 401)
  }))

test('ein Code koppelt genau einmal, und im Klartext steht nichts auf der Platte', () =>
  withRemote(async (call) => {
    const code = await remote.createCode()
    // So tippt man ihn ab: klein, mit Leerzeichen.
    const { token } = await call('pair', { body: { code: `${code.slice(0, 4)} ${code.slice(4)}`.toLowerCase(), name: 'Handy' } })
    assert.ok(token)
    assert.equal((await call('pair', { body: { code, name: 'Zweites' } })).status, 403)
    const saved = readFileSync(remote.remoteFile, 'utf8')
    assert.ok(!saved.includes(token) && !saved.includes(code))

    const state = await call('state', { token })
    assert.deepEqual(state.servers.map((s) => s.title), ['Alpha'])
    assert.ok(!JSON.stringify(state).includes('geheim'), 'keine Pfade nach außen')

    assert.equal((await call('unpair', { token, body: {} })).status, 200)
    assert.equal((await call('state', { token })).status, 401)
  }))

test('Raten sperrt niemanden aus, Warten macht den Code ungültig', async () => {
  const code = await remote.createCode()
  await Promise.all(Array.from({ length: 200 }, () => assert.rejects(remote.pair('AAAAAAAA', 'x'))))
  assert.ok(await remote.pair(code, 'x'))
  const late = await remote.createCode()
  await assert.rejects(remote.pair(late, 'x', Date.now() + 11 * 60_000), /abgelaufen/)
  assert.equal(statSync(remote.remoteFile).mode & 0o777, 0o600)
  assert.ok(!JSON.stringify(remote.remoteStatus()).includes('hash'))
})

test('Meldungen gehen ohne Pfade und Folgezeilen hinaus', () => {
  assert.equal(remote.publicText('x wurde nicht bereit (beendet). Letzte Zeilen:\n  geheim'), 'x wurde nicht bereit (beendet).')
  assert.equal(remote.publicText('Arbeitsverzeichnis /Volumes/Daten/Mein Ordner/x existiert nicht'), 'Arbeitsverzeichnis …')
  assert.equal(remote.publicText('Port 5123 (a/web) ist belegt von node (PID 7)'), 'Port 5123 (a/web) ist belegt von node (PID 7)')
})

test('steuert die Warteschlange, aber nichts außerhalb der Liste', () =>
  withRemote(async (call, forgotten) => {
    const token = await remote.pair(await remote.createCode(), 'Handy')
    const slot = await acquire({ label: 'hängt', pollMs: 20 })
    assert.equal((await call('state', { token })).queue.running[0].label, 'hängt')
    assert.equal((await call(`queue/${slot.id}/free`, { token, body: {} })).status, 200)
    assert.equal(forgotten(), 1)
    assert.deepEqual((await snapshot()).running, [])
    for (const path of ['settings', 'open', 'sync', 'servers/a/forget', 'servers/a/logs'])
      assert.equal((await call(path, { token, body: {} })).status, 404, path)
    assert.equal((await call('devices/weg/display', { token, body: { display: 'on' } })).status, 404)
  }))

test('Starten und Stoppen melden nur das Ergebnis, keine Befehle, Pfade oder Logs', () =>
  withRemote(async (call) => {
    const token = await remote.pair(await remote.createCode(), 'Handy')
    const root = mkdtempSync(join(tmpdir(), 'devhub-projekt-'))
    writeFileSync(join(root, 'geht.mjs'), "import n from 'node:net'; n.createServer().listen(Number(process.argv[2]), '127.0.0.1')")
    writeFileSync(join(root, 'kaputt.mjs'), "console.log('GEHEIMES-LOG'); process.exit(1)")
    writeFileSync(join(root, 'langsam.mjs'), "setTimeout(() => process.exit(1), 6500)")
    const web = (file) => [{ name: 'web', role: 'frontend', cmd: [process.execPath, file, '{port}'] }]
    writeFileSync(join(root, 'devhub.json'), JSON.stringify({ name: 'fern', profiles: { default: web('geht.mjs'), kaputt: web('kaputt.mjs'), langsam: web('langsam.mjs') } }))
    const registry = registryStore.load()
    registryStore.addProject(registry, { name: 'fern', path: root, slot: registryStore.nextFreeSlot(registry) })
    for (const profile of ['kaputt', 'langsam']) registryStore.setProfileSlot(registry, 'fern', profile)
    registryStore.save(registry)

    assert.deepEqual(await call('servers/fern/up', { token, body: {} }), { status: 200, ok: true, changed: true, warnings: [] })
    assert.deepEqual(await call('servers/fern/down', { token, body: {} }), { status: 200, ok: true, changed: true, warnings: [] })
    assert.equal((await call('servers/gibtsnicht/down', { token, body: {} })).status, 404)
    // Langsamer als die Frist: Die Antwort kommt trotzdem gleich, der Zustand zeigt den Rest.
    const slow = await call('servers/fern/up', { token, body: { profile: 'langsam' } })
    assert.equal(slow.pending, true)
    assert.equal((await call('servers/fern/up', { token, body: { profile: 'langsam' } })).status, 409)
    await call('servers/fern/down', { token, body: {} })
    const broken = await call('servers/fern/up', { token, body: { profile: 'kaputt' } })
    assert.equal(broken.ok, false, JSON.stringify(broken))
    assert.match(broken.warnings[0], /nicht bereit/)
    assert.ok(!JSON.stringify(broken).includes('GEHEIMES-LOG'))
  }))

test('öffnet nur auf der Tailscale-Adresse und nur, wenn eingeschaltet', async () => {
  const net = (address) => ({ en0: [{ family: 'IPv4', address }] })
  assert.equal(remote.tailnetAddress(net('192.168.178.2')), null)
  assert.equal(remote.tailnetAddress(net('100.20.0.1')), null)
  assert.equal(remote.tailnetAddress(net('100.127.0.1')), '100.127.0.1')

  const reach = () => fetch(`http://127.0.0.1:${port}/remote/ping`).then((r) => r.ok, () => false)
  const port = 20_000 + Math.floor(Math.random() * 20_000)
  writeFileSync(remote.remoteFile, JSON.stringify({ enabled: false, port }))
  const stop = remote.keepRemote({ overview, forgetOverview() {} }, { everyMs: 20, address: () => '127.0.0.1' })
  const soon = async (wanted) => {
    for (let i = 0; i < 100 && (await reach()) !== wanted; i++) await new Promise((r) => setTimeout(r, 30))
    assert.equal(await reach(), wanted)
  }
  await soon(false)
  await remote.setRemote(true)
  await soon(true)
  await remote.setRemote(false)
  await soon(false)
  stop()
})

test('zeigt den Zustand des Rechners nur gekoppelten Geräten und ohne den Benutzerordner', async (t) => {
  const { homedir } = await import('node:os')
  const system = async () => ({ load: 'Ruhig', byCpu: [{ kind: 'run', name: `render ${homedir()}/film`, percent: 5 }], byMemory: [], stale: [] })
  const switched = []
  const monitors = { state: async () => 'off', set: async (on) => void switched.push(on) }
  const server = remote.createRemote({ overview: async () => ({}), forgetOverview() {}, system, monitors })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  const base = `http://127.0.0.1:${server.address().port}/remote`
  assert.equal((await fetch(`${base}/system`)).status, 401)
  const pair = await fetch(`${base}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: await remote.createCode(), name: 'Handy' })
  })
  const { token } = await pair.json()
  const answer = await (await fetch(`${base}/system`, { headers: { authorization: `Bearer ${token}` } })).json()
  assert.equal(answer.load, 'Ruhig')
  assert.equal(answer.byCpu[0].name, 'render ~/film')

  const turn = (display, headers = { authorization: `Bearer ${token}` }) =>
    fetch(`${base}/monitors`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ display }) })
  assert.equal((await turn('off', {})).status, 401)
  assert.equal((await turn('halb')).status, 400)
  assert.deepEqual(switched, [])
  assert.deepEqual([(await turn('on')).status, (await turn('off')).status], [200, 200])
  assert.deepEqual(switched, [true, false])
})

test('Bildschirme des Macs: aus erst, wenn alle aus sind', async () => {
  const { parseMonitors, setMonitors } = await import('../src/monitors.js')
  const on = { _name: 'A' }
  const off = { _name: 'B', spdisplays_asleep: 'spdisplays_yes' }
  const read = (...all) => parseMonitors(JSON.stringify({ SPDisplaysDataType: [{ spdisplays_ndrvs: all }, {}] }))
  assert.deepEqual([read(off, off), read(on, off), read(), parseMonitors(null)], ['off', 'on', null, null])
  const calls = []
  const states = ['on', 'on', 'off']
  await setMonitors(false, { exec: async (file) => calls.push(file), state: async () => states.shift() })
  assert.equal(states.length, 0) // fertig erst, wenn sie wirklich aus sind
  await setMonitors(true, { exec: async (file) => calls.push(file), state: async () => 'on' })
  assert.deepEqual(calls, ['/usr/bin/pmset', '/usr/bin/caffeinate'])
  await assert.rejects(setMonitors(false, { exec: async () => null }), /ausschalten/)
})
