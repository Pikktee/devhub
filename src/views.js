import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import http2 from 'node:http2'
import { findTool, run } from './devices/tools.js'
import { frontOf, VIEW_OFFSET } from './phone-url.js'
import { changeRemote, loadRemote } from './remote-config.js'
import { timestamp } from './util/fmt.js'

/**
 * „Ansehen“: laufende Dev-Server auf gekoppelten Geräten im Tailnet öffnen.
 *
 * Jeder Server bekommt einen eigenen Port mit https auf der Tailscale-Adresse. Weil Dev-Server Anfragen
 * von diesem Rechner mehr erlauben (Dateien schreiben, Skripte starten), kommt hier nur durch, wer ein
 * gekoppeltes Gerät ist: Ohne Cookie geht es zur Fernbedienung, die eine einmalige Eintrittskarte ausstellt.
 */
const COOKIE = '__Host-devhub-ansicht'
const ENTER = '/__devhub/ansehen'
const TICKET_MS = 60_000
const COOKIE_SECONDS = 180 * 86_400

const fail = (status, message) => Object.assign(new Error(message), { status })

/** `URL.parse` gibt es erst ab Node 22. */
function parseUrl(text, base) {
  try {
    return new URL(text, base)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- Zugang

/**
 * Hängt an der Prüfsumme des Geräts: Wer abgemeldet wird, kommt sofort auch hier nicht mehr hinein. Und am Port: Was
 * sich eine Seite erschleicht, öffnet nur sie selbst, nicht die übrigen Server und nicht das iPhone.
 */
const passOf = (device, port) => `${device.id}.${createHmac('sha256', device.hash).update(`ansehen:${port}`).digest('base64url')}`
const cookieOf = (port) => `${COOKIE}-${port}`

const cookiesOf = (header = '') =>
  header
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const at = part.indexOf('=')
      return at < 0 ? [part, ''] : [part.slice(0, at), part.slice(at + 1)]
    })

function allowed(req, port) {
  const given = cookiesOf(req.headers.cookie).find(([name]) => name === cookieOf(port))?.[1]
  const { enabled, devices } = loadRemote()
  const device = given && enabled && devices.find((d) => d.id === given.split('.')[0])
  if (!device) return false
  const [a, b] = [Buffer.from(given), Buffer.from(passOf(device, port))]
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Was gerade offen ist (WebSockets, laufende Antworten), endet mit dem Abmelden und nicht erst, wenn es fertig ist. */
const connections = new Set()
function watchAccess(req, port, connection) {
  const entry = { still: () => allowed(req, port), close: () => connection.destroy() }
  connections.add(entry)
  connection.once('close', () => connections.delete(entry))
}
function closeForbidden() {
  for (const entry of connections) if (!entry.still()) entry.close()
}

const tickets = new Map()

/** Nur ein Pfad auf derselben Seite, sonst führte der Link nach dem Eintritt irgendwohin. */
const localPath = (path) => (typeof path === 'string' && /^\/(?![/\\])[^\\\s]*$/.test(path) ? path : '/')

const open = new Map() // öffentlicher Port → { server, origin, target }

/** Der Link für ein gekoppeltes Gerät. Er gilt einmal und eine Minute, das Cookie danach lange. */
export function openLink(device, port, path) {
  const view = open.get(port)
  if (!view) throw fail(404, 'Dieser Server läuft gerade nicht.')
  const now = Date.now()
  for (const [key, t] of tickets) if (t.until < now) tickets.delete(key)
  const ticket = randomBytes(24).toString('base64url')
  tickets.set(ticket, { device: device.id, port, until: now + TICKET_MS })
  return `${view.origin}${ENTER}?${new URLSearchParams({ karte: ticket, zu: localPath(path) })}`
}

function redeem(ticket, port) {
  const found = tickets.get(ticket)
  tickets.delete(ticket)
  if (!found || found.port !== port || found.until < Date.now()) return null
  return loadRemote().devices.find((d) => d.id === found.device) ?? null
}

/** Die Adresse der Oberfläche nennt sie selbst. Dorthin geht, wer ohne Cookie auf einen Link tippt. */
export async function rememberApp(origin) {
  if (typeof origin !== 'string' || !/^https:\/\/[\w.-]+(:\d+)?$/.test(origin) || loadRemote().app === origin) return
  await changeRemote((config) => void (config.app = origin))
}

// ---------------------------------------------------------------- Durchreichen

// Gehören zur einzelnen Verbindung; http2 lehnt sie ab.
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'http2-settings', 'te', 'trailer'])
const SUFFIX = /\.d(\d+)$/

/**
 * Cookies gelten je Rechnername, nicht je Port. Alle Server liegen hier unter einem Namen und meldeten sich
 * gegenseitig ab. Anmelde-Cookies (HttpOnly) tragen deshalb den Port im Namen; was die Seite selbst lesen
 * will, bleibt, wie es ist.
 */
function cookiesFor(header, port) {
  const own = new Map()
  const plain = new Map()
  for (const [name, value] of cookiesOf(header)) {
    if (name.startsWith(COOKIE)) continue
    const marked = name.match(SUFFIX)
    if (!marked) plain.set(name, value)
    else if (Number(marked[1]) === port) own.set(name.replace(SUFFIX, ''), value)
  }
  return [...new Map([...plain, ...own])].map(([name, value]) => `${name}=${value}`).join('; ')
}

const setCookieFrom = (line, port) => {
  // Den Zugang setzt nur devhub.
  if (line.trimStart().startsWith(COOKIE)) return []
  const kept = line.replace(/;\s*domain=[^;]*/i, '')
  return [/;\s*httponly/i.test(kept) ? kept.replace(/^([^=;]+)=/, `$1.d${port}=`) : kept]
}

function requestHeaders(req, { target, origin }) {
  const headers = {}
  for (const [name, value] of Object.entries(req.headers)) if (!name.startsWith(':') && !HOP.has(name)) headers[name] = value
  headers.host = target.host
  // Nur die eigene Adresse wird übersetzt. Eine fremde soll der Server als fremd erkennen.
  if (headers.origin === origin) headers.origin = target.origin
  if (headers.referer?.startsWith(`${origin}/`)) headers.referer = target.origin + headers.referer.slice(origin.length)
  const cookie = cookiesFor(req.headers.cookie, target.port)
  if (cookie) headers.cookie = cookie
  else delete headers.cookie
  return headers
}

function responseHeaders(res, { target, origin }) {
  const headers = {}
  for (const [name, value] of Object.entries(res.headers)) if (!HOP.has(name) && name !== 'strict-transport-security') headers[name] = value
  if (headers.location) {
    const to = parseUrl(headers.location)
    if (to && Number(to.port) === target.port && /^(127\.0\.0\.1|\[::1\]|(.+\.)?localhost)$/.test(to.hostname)) headers.location = origin + to.pathname + to.search + to.hash
  }
  if (headers['set-cookie']) headers['set-cookie'] = headers['set-cookie'].flatMap((line) => setCookieFrom(line, target.port))
  return headers
}

const say = (res, status, text) => {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><html lang="de"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light dark"><title>devhub</title><body style="font:17px/1.5 system-ui;margin:20vh auto;max-width:30ch;padding:0 20px"><p>${text}</p>`)
}

function answer(view, req, res) {
  const url = parseUrl(req.url, view.origin)
  if (!url) return say(res, 400, 'Diese Adresse ist ungültig.')
  if (url.pathname === ENTER) {
    const device = redeem(url.searchParams.get('karte'), view.port)
    if (!device) return say(res, 403, 'Dieser Link gilt nur einmal und ist abgelaufen. Bitte in devhub noch einmal öffnen.')
    res.writeHead(303, {
      location: localPath(url.searchParams.get('zu')),
      'set-cookie': `${cookieOf(view.port)}=${passOf(device, view.port)}; Path=/; Max-Age=${COOKIE_SECONDS}; HttpOnly; Secure; SameSite=Lax`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer'
    })
    return res.end()
  }
  if (!allowed(req, view.port)) {
    const { app } = loadRemote()
    const page = req.method === 'GET' && (req.headers['sec-fetch-mode'] ?? 'navigate') === 'navigate'
    if (!app || !page) return say(res, 401, 'Nur für Geräte, die mit devhub gekoppelt sind.')
    res.writeHead(302, { location: `${app}/ansehen?${new URLSearchParams({ port: String(view.port), pfad: url.pathname + url.search })}`, 'cache-control': 'no-store' })
    return res.end()
  }
  if (view.handle) return view.handle(req, res, url, view.origin, () => allowed(req, view.port))
  watchAccess(req, view.port, res)
  const { target } = view
  const upstream = http.request({ host: 'localhost', port: target.port, method: req.method, path: url.pathname + url.search, headers: requestHeaders(req, view) }, (from) => {
    from.on('error', () => res.destroy())
    try {
      res.writeHead(from.statusCode, responseHeaders(from, view))
    } catch {
      // http2 lehnt manches ab, was http/1 erlaubt, etwa Status über 599.
      from.destroy()
      return res.headersSent ? res.destroy() : say(res, 502, 'Der Server hat etwas geantwortet, das sich nicht weiterreichen lässt.')
    }
    from.pipe(res)
  })
  upstream.on('error', () => (res.headersSent ? res.destroy() : say(res, 502, 'Der Server antwortet nicht. Vielleicht startet er gerade neu.')))
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
}

/** WebSockets (Hot Reload). Der Browser prüft hier keine Herkunft, deshalb geschieht es an dieser Stelle. */
function upgrade(view, req, socket, head) {
  socket.on('error', () => socket.destroy())
  if (view.handle || !allowed(req, view.port) || req.headers.origin !== view.origin) return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
  watchAccess(req, view.port, socket)
  const headers = { ...requestHeaders(req, view), connection: 'Upgrade', upgrade: req.headers.upgrade }
  const upstream = http.request({ host: 'localhost', port: view.target.port, path: req.url, headers })
  upstream.on('error', () => socket.destroy())
  upstream.on('response', () => socket.destroy())
  upstream.on('upgrade', (res, other, rest) => {
    const lines = Object.entries(res.headers).flatMap(([name, value]) => [value].flat().map((v) => `${name}: ${v}`))
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`)
    if (rest.length) socket.write(rest)
    if (head.length) other.write(head)
    other.on('error', () => socket.destroy())
    other.on('close', () => socket.destroy())
    socket.on('close', () => other.destroy())
    socket.pipe(other).pipe(socket)
  })
  upstream.end()
}

/** `target`: { port, host, origin } des Dev-Servers, `origin`: die Adresse fürs Handy. `handle`: devhub antwortet selbst. */
export function createView({ port, origin, target, key, cert }) {
  const view = { port, origin, target, handle: target.handle }
  const server = http2.createSecureServer({ key, cert, allowHTTP1: true }, (req, res) => {
    // Was ein Dev-Server oder ein Browser schickt, darf devhub nicht beenden.
    try {
      answer(view, req, res)
    } catch (err) {
      console.error(`${timestamp()} devhub  Ansehen ${target.host}: ${err.message}`)
      res.destroy()
    }
  })
  server.on('upgrade', (req, socket, head) => {
    try {
      upgrade(view, req, socket, head)
    } catch {
      socket.destroy()
    }
  })
  server.on('sessionError', () => {})
  const sockets = new Set()
  server.on('secureConnection', (socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
  })
  view.server = server
  view.stop = () => {
    server.close()
    for (const socket of sockets) socket.destroy()
  }
  return view
}

// ---------------------------------------------------------------- Offen halten

const tailscale = () => findTool('tailscale', [process.env.TAILSCALE, '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'])

/** Name und Zertifikat dieses Rechners von Tailscale. Ohne https im Tailnet gibt es keine Adressen fürs Handy. */
export async function tailscaleCertificate() {
  const status = JSON.parse((await run(tailscale(), ['status', '--json', '--peers=false'])) ?? '{}')
  const host = status.CertDomains?.[0]
  if (!host) return null
  const pem = await run(tailscale(), ['cert', '--cert-file', '-', '--key-file', '-', '--min-validity', '168h', host], { timeout: 90_000 })
  const key = pem?.match(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/)?.[0]
  const cert = pem?.match(/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/)?.[0]
  return key && cert ? { host, key, cert } : null
}

/** Welche Seiten offen sein sollen: das Frontend jedes laufenden Servers, den devhub gestartet hat. */
export const wantedViews = (projects) =>
  projects
    .filter((p) => p.adopted)
    .flatMap((p) => p.profiles.map((profile) => frontOf(profile.processes)))
    .filter((front) => front?.listening && !front.foreign && front.port)
    .map((front) => ({ port: front.port, host: parseUrl(front.url)?.host ?? `localhost:${front.port}` }))
    .map((target) => ({ ...target, origin: `http://${target.host}` }))

const CERT_MS = 12 * 3_600_000
const RETRY_MS = 5 * 60_000

/** `own`: Seiten, die devhub selbst liefert, als [{ port, host, handle }]. */
export function keepViews({ overview, address, own = () => [], certificate = tailscaleCertificate, everyMs = 10_000 }) {
  let tls = null
  let askAgain = 0
  let busy = false
  let stopped = false
  const log = (text) => console.log(`${timestamp()} devhub  Ansehen: ${text}`)

  const close = (port) => {
    open.get(port)?.stop()
    open.delete(port)
  }
  const closeAll = () => [...open.keys()].forEach(close)

  async function check() {
    const { enabled, devices, viewHost } = loadRemote()
    const ip = enabled && devices.length ? address() : null
    if (!ip) return closeAll()
    if (Date.now() > askAgain) {
      const fresh = await certificate()
      askAgain = Date.now() + (fresh ? CERT_MS : RETRY_MS)
      if (!fresh) log('kein Zertifikat von Tailscale, neuer Versuch in 5 Minuten')
      else {
        tls = fresh
        for (const view of open.values()) view.server.setSecureContext({ key: tls.key, cert: tls.cert })
        if (viewHost !== tls.host) await changeRemote((config) => void (config.viewHost = tls.host))
      }
    }
    if (!tls) return
    const wanted = new Map([...wantedViews((await overview()).projects), ...own()].map((t) => [t.port, t]))
    if (stopped) return
    for (const [port, view] of open) if (view.ip !== ip || wanted.get(port)?.host !== view.target.host) close(port)
    for (const [port, target] of wanted) {
      if (open.has(port)) continue
      const at = port + VIEW_OFFSET
      const view = createView({ ...tls, port, origin: `https://${tls.host}:${at}`, target })
      view.ip = ip
      view.server.on('error', (err) => {
        console.error(`${timestamp()} devhub  Ansehen ${target.host} auf ${at}: ${err.message}`)
        if (open.get(port) === view) open.delete(port)
      })
      open.set(port, view)
      view.server.listen(at, ip)
    }
  }
  const safe = async () => {
    if (busy) return
    busy = true
    await check().catch((err) => console.error(`${timestamp()} devhub  Ansehen: ${err.message}`))
    busy = false
  }
  safe()
  const timer = setInterval(safe, everyMs)
  const access = setInterval(closeForbidden, Math.min(1000, everyMs))
  return () => {
    stopped = true
    clearInterval(timer)
    clearInterval(access)
    closeAll()
  }
}
