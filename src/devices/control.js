import { spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadRemote } from '../remote-config.js'
import { timestamp } from '../util/fmt.js'
import { activeClaims, claim, release } from './claims.js'
import { deviceSettings } from './tools.js'
import { connectTo } from './usbmux.js'

/**
 * Ein iPhone am Kabel vom Handy aus bedienen. Auf dem iPhone läuft dafür WebDriverAgent (Einstellung
 * `devices.wda`: der Ordner mit der gebauten `.xctestrun`). Er liefert Bilder und nimmt Berührungen an.
 * Gestartet wird er erst, wenn jemand die Seite öffnet, und beendet, wenn niemand mehr zusieht.
 */
export const CONTROL_PORT = 4020
export const CONTROL_OWNER = 'devhub-Fernbedienung'
const API = 8100
const STREAM = 9100
const IDLE_MS = 90_000
const START_MS = 60_000
const PAGE = join(fileURLToPath(new URL('.', import.meta.url)), 'control.html')

const fail = (status, message, details) => Object.assign(new Error(message), { status, details })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function testRunFile() {
  const dir = deviceSettings().wda
  if (!dir) return null
  try {
    const name = readdirSync(dir).find((n) => n.endsWith('.xctestrun'))
    return name ? join(dir, name) : null
  } catch {
    return null
  }
}

const clamp = (n, low, high) => Math.min(high, Math.max(low, Number(n) || 0))

/** Aus der Spur eines Fingers ([Millisekunden, x, y], x und y als Anteil des Bildschirms) wird eine Geste. */
export function gesture(points, { width, height }) {
  if (!Array.isArray(points) || !points.length || points.length > 300 || !points.every(Array.isArray)) throw fail(400, 'Keine gültige Berührung')
  const at = ([, x, y]) => ({ x: Math.round(clamp(x, 0, 1) * (width - 1)), y: Math.round(clamp(y, 0, 1) * (height - 1)) })
  const steps = [{ type: 'pointerMove', duration: 0, ...at(points[0]) }, { type: 'pointerDown', button: 0 }]
  let last = clamp(points[0][0], 0, 10_000)
  for (const point of points.slice(1)) {
    const now = clamp(point[0], last, 10_000)
    steps.push({ type: 'pointerMove', duration: now - last, ...at(point) })
    last = now
  }
  return { actions: [{ type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' }, actions: [...steps, { type: 'pointerUp', button: 0 }] }] }
}

/** Zerlegt den Bilderstrom. Gleiche Bilder fallen weg: Ein ruhiger Bildschirm kostet unterwegs dann nichts. */
export function frameReader(onFrame) {
  let buffer = Buffer.alloc(0)
  let previous = null
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    for (;;) {
      const mark = buffer.indexOf('Content-Length: ')
      const start = mark < 0 ? -1 : buffer.indexOf('\r\n\r\n', mark)
      if (start < 0) return
      const end = start + 4 + Number.parseInt(buffer.toString('latin1', mark + 16, start), 10)
      if (buffer.length < end) return
      const frame = Buffer.from(buffer.subarray(start + 4, end))
      buffer = buffer.subarray(end)
      if (previous?.equals(frame)) continue
      previous = frame
      onFrame(frame)
    }
  }
}

export function createControl(device, { connect = connectTo, launch = launchAgent, idleMs = IDLE_MS } = {}) {
  let state = 'aus'
  let problem = null
  let child = null
  let session = null
  let size = null
  let stream = null
  let frame = null
  let number = 0
  let seen = 0
  let watch = null
  let line = Promise.resolve()
  const waiting = new Set()

  async function ask(method, path, body) {
    const socket = await connect(device.udid, API)
    return new Promise((resolve, reject) => {
      const headers = { 'content-type': 'application/json', connection: 'close' }
      const req = http.request({ method, path, headers, createConnection: () => socket, timeout: 20_000 }, async (res) => {
        try {
          let text = ''
          for await (const chunk of res) text += chunk
          const { value } = JSON.parse(text)
          if (res.statusCode >= 400) reject(new Error(value?.message ?? `Antwort ${res.statusCode}`))
          else resolve(value)
        } catch (err) {
          reject(err)
        }
      })
      req.on('timeout', () => req.destroy(new Error('Das iPhone antwortet nicht.')))
      req.on('error', reject)
      req.end(body && JSON.stringify(body))
      socket.resume()
    })
  }

  const wake = () => {
    for (const go of waiting) go()
    waiting.clear()
  }

  async function openStream() {
    const socket = await connect(device.udid, STREAM)
    stream = socket
    socket.on('error', () => {})
    socket.on('close', () => {
      if (stream !== socket || state !== 'an') return
      // Reißt der Strom ab, einmal neu versuchen, sonst ist die Hilfs-App weg.
      openStream().catch(() => stop('Die Verbindung zum iPhone ist abgerissen.'))
    })
    socket.on(
      'data',
      frameReader((next) => {
        frame = next
        number++
        wake()
      })
    )
    socket.write('GET / HTTP/1.1\r\nHost: iphone\r\n\r\n')
    socket.resume()
  }

  async function start({ force = false } = {}) {
    if (state === 'an' || state === 'startet') return
    await claim(device, { owner: CONTROL_OWNER, note: 'wird vom Handy bedient', hours: 2, force })
    state = 'startet'
    problem = null
    seen = Date.now()
    bringUp().catch((err) => {
      console.error(`${timestamp()} devhub  ${device.name} bedienen: ${err.message}`)
      return stop(err.message)
    })
  }

  async function bringUp() {
    const ready = () => ask('GET', '/status').then((s) => s?.ready !== false, () => false)
    // Nach einem Neustart von devhub kann sie noch laufen.
    if (!(await ready())) {
      child = launch(device)
      let ended = false
      child.once('error', () => (ended = true)).once('exit', () => (ended = true))
      const until = Date.now() + START_MS
      while (!(await ready())) {
        if (state !== 'startet') return
        if (ended || Date.now() > until) throw new Error('Die Hilfs-App startet nicht. Ist das iPhone entsperrt?')
        await sleep(500)
      }
    }
    session = (await ask('POST', '/session', { capabilities: { alwaysMatch: {} } })).sessionId
    await ask('POST', `/session/${session}/wda/unlock`).catch(() => {})
    // Ohne die Nullen wartet sie vor und nach jeder Berührung auf Stillstand, gut eine Sekunde.
    await ask('POST', `/session/${session}/appium/settings`, { settings: { waitForIdleTimeout: 0, animationCoolOffTimeout: 0, mjpegServerFramerate: 20, mjpegScalingFactor: 40, mjpegServerScreenshotQuality: 20 } })
    size = await ask('GET', `/session/${session}/window/size`)
    if (state !== 'startet') return
    await openStream()
    state = 'an'
    child?.once('exit', () => state === 'an' && stop('Die Hilfs-App auf dem iPhone wurde beendet.'))
    watch = setInterval(() => Date.now() - seen > idleMs && stop(), Math.min(5000, idleMs))
  }

  async function stop(why = null) {
    if (state === 'aus') return
    state = 'aus'
    problem = why
    clearInterval(watch)
    stream?.destroy()
    stream = null
    frame = null
    if (child) child.kill('SIGINT')
    // Von einem früheren devhub übernommen: Sie beendet sich selbst.
    else ask('GET', '/wda/shutdown').catch(() => {})
    child = null
    wake()
    await release(device, { owner: CONTROL_OWNER }).catch(() => {})
  }

  /** Eines nach dem anderen, sonst überholt ein Tippen das Wischen davor. */
  function act(run) {
    if (state !== 'an') throw fail(409, 'Die Verbindung zum iPhone steht nicht.')
    seen = Date.now()
    const done = line.then(run)
    line = done.catch(() => {})
    return done
  }

  return {
    start,
    stop,
    status: () => ({ name: device.name, state, problem }),
    /** Das nächste Bild nach `after`. Wer langsam lädt, überspringt welche, statt hinterherzuhinken. */
    async next(after, waitMs = 10_000) {
      seen = Date.now()
      if (state !== 'an') throw fail(409, 'Die Verbindung zum iPhone steht nicht.')
      if (!frame || number === after) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, waitMs)
          waiting.add(() => (clearTimeout(timer), resolve()))
        })
      }
      seen = Date.now()
      return frame && number !== after ? { frame, number } : null
    },
    touch: (points) => {
      const body = gesture(points, size ?? { width: 1, height: 1 })
      return act(() => ask('POST', `/session/${session}/actions`, body))
    },
    type: (text) => act(() => ask('POST', `/session/${session}/wda/keys`, { value: [...String(text).slice(0, 500)] })),
    home: () => act(() => ask('POST', '/wda/homescreen'))
  }
}

/** Nur auf der eigenen Adresse des iPhones: Im WLAN könnte es sonst jeder ohne Passwort bedienen. */
function launchAgent(device) {
  const env = { ...process.env, TEST_RUNNER_USE_IP: '127.0.0.1', TEST_RUNNER_USE_PORT: String(API), TEST_RUNNER_MJPEG_SERVER_PORT: String(STREAM) }
  const args = ['test-without-building', '-xctestrun', testRunFile(), '-destination', `platform=iOS,id=${device.udid}`, '-only-testing:WebDriverAgentRunner/UITestingUITests/testRunner']
  return spawn('/usr/bin/xcodebuild', args, { env, stdio: 'ignore' })
}

const controls = new Map()
process.once('exit', () => {
  for (const control of controls.values()) control.stop()
})

/** Beantwortet die Seite. Wer hier ankommt, ist schon als gekoppeltes Gerät erkannt (views.js). */
export function controlHandler({ find, create = createControl }) {
  async function route(req, url, origin) {
    const [, id, what = ''] = url.pathname.split('/').map(decodeURIComponent)
    if (req.method === 'GET' && !what) return { type: 'text/html; charset=utf-8', body: readFileSync(PAGE) }
    let control = controls.get(id)
    if (!control) {
      const device = await find(id)
      if (!device?.udid) throw fail(404, 'Dieses Gerät lässt sich nicht bedienen.')
      control = controls.get(id) ?? create(device)
      controls.set(id, control)
    }
    if (req.method === 'GET' && what === 'zurueck') return { json: { app: loadRemote().app } }
    if (req.method === 'GET' && what === 'stand') return { json: control.status() }
    if (req.method === 'GET' && what === 'bild') {
      const next = await control.next(Number(url.searchParams.get('nach')))
      return next ? { type: 'image/jpeg', body: next.frame, headers: { 'x-nummer': String(next.number) } } : { status: 204, body: '' }
    }
    if (req.method !== 'POST') throw fail(404, 'Das gibt es hier nicht.')
    // Andere Seiten unter demselben Rechnernamen schickten das Cookie mit.
    if (req.headers.origin !== origin || !/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw fail(403, 'Nur von dieser Seite.')
    let raw = ''
    for await (const chunk of req) {
      raw += chunk
      if (raw.length > 50_000) throw fail(413, 'Zu viel auf einmal')
    }
    const body = JSON.parse(raw || '{}')
    if (what === 'start') {
      try {
        await control.start({ force: body.force === true })
      } catch (err) {
        if (err.status !== 409) throw err
        const held = activeClaims()[id]
        throw fail(409, `Das Gerät ist gerade belegt${held?.note ? ` (${held.note})` : ''}.`, { claimed: true })
      }
    } else if (what === 'finger') await control.touch(body.points)
    else if (what === 'text') await control.type(body.text)
    else if (what === 'home') await control.home()
    else if (what === 'ende') await control.stop()
    else throw fail(404, 'Das gibt es hier nicht.')
    return { json: { ok: true } }
  }
  return async (req, res, url, origin) => {
    let answer
    try {
      answer = await route(req, url, origin)
    } catch (err) {
      const known = err.status ?? (err instanceof SyntaxError ? 400 : 502)
      if (known === 502) console.error(`${timestamp()} devhub  iPhone bedienen: ${err.message}`)
      answer = { status: known, json: { error: err.status ? err.message : 'Das iPhone hat das nicht angenommen.', ...err.details } }
    }
    if (res.destroyed) return
    res.writeHead(answer.status ?? 200, {
      'content-type': answer.type ?? 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...answer.headers
    })
    res.end(answer.json ? JSON.stringify(answer.json) : answer.body)
  }
}
