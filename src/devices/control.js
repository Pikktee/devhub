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

const GONE = 'Die Verbindung zum iPhone steht nicht.'

/**
 * Jede Sitzung (`run`) führt ihren eigenen Stand. Was nach ihrem Ende noch zurückkommt, eine Antwort, ein beendeter
 * Prozess, eine wartende Berührung, trifft so nie die nächste.
 */
export function createControl(device, { connect = connectTo, launch = launchAgent, idleMs = IDLE_MS, checkMs = 5000, retryMs = 300 } = {}) {
  let current = null
  let ending = Promise.resolve()
  let problem = null
  let number = 0
  let seen = 0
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

  async function openStream(run) {
    const socket = await connect(device.udid, STREAM)
    if (run.ended) return socket.destroy()
    run.stream = socket
    socket.on('error', () => {})
    socket.on('close', () => reopen(run))
    socket.on(
      'data',
      frameReader((next) => {
        run.frame = next
        run.failures = 0
        number++
        wake()
      })
    )
    socket.write('GET / HTTP/1.1\r\nHost: iphone\r\n\r\n')
    socket.resume()
  }

  async function reopen(run) {
    if (run.ended) return
    if (++run.failures > 5) return end(run, 'Die Verbindung zum iPhone ist abgerissen.')
    await sleep(retryMs * run.failures)
    if (!run.ended) await openStream(run).catch(() => reopen(run))
  }

  const hold = () => claim(device, { owner: CONTROL_OWNER, note: 'wird vom Handy bedient', hours: 2 })

  async function start({ force = false } = {}) {
    // Beenden und gleich wieder öffnen: Erst muss die alte Hilfs-App weg sein.
    await ending
    if (current) return
    const run = { state: 'startet', ended: false, failures: 0, line: Promise.resolve() }
    current = run
    problem = null
    seen = Date.now()
    try {
      if (force) await claim(device, { owner: CONTROL_OWNER, hours: 2, force })
      await hold()
    } catch (err) {
      run.ended = true
      if (current === run) current = null
      throw err
    }
    if (run.ended) return void (await release(device, { owner: CONTROL_OWNER }).catch(() => {}))
    bringUp(run).catch((err) => {
      if (run.ended) return
      console.error(`${timestamp()} devhub  ${device.name} bedienen: ${err.message}`)
      return end(run, err.message)
    })
  }

  async function bringUp(run) {
    const going = () => {
      if (run.ended) throw new Error('beendet')
    }
    const ready = async () => {
      try {
        return (await ask('GET', '/status'))?.ready !== false
      } catch (err) {
        if (err.status === 409) throw err // hängt nicht am Kabel, da hilft kein Warten
        return false
      } finally {
        going()
      }
    }
    // Nach einem Absturz von devhub kann sie noch laufen.
    if (!(await ready())) {
      run.child = launch(device)
      run.exited = new Promise((resolve) => run.child.once('error', resolve).once('exit', resolve))
      let gone = false
      run.exited.then(() => {
        gone = true
        if (run.state === 'an') end(run, 'Die Hilfs-App auf dem iPhone wurde beendet.')
      })
      const until = Date.now() + START_MS
      while (!(await ready())) {
        if (gone || Date.now() > until) throw new Error('Die Hilfs-App startet nicht. Ist das iPhone entsperrt?')
        await sleep(500)
        going()
      }
    }
    const { sessionId } = await ask('POST', '/session', { capabilities: { alwaysMatch: {} } })
    going()
    run.path = `/session/${sessionId}`
    await ask('POST', `${run.path}/wda/unlock`).catch(() => {})
    going()
    // Ohne die Nullen wartet sie vor und nach jeder Berührung auf Stillstand, gut eine Sekunde.
    await ask('POST', `${run.path}/appium/settings`, { settings: { waitForIdleTimeout: 0, animationCoolOffTimeout: 0, mjpegServerFramerate: 20, mjpegScalingFactor: 40, mjpegServerScreenshotQuality: 20 } })
    going()
    run.size = await ask('GET', `${run.path}/window/size`)
    going()
    await openStream(run)
    going()
    run.state = 'an'
    run.watch = setInterval(() => look(run), Math.min(checkMs, idleMs))
  }

  /** Sieht noch jemand zu, und gehört uns das Gerät noch? Die Belegung läuft sonst nach zwei Stunden mitten im Bedienen ab. */
  async function look(run) {
    if (Date.now() - seen > idleMs) return end(run)
    const held = activeClaims()[device.id]
    if (held?.owner === CONTROL_OWNER && held.until > Date.now() + 3600_000) return
    try {
      await hold()
      if (run.ended && !current) await release(device, { owner: CONTROL_OWNER })
    } catch (err) {
      if (err.status === 409) end(run, 'Eine andere Sitzung hat das iPhone übernommen.')
    }
  }

  function end(run, why = null) {
    if (run.ended) return ending
    run.ended = true
    if (current === run) current = null
    problem = why
    clearInterval(run.watch)
    run.stream?.destroy()
    // Gleich hier, nicht erst nach einem Warten: Beim Ende von devhub bleibt dafür keine Zeit.
    run.child?.kill('SIGINT')
    wake()
    ending = (async () => {
      if (run.child) {
        await Promise.race([run.exited, sleep(8000).then(() => run.child.kill('SIGKILL'))])
      } else if (run.path) await ask('GET', '/wda/shutdown').catch(() => {}) // von einem früheren devhub übernommen
      await release(device, { owner: CONTROL_OWNER }).catch(() => {})
    })()
    return ending
  }

  /** Eines nach dem anderen, sonst überholt ein Tippen das Wischen davor. `still`: ob der Absender noch darf. */
  function act(still, go) {
    const run = current
    if (run?.state !== 'an') throw fail(409, GONE)
    seen = Date.now()
    const done = run.line.then(() => {
      if (run.ended) throw fail(409, GONE)
      if (!still()) throw fail(401, 'Dieses Gerät ist nicht mehr gekoppelt.')
      return go(run)
    })
    run.line = done.catch(() => {})
    return done
  }
  const always = () => true

  return {
    start,
    stop: () => (current ? end(current) : ending),
    status: () => ({ name: device.name, state: current?.state ?? 'aus', problem }),
    /** Das nächste Bild nach `after`. Wer langsam lädt, überspringt welche, statt hinterherzuhinken. */
    async next(after, waitMs = 10_000) {
      seen = Date.now()
      const run = current
      if (run?.state !== 'an') throw fail(409, GONE)
      if (!run.frame || number === after) {
        await new Promise((resolve) => {
          const go = () => {
            clearTimeout(timer)
            waiting.delete(go)
            resolve()
          }
          const timer = setTimeout(go, waitMs)
          waiting.add(go)
        })
      }
      if (run.ended) throw fail(409, GONE)
      seen = Date.now()
      return run.frame && number !== after ? { frame: run.frame, number } : null
    },
    touch: (points, still = always) => {
      const body = gesture(points, current?.size ?? { width: 1, height: 1 })
      return act(still, (run) => ask('POST', `${run.path}/actions`, body))
    },
    type: (text, still = always) => act(still, (run) => ask('POST', `${run.path}/wda/keys`, { value: [...String(text).slice(0, 500)] })),
    home: (still = always) => act(still, () => ask('POST', '/wda/homescreen'))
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
  async function route(req, url, origin, still) {
    const permitted = () => {
      if (!still()) throw fail(401, 'Dieses Gerät ist nicht mehr gekoppelt.')
    }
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
      permitted()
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
    permitted()
    const body = JSON.parse(raw || '{}')
    if (what === 'start') {
      try {
        await control.start({ force: body.force === true })
      } catch (err) {
        if (err.status !== 409) throw err
        const held = activeClaims()[id]
        throw fail(409, `Das Gerät ist gerade belegt${held?.note ? ` (${held.note})` : ''}.`, { claimed: true })
      }
    } else if (what === 'finger') await control.touch(body.points, still)
    else if (what === 'text') await control.type(body.text, still)
    else if (what === 'home') await control.home(still)
    else if (what === 'ende') await control.stop()
    else throw fail(404, 'Das gibt es hier nicht.')
    return { json: { ok: true } }
  }
  return async (req, res, url, origin, still = () => true) => {
    let answer
    try {
      answer = await route(req, url, origin, still)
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
      // Unsichtbar eingebettet lenkte eine andere Seite Berührungen hierher.
      'content-security-policy': "frame-ancestors 'none'",
      'cross-origin-resource-policy': 'same-origin',
      ...answer.headers
    })
    res.end(answer.json ? JSON.stringify(answer.json) : answer.body)
  }
}
