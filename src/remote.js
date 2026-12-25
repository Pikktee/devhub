import { randomBytes, randomInt } from 'node:crypto'
import http from 'node:http'
import { homedir, networkInterfaces } from 'node:os'
import { appleLive, described, listDevices, screenshot, setDisplay } from './devices/index.js'
import { CONTROL_OWNER, CONTROL_PORT, testRunFile } from './devices/control.js'
import { monitorState, setMonitors } from './monitors.js'
import { phoneUrlOf } from './phone-url.js'
import { freeSlot, moveBefore, moveToFront } from './queue.js'
import { activeClaims } from './devices/claims.js'
import { describeProject } from './discovery.js'
import { load as loadRegistry } from './registry.js'
import { changeRemote, loadRemote, remoteFile, REMOTE_PORT, sha } from './remote-config.js'
import { down, restart, up } from './supervisor.js'
import { timestamp } from './util/fmt.js'
import { openLink, rememberApp } from './views.js'

/**
 * Fernbedienung: ein zweiter Eingang neben dem Hub, für eine Oberfläche auf einem anderen
 * Rechner im Tailnet. Der Hub selbst bleibt auf 127.0.0.1; er zeigt Regeln, Skills und
 * Dateien. Hier gibt es nur, was in `actions` steht, und nur für gekoppelte Geräte.
 */
export { loadRemote, remoteFile, REMOTE_PORT }
const CODE_MINUTES = 10
// Ohne 0/O, 1/I/L: Der Code wird abgetippt.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'

const fail = (status, message) => Object.assign(new Error(message), { status })

/** Nur die Tailscale-Adresse (100.64.0.0/10): Das WLAN soll diesen Eingang nicht sehen. */
export function tailnetAddress(interfaces = networkInterfaces()) {
  for (const entry of Object.values(interfaces).flat()) {
    const [a, b] = (entry?.address ?? '').split('.').map(Number)
    if (entry?.family === 'IPv4' && a === 100 && b >= 64 && b < 128) return entry.address
  }
  return null
}

export const setRemote = (enabled) => changeRemote((config) => void (config.enabled = enabled))

export async function createCode(now = Date.now()) {
  const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')
  await changeRemote((config) => {
    config.code = { hash: sha(code), until: now + CODE_MINUTES * 60_000 }
  })
  return code
}

/** Für die eigene Oberfläche am Mac: alles außer den Prüfsummen. */
export function remoteStatus() {
  const { enabled, port, devices, code } = loadRemote()
  return {
    enabled,
    address: tailnetAddress(),
    port,
    codeUntil: code && Date.now() < code.until ? code.until : null,
    devices: devices.map(({ id, name, pairedAt }) => ({ id, name, pairedAt }))
  }
}

/**
 * Tauscht einen Code gegen den Schlüssel eines Geräts. Gespeichert wird nur dessen Prüfsumme.
 *
 * Fehlversuche werden nicht gezählt: Mit einer Grenze könnte jeder, der die Seite erreicht, das Koppeln
 * verhindern. Raten lohnt nicht, 31^8 Codes stehen gegen zehn Minuten.
 */
export async function pair(code, name, now = Date.now()) {
  const given = sha(String(code ?? '').toUpperCase().replace(/[^0-9A-Z]/g, ''))
  const matches = (config) => config.code?.hash === given && now < config.code.until
  const token = randomBytes(32).toString('base64url')
  // Erst ohne Sperre nachsehen: Falsche Codes sollen weder schreiben noch jemanden aufhalten.
  const ok = matches(loadRemote()) && (await changeRemote((config) => {
    if (!matches(config)) return false
    config.code = null
    config.devices.push({
      id: randomBytes(3).toString('hex'),
      name: String(name ?? '').trim().slice(0, 60) || 'Gerät',
      hash: sha(token),
      pairedAt: new Date(now).toISOString()
    })
    return true
  }))
  if (!ok) throw fail(403, 'Der Code stimmt nicht oder ist abgelaufen.')
  return token
}

export const unpair = (id) =>
  changeRemote((config) => {
    const found = config.devices.find((d) => d.id === id)
    config.devices = config.devices.filter((d) => d !== found)
    return found ?? null
  })

function deviceOf(req) {
  const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1]
  if (!token) return null
  const hash = sha(token)
  return loadRemote().devices.find((d) => d.hash === hash) ?? null
}

/** Der Ordner steht schon daneben; Pfade mit dem Benutzernamen gehen niemanden etwas an. */
const withoutHome = (text) => String(text).replaceAll(homedir(), '~')

/** Meldungen von devhub enthalten Logzeilen, Befehle und Pfade. Hinaus geht der erste Satz ohne Pfad. */
export const publicText = (text) =>
  String(text)
    .split('\n')[0]
    .replace(/ Letzte Zeilen:$/, '')
    .replace(/\(?(~|\/(Users|Volumes|private|var|opt|tmp))\/.*$/, '…')

/** Namen von Läufen enthalten den Befehl und damit oft Pfade, alles andere sind Zahlen und Programmnamen. */
export const remoteSystem = ({ byCpu, byMemory, ...rest }) => {
  const clean = (list) => list.map((c) => ({ ...c, name: withoutHome(c.name) }))
  return { ...rest, byCpu: clean(byCpu), byMemory: clean(byMemory) }
}

/** Nur, was die Fernbedienung anzeigt: keine Pfade, keine Befehle, keine Logs. */
export function remoteView({ projects, queue }) {
  const run = (t) => ({
    id: t.id,
    label: withoutHome(t.label.replace(` in ${t.cwd}`, '').replace(/^(ba|z)?sh -l?c /, '').replace(/^\/\S*\//, '')),
    session: t.sessionTitle ?? null,
    project: t.project ?? null,
    worktree: t.worktree ?? null,
    folder: t.cwd.split('/').slice(-2).join('/'),
    queuedAt: t.queuedAt,
    startedAt: t.startedAt,
    waitsFor: t.waitsFor ?? null,
    pausedAt: t.pausedAt ?? null,
    progress: t.progress ?? null,
    memory: t.memory ?? 0
  })
  return {
    queue: { running: queue.running.map(run), waiting: queue.waiting.map(run) },
    servers: projects
      .filter((p) => p.adopted)
      .flatMap((p) =>
        p.profiles.map((profile) => ({
          name: p.name,
          title: p.title,
          session: p.sessionTitle ?? null,
          profile: profile.profile,
          state: profile.state,
          startedAt: profile.since ?? null,
          lastUse: profile.lastUse ?? null,
          memory: profile.processes.reduce((sum, proc) => sum + (proc.memory ?? 0), 0),
          ...progressOf(p.name, profile),
          foreign: profile.processes.some((proc) => proc.foreign),
          view: profile.processes.find((proc) => proc.phoneUrl && proc.listening && !proc.foreign)?.phoneUrl ?? null
        }))
      )
  }
}

const remoteClaim = (claim) =>
  claim && { until: claim.until, note: claim.note || null, by: claim.sessionTitle || claim.owner.split('/').at(-1) }

const remoteDevice = ({ id, cable, name, model, os, platform, state, panel, test, problem, claim, screenshot }) => ({
  id, name, model, os, platform, state, panel, test, problem,
  screenshot: Boolean(screenshot) && state !== 'nicht erreichbar',
  // Gesperrt geht auch: Ohne Code entsperrt die Hilfs-App selbst.
  control: Boolean(cable && state !== 'nicht erreichbar' && testRunFile() && phoneUrlOf(CONTROL_PORT)),
  claim: remoteClaim(claim)
})

export async function deviceById(id) {
  const found = [...(await appleLive()), ...(await listDevices({ apple: false }))].find((d) => d.id === id)
  if (!found) throw fail(404, 'Das Gerät ist nicht mehr da.')
  return found
}

/** Belegt heißt: erst fragen. Die Antwort nennt, wer es benutzt und bis wann, nicht den Pfad. */
async function unlessClaimed(device, act) {
  try {
    return await act()
  } catch (err) {
    if (err.status !== 409) throw Object.assign(err, { details: { name: device.name } })
    const claim = remoteClaim(described(activeClaims()[device.id]))
    const message = `${device.name} ist belegt${claim ? ` von ${claim.by}${claim.note ? ` (${claim.note})` : ''}` : ''}.`
    throw Object.assign(fail(409, message), { details: { name: device.name, claim } })
  }
}

const jobs = new Map()
const jobKey = (name, profile) => `${name}#${profile}`
const PROBLEM_MS = 10 * 60_000

/** Ein alter Fehler sagt nichts mehr, wenn der Server inzwischen anders gestartet wurde. */
function progressOf(name, { profile, state }) {
  const job = jobs.get(jobKey(name, profile))
  const fresh = job?.problem && state !== 'läuft' && Date.now() < job.failedAt + PROBLEM_MS
  return { busy: job?.action ?? null, problem: fresh ? job.problem : null }
}

const STEPS = { up, down, restart }

/**
 * Ein Start kann Minuten dauern, so lange hält keine Handyverbindung. Nach kurzer Zeit kommt deshalb
 * `pending` zurück, und `state` zeigt, was läuft und ob es schiefging.
 */
async function operate(action, name, profile, waitMs = 5000) {
  const project = describeProject(loadRegistry(), name)
  if (!project?.profiles[profile]) throw fail(404, 'Dieses Projekt gibt es nicht mehr.')
  const key = jobKey(name, profile)
  if (jobs.get(key)?.action) throw fail(409, 'Hier läuft schon ein Start oder Stopp.')
  const job = { action, problem: null }
  jobs.set(key, job)
  const running = STEPS[action](name, { profile })
    .then(
      ({ ok, warnings, changed }) => ({ ok, changed: changed !== false, warnings: (warnings ?? []).map(publicText) }),
      (err) => {
        console.error(`${timestamp()} devhub  Fernbedienung ${action} ${name}: ${err.message}`)
        return { ok: false, changed: false, warnings: [publicText(err.message)] }
      }
    )
    .then((result) => {
      job.action = null
      if (result.ok) jobs.delete(key)
      else Object.assign(job, { problem: result.warnings.join(' '), failedAt: Date.now() })
      return result
    })
  let timer
  const late = new Promise((r) => (timer = setTimeout(r, waitMs, { ok: true, pending: true, changed: true, warnings: [] })))
  return Promise.race([running, late]).finally(() => clearTimeout(timer))
}

const profileOf = (body) => (typeof body.profile === 'string' ? body.profile : 'default')

async function remoteDevices() {
  const claims = activeClaims()
  const [android, apple] = await Promise.all([listDevices({ apple: false }), appleLive()])
  return [...android, ...apple.map((d) => ({ ...d, claim: described(claims[d.id]) }))].map(remoteDevice)
}

/** Alles, was von außen etwas tut. Was hier und in `answer` fehlt, gibt es nicht. */
const actions = [
  ['POST', /^\/remote\/open$/, (_params, body, device) => ({ url: openLink(device, body.port, body.path) })],
  [
    'POST',
    /^\/remote\/devices\/([^/]+)\/screenshot$/,
    async ([id], body) => {
      const device = await deviceById(id)
      const image = await unlessClaimed(device, () => screenshot(device, { owner: CONTROL_OWNER, force: body.force === true }))
      return { name: device.name, jpeg: image.toString('base64') }
    }
  ],
  ['POST', /^\/remote\/servers\/([^/]+)\/up$/, ([name], body) => operate('up', name, profileOf(body))],
  ['POST', /^\/remote\/servers\/([^/]+)\/down$/, ([name], body) => operate('down', name, profileOf(body))],
  ['POST', /^\/remote\/servers\/([^/]+)\/restart$/, ([name], body) => operate('restart', name, profileOf(body))],
  ['POST', /^\/remote\/queue\/([^/]+)\/first$/, ([id]) => moveToFront(id)],
  ['POST', /^\/remote\/queue\/([^/]+)\/move$/, ([id], body) => moveBefore(id, typeof body.before === 'string' ? body.before : null)],
  ['POST', /^\/remote\/queue\/([^/]+)\/free$/, ([id]) => freeSlot(id)],
  [
    'POST',
    /^\/remote\/devices\/([^/]+)\/display$/,
    async ([id], body) => {
      const device = await deviceById(id)
      await unlessClaimed(device, () => setDisplay(device, body.display === 'on' ? 'on' : 'off', { owner: CONTROL_OWNER, force: body.force === true }))
    }
  ]
]

async function bodyOf(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 10_000) throw fail(413, 'Anfrage zu groß')
  }
  try {
    const body = JSON.parse(raw || '{}')
    if (body && typeof body === 'object') return body
  } catch {
    /* unten */
  }
  throw fail(400, 'Erwartet wird JSON')
}

/** `hub` liefert Übersicht und Verwerfen des Zwischenstands; hereingereicht, weil api.js sonst im Kreis importiert. */
export function createRemote({ overview, forgetOverview, system, monitors = { state: monitorState, set: setMonitors } }) {
  async function answer(req) {
    const path = new URL(req.url, 'http://remote').pathname
    if (req.method === 'GET' && path === '/remote/ping') return { ok: true }
    if (req.method === 'POST' && path === '/remote/pair') {
      const body = await bodyOf(req)
      return { token: await pair(body.code, body.name) }
    }
    const device = deviceOf(req)
    if (!device) throw fail(401, 'Dieses Gerät ist nicht gekoppelt.')
    await rememberApp(req.headers['x-devhub-app'])
    if (req.method === 'GET' && path === '/remote/state') return remoteView(await overview())
    if (req.method === 'GET' && path === '/remote/system') return remoteSystem(await system())
    if (req.method === 'GET' && path === '/remote/devices') {
      const [devices, shown] = await Promise.all([remoteDevices(), monitors.state()])
      return { devices, asking: false, monitors: shown }
    }
    if (req.method === 'POST' && path === '/remote/monitors') {
      const { display } = await bodyOf(req)
      if (display !== 'on' && display !== 'off') throw fail(400, 'display: on oder off')
      return void (await monitors.set(display === 'on'))
    }
    if (req.method === 'POST' && path === '/remote/unpair') return void (await unpair(device.id))
    for (const [method, pattern, run] of actions) {
      const match = req.method === method && path.match(pattern)
      if (!match) continue
      const body = method === 'POST' ? await bodyOf(req) : {}
      if (method === 'POST') console.log(`${timestamp()} devhub  Fernbedienung (${device.name}): ${decodeURIComponent(path.slice(8))}`)
      try {
        return await run(match.slice(1).map(decodeURIComponent), body, device)
      } finally {
        if (method === 'POST') forgetOverview()
      }
    }
    throw fail(404, 'Das gibt es hier nicht.')
  }

  return http.createServer(async (req, res) => {
    let status = 200
    let payload
    try {
      payload = (await answer(req)) ?? { ok: true }
    } catch (err) {
      status = err.status ?? 500
      if (!err.status) console.error(`${timestamp()} devhub  Fernbedienung ${req.url}: ${err.message}`)
      payload = { error: publicText(err.message), ...err.details }
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  })
}

/**
 * Hält den Eingang so offen, wie es die Einstellung sagt. Tailscale startet nach der Anmeldung oft
 * später als der Hub und kann zwischendurch weg sein, deshalb wird nachgesehen statt einmal gestartet.
 */
export function keepRemote(hub, { everyMs = 10_000, address = tailnetAddress } = {}) {
  let server = null
  let bound = null
  const check = () => {
    const { enabled, port } = loadRemote()
    const host = enabled ? address() : null
    const wanted = host && `${host}:${port}`
    if (wanted === bound) return
    server?.close()
    server?.closeAllConnections()
    server = null
    bound = wanted
    if (!wanted) return
    const next = createRemote(hub)
    next.on('error', (err) => {
      console.error(`${timestamp()} devhub  Fernbedienung auf ${wanted}: ${err.message}`)
      if (server === next) bound = server = null
    })
    next.listen(port, host, () => console.log(`${timestamp()} devhub  Fernbedienung auf ${wanted}`))
    server = next
  }
  const safe = () => {
    try {
      check()
    } catch (err) {
      console.error(`${timestamp()} devhub  Fernbedienung: ${err.message}`)
    }
  }
  safe()
  const timer = setInterval(safe, everyMs)
  return () => {
    clearInterval(timer)
    server?.close()
    server?.closeAllConnections()
  }
}
