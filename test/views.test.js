import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import http from 'node:http'
import http2 from 'node:http2'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'

process.env.DEVHUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'devhub-config-'))
process.env.DEVHUB_STATE_DIR = mkdtempSync(join(tmpdir(), 'devhub-state-'))
process.env.ADB = '/usr/bin/false'

const { changeRemote, loadRemote } = await import('../src/remote-config.js')
const { VIEW_OFFSET, phoneUrlOf } = await import('../src/phone-url.js')
const views = await import('../src/views.js')

const dir = mkdtempSync(join(tmpdir(), 'devhub-tls-'))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-keyout', join(dir, 'k'), '-out', join(dir, 'c')], { stdio: 'ignore' })
const tls = { host: 'localhost', key: readFileSync(join(dir, 'k')), cert: readFileSync(join(dir, 'c')) }
const device = { id: 'abc123', name: 'Handy', hash: 'f'.repeat(64) }

const seen = []
let app, port, stop, listening = true
const base = () => `https://localhost:${port + VIEW_OFFSET}`
const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.fail('nicht rechtzeitig')
}

function ask(path, { headers = {}, method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(base() + path, { method, headers, rejectUnauthorized: false, agent: false }, async (res) => {
      let text = ''
      for await (const chunk of res) text += chunk
      resolve({ status: res.statusCode, headers: res.headers, text })
    })
    req.on('error', reject)
    req.end(body)
  })
}

before(async () => {
  app = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    seen.push({ url: req.url, method: req.method, headers: req.headers, body })
    if (req.url === '/weiter') return res.writeHead(302, { location: `http://app.localhost:${port}/ziel?x=1`, connection: 'keep-alive' }).end()
    if (req.url === '/login') return res.writeHead(200, { 'set-cookie': ['sitzung=1; Path=/; HttpOnly', 'sprache=de; Path=/; Domain=app.localhost'] }).end()
    if (req.url === '/seltsam') return res.writeHead(777).end()
    if (req.url === '/falsch') return res.writeHead(200, { 'set-cookie': `__Host-devhub-ansicht-${port}=x; Path=/; Secure` }).end()
    if (req.url === '/strom') return res.write('teil')
    res.end('hallo')
  })
  app.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, headers: req.headers })
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    socket.on('data', (d) => socket.write(`echo ${d}`))
  })
  // 20000 über dem Zufallsport muss noch ein gültiger Port sein.
  for (port = 0; !port || port > 45000; ) {
    await new Promise((r) => app.listen(20000 + Math.floor(Math.random() * 20000), '127.0.0.1', r).once('error', r))
    port = app.address()?.port ?? 0
  }
  await changeRemote((c) => Object.assign(c, { enabled: true, devices: [device] }))
  stop = views.keepViews({
    address: () => '127.0.0.1',
    certificate: async () => tls,
    everyMs: 30,
    overview: async () => ({
      projects: [{ adopted: true, profiles: [{ processes: [{ role: 'frontend', port, url: `http://app.localhost:${port}`, listening }] }] }]
    })
  })
  await until(() => ask('/').then(() => true, () => false))
})

after(() => {
  stop()
  app.close()
  app.closeAllConnections()
})

const enter = async (path = '/tour?a=1') => {
  const link = new URL(views.openLink(device, port, path))
  const res = await ask(link.pathname + link.search)
  return { res, link, cookie: res.headers['set-cookie']?.[0].split(';')[0] }
}

test('ohne Kopplung kommt nichts bis zum Server', async () => {
  seen.length = 0
  assert.equal((await ask('/doku/api/schreiben', { method: 'POST', body: '{}' })).status, 401)
  assert.equal((await ask('/', { headers: { cookie: `__Host-devhub-ansicht-${port}=abc123.falsch` } })).status, 401)
  await views.rememberApp('https://devhub.example.net')
  const res = await ask('/tour?a=1')
  assert.equal(res.headers.location, `https://devhub.example.net/ansehen?port=${port}&pfad=%2Ftour%3Fa%3D1`)
  assert.equal(seen.length, 0)
})

test('nur eine saubere https-Adresse gilt als Oberfläche', async () => {
  for (const bad of ['http://a.b', 'https://a.b/pfad', 'https://a.b@c', undefined]) await views.rememberApp(bad)
  assert.equal(loadRemote().app, 'https://devhub.example.net')
})

test('eine Eintrittskarte gilt einmal und führt auf dieselbe Seite', async () => {
  const { res, link, cookie } = await enter()
  assert.equal(res.status, 303)
  assert.equal(res.headers.location, '/tour?a=1')
  assert.match(res.headers['set-cookie'][0], /HttpOnly; Secure; SameSite=Lax/)
  assert.equal((await ask(link.pathname + link.search)).status, 403)
  assert.equal((await ask('/', { headers: { cookie } })).text, 'hallo')
  for (const path of ['//boese.net', '/\\boese.net', 'https://boese.net', null]) assert.equal((await enter(path)).res.headers.location, '/', String(path))
})

test('der Server sieht seine eigene Adresse, fremde Herkunft bleibt fremd', async () => {
  const { cookie } = await enter()
  seen.length = 0
  await ask('/a', { method: 'POST', body: 'x', headers: { cookie, origin: base(), referer: `${base()}/b` } })
  await ask('/a', { method: 'POST', body: 'x', headers: { cookie, origin: 'https://boese.net' } })
  assert.equal(seen[0].headers.host, `app.localhost:${port}`)
  assert.equal(seen[0].headers.origin, `http://app.localhost:${port}`)
  assert.equal(seen[0].headers.referer, `http://app.localhost:${port}/b`)
  assert.equal(seen[0].body, 'x')
  assert.equal(seen[1].headers.origin, 'https://boese.net')
  assert.equal((await ask('/weiter', { headers: { cookie } })).headers.location, `${base()}/ziel?x=1`)
})

test('Anmeldungen verschiedener Server stören sich nicht, und der Zugang bleibt hier', async () => {
  const { cookie } = await enter()
  const set = (await ask('/login', { headers: { cookie } })).headers['set-cookie']
  assert.deepEqual(set, [`sitzung.d${port}=1; Path=/; HttpOnly`, 'sprache=de; Path=/'])
  seen.length = 0
  await ask('/', { headers: { cookie: `${cookie}; sitzung.d${port}=1; sitzung.d5999=2; sprache=de` } })
  assert.equal(seen[0].headers.cookie, 'sprache=de; sitzung=1')
})

test('http2 geht durch, WebSockets nur von der eigenen Seite', async () => {
  const { cookie } = await enter()
  const client = http2.connect(base(), { rejectUnauthorized: false })
  const stream = client.request({ ':path': '/h2', cookie })
  let text = ''
  for await (const chunk of stream) text += chunk
  client.close()
  assert.equal(text, 'hallo')

  const ws = (origin, jar = cookie) =>
    new Promise((resolve) => {
      const req = https.request(base() + '/hmr', { rejectUnauthorized: false, agent: false, headers: { cookie: jar, origin, connection: 'Upgrade', upgrade: 'websocket' } })
      req.on('upgrade', (_res, socket) => {
        socket.once('data', (d) => (socket.destroy(), resolve(String(d))))
        socket.write('ping')
      })
      req.on('response', (res) => (res.resume(), resolve(res.statusCode)))
      req.on('error', () => resolve('zu'))
      req.end()
    })
  assert.equal(await ws(base()), 'echo ping')
  assert.equal(await ws('https://boese.net'), 401)
  assert.equal(await ws(base(), ''), 401)
})

test('eine Karte und ihr Cookie öffnen nur diesen einen Server', async () => {
  const { cookie } = await enter()
  assert.match(cookie, new RegExp(`^__Host-devhub-ansicht-${port}=`))
  const other = views.createView({ ...tls, port: 4020, origin: 'https://localhost:24020', target: { port: 4020, host: 'x', origin: 'http://x', handle: (_req, res) => res.end('iPhone') } })
  await new Promise((r) => other.server.listen(0, '127.0.0.1', r))
  const there = (path, headers = {}) =>
    new Promise((resolve, reject) => https.get(`https://localhost:${other.server.address().port}${path}`, { headers, rejectUnauthorized: false, agent: false }, (res) => (res.resume(), resolve(res.statusCode))).on('error', reject))
  const link = new URL(views.openLink(device, port, '/'))
  assert.equal(await there(link.pathname + link.search), 403)
  const post = { 'sec-fetch-mode': 'cors' }
  assert.equal(await there('/', { ...post, cookie }), 401)
  assert.equal(await there('/', { ...post, cookie: cookie.replace(`-${port}=`, '-4020=') }), 401)
  other.stop()
})

test('seltsame Antworten beenden devhub nicht, und den Zugang setzt nur devhub', async () => {
  const { cookie } = await enter()
  const client = http2.connect(base(), { rejectUnauthorized: false })
  const stream = client.request({ ':path': '/seltsam', cookie })
  const status = await new Promise((r) => stream.on('response', (h) => r(h[':status'])))
  client.close()
  assert.equal(status, 502)
  assert.equal((await ask('/falsch', { headers: { cookie } })).headers['set-cookie'], undefined)
})

test('Abmelden beendet auch, was schon offen ist', async () => {
  const { cookie } = await enter()
  const ended = []
  const ws = https.request(base() + '/hmr', { rejectUnauthorized: false, agent: false, headers: { cookie, origin: base(), connection: 'Upgrade', upgrade: 'websocket' } })
  await new Promise((r) => ws.on('upgrade', (_res, socket) => (socket.on('error', () => {}).on('close', () => ended.push('ws')), r())).end())
  const slow = https.get(base() + '/strom', { rejectUnauthorized: false, agent: false, headers: { cookie } })
  await new Promise((r) => slow.on('response', (res) => (res.on('error', () => {}).on('close', () => ended.push('strom')).resume(), r())))
  await changeRemote((c) => void (c.devices = [{ ...device, id: 'anderes', hash: 'e'.repeat(64) }]))
  await until(() => ended.length === 2)
  await changeRemote((c) => void (c.devices = [device]))
})

test('die Adresse steht fest, die Seite schließt mit dem Server und mit dem Abmelden', async () => {
  assert.equal(phoneUrlOf(5212), 'https://localhost:25212/')
  const { cookie } = await enter()
  await changeRemote((c) => void (c.devices = [{ ...device, id: 'anderes', hash: 'e'.repeat(64) }]))
  assert.notEqual((await ask('/', { headers: { cookie } })).status, 200)
  listening = false
  await until(() => ask('/').then(() => false, () => true))
  assert.throws(() => views.openLink(device, port, '/'), { status: 404 })
  await changeRemote((c) => void (c.enabled = false))
  assert.equal(phoneUrlOf(5212), null)
})

test('offen sind nur Frontends, die devhub selbst gestartet hat', () => {
  const front = { role: 'frontend', port: 5101, url: 'http://a.localhost:5101', listening: true }
  const api = { role: 'backend', port: 8701, url: 'http://127.0.0.1:8701', listening: true }
  const projects = (...processes) => [{ adopted: true, profiles: [{ processes }] }]
  assert.deepEqual(views.wantedViews(projects(api, front)).map((t) => t.port), [5101])
  assert.deepEqual(views.wantedViews(projects({ ...front, foreign: true })), [])
  assert.deepEqual(views.wantedViews(projects({ ...front, listening: false }, api)), [])
})
