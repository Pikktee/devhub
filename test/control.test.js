import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DEVHUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'devhub-config-'))
process.env.DEVHUB_STATE_DIR = mkdtempSync(join(tmpdir(), 'devhub-state-'))
process.env.ADB = '/usr/bin/false'

const { CONTROL_OWNER, controlHandler, createControl, frameReader, gesture } = await import('../src/devices/control.js')
const { activeClaims, claim, release } = await import('../src/devices/claims.js')
const { connectTo } = await import('../src/devices/usbmux.js')
const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.fail('nicht rechtzeitig')
}
const device = { id: 'telefon', udid: 'U-1', name: 'iPhone' }
const part = (text) => `--grenze\r\nContent-type: image/jpeg\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}\r\n\r\n`

/** Steht für die Hilfs-App: eine Steuerung und ein Bilderstrom. */
async function fakeAgent(t) {
  const calls = []
  const streams = new Set()
  const api = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    calls.push({ path: req.url, body: body && JSON.parse(body) })
    const value = req.url === '/session' ? { sessionId: 's1' } : req.url.endsWith('/window/size') ? { width: 390, height: 844 } : { ready: true }
    res.end(JSON.stringify({ value }))
  })
  const stream = net.createServer((socket) => {
    streams.add(socket)
    socket.on('error', () => {})
    socket.write(part('eins'))
  })
  await Promise.all([api, stream].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))))
  t.after(() => {
    api.close()
    stream.close()
    for (const s of streams) s.destroy()
  })
  const child = Object.assign(new EventEmitter(), { kill: (signal) => (child.killed = signal) })
  let up = false
  return {
    calls,
    child,
    send: (text) => streams.forEach((s) => s.write(part(text))),
    connect: async (udid, port) => {
      assert.equal(udid, 'U-1')
      if (!up) throw new Error('noch nicht da')
      const socket = net.connect((port === 8100 ? api : stream).address().port, '127.0.0.1')
      await new Promise((r) => socket.once('connect', r))
      return socket
    },
    launch: () => {
      up = true
      return child
    }
  }
}

test('aus der Spur eines Fingers wird eine Geste in Punkten des Geräts', () => {
  const [{ actions }] = gesture([[0, 0.5, 0.5], [100, 0.5, 0.25], [90, 2, -1]], { width: 391, height: 845 }).actions
  assert.deepEqual(actions.map((a) => [a.type, a.duration, a.x, a.y]), [
    ['pointerMove', 0, 195, 422], ['pointerDown', undefined, undefined, undefined],
    ['pointerMove', 100, 195, 211], ['pointerMove', 0, 390, 0], ['pointerUp', undefined, undefined, undefined]
  ])
  for (const bad of [null, [], 'x', [1], Array(301).fill([0, 0, 0])]) assert.throws(() => gesture(bad, { width: 1, height: 1 }), /Berührung/)
})

test('der Bilderstrom wird zerlegt, auch zerstückelt, und Gleiches fällt weg', () => {
  const got = []
  const read = frameReader((f) => got.push(String(f)))
  for (const byte of Buffer.from(part('a') + part('a') + part('bäb'))) read(Buffer.from([byte]))
  assert.deepEqual(got, ['a', 'bäb'])
})

test('starten, zusehen, tippen, und ohne Zuschauer ist das Gerät wieder frei', async (t) => {
  const agent = await fakeAgent(t)
  const control = createControl(device, { ...agent, idleMs: 400 })
  await assert.rejects(async () => control.touch([[0, 0, 0]]), /steht nicht/)
  await control.start()
  assert.equal(activeClaims().telefon.owner, CONTROL_OWNER)
  await until(() => control.status().state === 'an')
  const first = await control.next(-1)
  assert.equal(String(first.frame), 'eins')
  const later = control.next(first.number)
  agent.send('zwei')
  assert.equal(String((await later).frame), 'zwei')
  assert.equal(await control.next((await control.next(-1)).number, 30), null)
  await Promise.all([control.touch([[0, 0, 0]]), control.type('ä1')])
  assert.deepEqual(agent.calls.slice(-2).map((c) => c.path), ['/session/s1/actions', '/session/s1/wda/keys'])
  assert.deepEqual(agent.calls.at(-1).body.value, ['ä', '1'])
  await until(() => control.status().state === 'aus')
  assert.equal(agent.child.killed, 'SIGINT')
  await until(() => !activeClaims().telefon)
})

test('stirbt die Hilfs-App, steht der Grund da', async (t) => {
  const agent = await fakeAgent(t)
  const control = createControl(device, agent)
  t.after(() => control.stop())
  await control.start()
  await until(() => control.status().state === 'an')
  agent.child.emit('exit', 1)
  assert.match(control.status().problem, /beendet/)
})

test('fremde Seiten steuern nichts, und eine Belegung gilt', async (t) => {
  const did = []
  const agent = await fakeAgent(t)
  const create = (d) => {
    const control = createControl(d, agent)
    t.after(() => control.stop())
    return { ...control, home: async () => did.push('home') }
  }
  const handle = controlHandler({ find: async (id) => (id === 'telefon' ? device : { name: 'Android' }), create })
  const server = http.createServer((req, res) => handle(req, res, new URL(req.url, 'http://x'), 'https://ich'))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const post = (path, headers, body = '{}') => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', body, headers })
  const json = { 'content-type': 'application/json' }
  assert.equal((await post('/telefon/home', { ...json, origin: 'https://ich:1' })).status, 403)
  assert.equal((await post('/telefon/home', { 'content-type': 'text/plain', origin: 'https://ich' })).status, 403)
  assert.equal((await post('/telefon/home', json)).status, 403)
  assert.deepEqual(did, [])
  const mine = { ...json, origin: 'https://ich' }
  assert.equal((await post('/telefon/home', mine)).status, 200)
  assert.equal((await post('/telefon/kaputt', mine)).status, 404)
  assert.equal((await post('/telefon/finger', mine, '{')).status, 400)
  assert.equal((await post('/android/home', mine)).status, 404)
  await claim(device, { owner: '/andere', note: 'Messung' })
  const held = await post('/telefon/start', mine)
  assert.equal(held.status, 409)
  assert.deepEqual(await held.json(), { error: 'Das Gerät ist gerade belegt (Messung).', claimed: true })
  assert.equal(activeClaims().telefon.owner, '/andere')
  await release(device, { owner: '/andere' })
})

test('durchs Kabel: nur das richtige Gerät, Port in Netzwerkfolge', async (t) => {
  const path = join(mkdtempSync(join(tmpdir(), 'dh-')), 's')
  const asked = []
  const answer = (xml) => {
    const head = Buffer.alloc(16)
    head.writeUInt32LE(16 + xml.length)
    return Buffer.concat([head, Buffer.from(xml)])
  }
  const entry = (id, udid, type) => `<key>DeviceID</key><integer>${id}</integer><key>Properties</key><dict><key>ConnectionType</key><string>${type}</string><key>DeviceID</key><integer>${id}</integer><key>SerialNumber</key><string>${udid}</string></dict>`
  const server = net.createServer((s) => s.on('data', (d) => {
    const text = String(d)
    asked.push(text)
    if (text.includes('ListDevices')) s.write(answer(entry(7, 'U-1', 'Network') + entry(9, 'U-1', 'USB')))
    else s.write(answer(`<key>Number</key><integer>${text.includes('<integer>42015<') ? 0 : 3}</integer>`))
  }))
  await new Promise((r) => server.listen(path, r))
  t.after(() => server.close())
  const socket = await connectTo('U-1', 8100, { path }) // 0x1FA4, vertauscht 0xA41F
  socket.destroy()
  assert.match(asked.at(-1), /<key>DeviceID<\/key><integer>9</)
  await assert.rejects(connectTo('U-1', 9100, { path }), /antwortet nichts/)
  await assert.rejects(connectTo('U-2', 8100, { path }), /Kabel/)
})
