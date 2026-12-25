import { createHash, randomBytes, randomInt } from 'node:crypto'
import http from 'node:http'
import { homedir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { configDir } from './paths.js'
import { listDevices, setDisplay } from './devices/index.js'
import { listenerOn, startTimeOf } from './probe.js'
import { freeSlot, moveToFront } from './queue.js'
import { withLock } from './registry.js'
import { down, restart, up } from './supervisor.js'
import { timestamp } from './util/fmt.js'
import { readJson, writeJson } from './util/json.js'

/**
 * Fernbedienung: ein zweiter Eingang neben dem Hub, für eine Oberfläche auf einem anderen
 * Rechner im Tailnet. Der Hub selbst bleibt auf 127.0.0.1; er zeigt Regeln, Skills und
 * Dateien. Hier gibt es nur, was in `actions` steht, und nur für gekoppelte Geräte.
 */
export const remoteFile = join(configDir, 'remote.json')
export const REMOTE_PORT = 4010
const CODE_MINUTES = 10
const CODE_TRIES = 5
// Ohne 0/O, 1/I/L: Der Code wird abgetippt.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'

const sha = (text) => createHash('sha256').update(text).digest('hex')
const fail = (status, message) => Object.assign(new Error(message), { status })

export const loadRemote = () => ({ enabled: false, port: REMOTE_PORT, devices: [], code: null, ...readJson(remoteFile, {}) })

function change(edit) {
  return withLock(
    async () => {
      const config = loadRemote()
      const result = edit(config)
      writeJson(remoteFile, config)
      return result
    },
    { file: `${remoteFile}.lock` }
  )
}

/** Nur die Tailscale-Adresse (100.64.0.0/10): Das WLAN soll diesen Eingang nicht sehen. */
export function tailnetAddress(interfaces = networkInterfaces()) {
  for (const entry of Object.values(interfaces).flat()) {
    const [a, b] = (entry?.address ?? '').split('.').map(Number)
    if (entry?.family === 'IPv4' && a === 100 && b >= 64 && b < 128) return entry.address
  }
  return null
}

export const setRemote = (enabled) => change((config) => void (config.enabled = enabled))

export async function createCode(now = Date.now()) {
  const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')
  await change((config) => {
    config.code = { hash: sha(code), until: now + CODE_MINUTES * 60_000, tries: 0 }
  })
  return code
}

/** Tauscht einen Code gegen den Schlüssel eines Geräts. Gespeichert wird nur dessen Prüfsumme. */
export async function pair(code, name, now = Date.now()) {
  const given = sha(String(code ?? '').toUpperCase().replace(/[^0-9A-Z]/g, ''))
  const token = randomBytes(32).toString('base64url')
  const ok = await change((config) => {
    const valid = config.code && now < config.code.until && config.code.tries < CODE_TRIES
    if (!valid) config.code = null
    else if (config.code.hash !== given) config.code.tries++
    else {
      config.code = null
      config.devices.push({
        id: randomBytes(3).toString('hex'),
        name: String(name ?? '').trim().slice(0, 60) || 'Gerät',
        hash: sha(token),
        pairedAt: new Date(now).toISOString()
      })
      return true
    }
    return false
  })
  if (!ok) throw fail(403, 'Der Code stimmt nicht oder ist abgelaufen.')
  return token
}

export const unpair = (id) =>
  change((config) => {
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

/** Was devhub nicht gestartet hat, hat keinen Vermerk. Gerade so etwas bleibt gern liegen, also den Prozess fragen. */
async function startOf(profile) {
  if (profile.startedAt) return profile.startedAt
  const proc = profile.processes.find((p) => p.foreign && p.port)
  const started = new Date((await startTimeOf(proc && (await listenerOn(proc.port))?.pid)) ?? NaN)
  return Number.isNaN(started.getTime()) ? null : started.toISOString()
}

/** Nur, was die Fernbedienung anzeigt: keine Pfade, keine Befehle, keine Logs. */
export async function remoteView({ projects, queue }) {
  const run = (t) => {
    const folder = t.cwd.split('/').slice(-2).join('/')
    return { id: t.id, label: withoutHome(t.label.replace(` in ${t.cwd}`, '')), folder, queuedAt: t.queuedAt, startedAt: t.startedAt }
  }
  return {
    queue: { running: queue.running.map(run), waiting: queue.waiting.map(run) },
    servers: await Promise.all(projects
      .filter((p) => p.adopted)
      .flatMap((p) =>
        p.profiles.map(async (profile) => ({
          name: p.name,
          title: p.title,
          profile: profile.profile,
          state: profile.state,
          startedAt: profile.state === 'gestoppt' ? null : await startOf(profile),
          foreign: profile.processes.some((proc) => proc.foreign)
        }))
      ))
  }
}

const remoteDevice = ({ id, name, model, os, platform, state, panel, test, problem, claim }) => ({
  id, name, model, os, platform, state, panel, test, problem,
  claim: claim && { until: claim.until, note: claim.note || claim.owner.split('/').at(-1) }
})

/** `up` und `down` liefern Befehle, Pfade und bei Fehlern Logzeilen mit. Hinaus geht nur, ob es geklappt hat. */
const outcome = async (running) => {
  const { ok, warnings } = await running
  return { ok, warnings: (warnings ?? []).map((w) => withoutHome(w.split('\n')[0].replace(/ Letzte Zeilen:$/, ''))) }
}

const profileOf = (body) => (typeof body.profile === 'string' ? body.profile : 'default')

/** Alles, was von außen geht. Was hier fehlt, gibt es nicht. */
const actions = [
  ['GET', /^\/remote\/devices$/, async () => ({ devices: (await listDevices({ apple: false })).map(remoteDevice) })],
  ['POST', /^\/remote\/servers\/([^/]+)\/up$/, ([name], body) => outcome(up(name, { profile: profileOf(body) }))],
  ['POST', /^\/remote\/servers\/([^/]+)\/down$/, ([name], body) => outcome(down(name, { profile: profileOf(body) }))],
  ['POST', /^\/remote\/servers\/([^/]+)\/restart$/, ([name], body) => outcome(restart(name, { profile: profileOf(body) }))],
  ['POST', /^\/remote\/queue\/([^/]+)\/first$/, ([id]) => moveToFront(id)],
  ['POST', /^\/remote\/queue\/([^/]+)\/free$/, ([id]) => freeSlot(id)],
  [
    'POST',
    /^\/remote\/devices\/([^/]+)\/display$/,
    async ([id], body) => {
      const device = (await listDevices({ apple: false })).find((d) => d.id === id)
      if (!device) throw fail(404, 'Das Gerät ist nicht mehr da.')
      await setDisplay(device, body.display === 'on' ? 'on' : 'off', { owner: 'devhub-Fernbedienung', force: body.force === true })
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
export function createRemote({ overview, forgetOverview }) {
  async function answer(req) {
    const path = new URL(req.url, 'http://remote').pathname
    if (req.method === 'GET' && path === '/remote/ping') return { ok: true }
    if (req.method === 'POST' && path === '/remote/pair') {
      const body = await bodyOf(req)
      return { token: await pair(body.code, body.name) }
    }
    const device = deviceOf(req)
    if (!device) throw fail(401, 'Dieses Gerät ist nicht gekoppelt.')
    if (req.method === 'GET' && path === '/remote/state') return remoteView(await overview())
    if (req.method === 'POST' && path === '/remote/unpair') return void (await unpair(device.id))
    for (const [method, pattern, run] of actions) {
      const match = req.method === method && path.match(pattern)
      if (!match) continue
      const body = method === 'POST' ? await bodyOf(req) : {}
      if (method === 'POST') console.log(`${timestamp()} devhub  Fernbedienung (${device.name}): ${decodeURIComponent(path.slice(8))}`)
      try {
        return await run(match.slice(1).map(decodeURIComponent), body)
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
      payload = { error: withoutHome(err.message) }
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
