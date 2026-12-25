import { stat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { run } from './devices/tools.js'
import { stateDir } from './paths.js'
import * as stateStore from './state.js'
import { readJson, writeJson } from './util/json.js'

/**
 * Wann ein Server zuletzt benutzt wurde. Das führt niemand Buch, es zeigt sich an drei Spuren: Das Log wächst,
 * er rechnet, oder eine Verbindung bleibt offen.
 *
 * Kostet fast nichts: Die Prozessliste misst `system.js` ohnehin, dazu kommen ein `stat` je Log und einmal in der
 * Minute `netstat` (7 ms). Einen eigenen Takt gibt es nicht.
 */
const file = join(stateDir, 'activity.json')
const BUSY = 0.05 // Anteil eines Kerns. Im Leerlauf brauchen Dev-Server unter 1 %.
const NET_MS = 55_000
const SAVE_MS = 60_000
const GAP_MS = 10 * 60_000
const TOLERANCE_MS = 60_000
const REQUEST = /"method":"[A-Z]+"|\b(GET|POST|PUT|PATCH|DELETE|HEAD) \//

const read = () => {
  const saved = readJson(file, {})
  return { seen: saved.seen ?? 0, servers: saved.servers ?? {} }
}

/** Offene Verbindungen zu diesen Ports als `port fremdeAdresse`. */
export function connectionsTo(ports, text) {
  const found = new Set()
  for (const line of (text ?? '').split('\n')) {
    if (!line.includes('ESTABLISHED')) continue
    const [, , , local, remote] = line.trim().split(/\s+/)
    const port = Number(local?.slice(local.lastIndexOf('.') + 1))
    if (ports.has(port)) found.add(`${port} ${remote}`)
  }
  return found
}

/** Stehen im Log Zugriffe, gilt es auch rückwirkend. */
async function logsRequests(path) {
  let handle
  try {
    handle = await open(path)
    const { size } = await handle.stat()
    const buffer = Buffer.alloc(Math.min(size, 64 * 1024))
    await handle.read(buffer, 0, buffer.length, size - buffer.length)
    return REQUEST.test(buffer.toString('latin1'))
  } catch {
    return false
  } finally {
    await handle?.close()
  }
}
const writtenAt = (path) => stat(path).then((s) => s.mtimeMs, () => 0)

/**
 * `at` ist ein Zeitpunkt. Mit `exact: false` hat devhub seitdem nur nichts gesehen, davor weiß es niemand.
 * Direkt nach dem ersten Blick sagte das noch nichts, dann kommt null.
 */
function describe(entry, startedAt, now) {
  if (!entry || entry.startedAt !== startedAt) return null
  const exact = entry.exact || entry.used >= entry.from - TOLERANCE_MS
  if (!exact && now - entry.from < GAP_MS) return null
  return { at: new Date(exact ? entry.used : entry.from).toISOString(), exact }
}

export function createActivity({ netstat = () => run('/usr/sbin/netstat', ['-anp', 'tcp'], { timeout: 5000 }) } = {}) {
  let servers = null
  let connections = new Set()
  let lookedAt = 0
  let savedAt = 0
  let changed = false

  function save(now) {
    if (!servers) return
    writeJson(file, { seen: now, servers })
    savedAt = now
    changed = false
  }

  async function lingering(instances, now) {
    if (now - lookedAt < NET_MS) return new Set()
    lookedAt = now
    const ports = new Set(instances.flatMap(([, { processes }]) => processes.map((p) => p.port).filter(Boolean)))
    const open = ports.size ? connectionsTo(ports, await netstat()) : new Set()
    // Nur, wer beim vorigen Blick schon da war: devhub klopft selbst ständig kurz an, ob ein Port lauscht.
    const stayed = new Set([...open].filter((c) => connections.has(c)).map((c) => Number(c.split(' ')[0])))
    connections = open
    return stayed
  }

  /** `processes` mit `pgid` und der Rechenzeit `cpu` der letzten `seconds` Sekunden. */
  async function observe({ at, seconds, processes }) {
    const spent = new Map()
    for (const { pgid, cpu } of processes) spent.set(pgid, (spent.get(pgid) ?? 0) + cpu)
    const instances = Object.entries(stateStore.load().instances).filter(([, { processes: own = [] }]) => own.some((p) => spent.has(p.pgid)))
    if (!servers) {
      const saved = read()
      servers = saved.servers
      // Was geschah, während devhub aus war, weiß es nicht.
      if (at - saved.seen > GAP_MS) for (const entry of Object.values(servers)) entry.from = at
    }
    const stayed = await lingering(instances, at)
    const next = {}
    for (const [key, { startedAt, processes: own }] of instances) {
      const logs = own.map((p) => p.logFile).filter(Boolean)
      let entry = servers[key]
      if (entry?.startedAt !== startedAt) entry = { startedAt, used: Date.parse(startedAt) || at, from: at, exact: false }
      if (!entry.exact && entry.from === at) entry.exact = (await Promise.all(logs.map(logsRequests))).some(Boolean)
      const busy = own.some((p) => spent.get(p.pgid) / seconds > BUSY || stayed.has(p.port))
      const used = Math.round(Math.max(entry.used, busy ? at : 0, ...(await Promise.all(logs.map(writtenAt)))))
      if (used !== entry.used || entry !== servers[key]) changed = true
      next[key] = Object.assign(entry, { used })
    }
    servers = next
    if (changed && at - savedAt >= SAVE_MS) save(at)
  }

  return {
    observe,
    lastUseOf: (project, profile, startedAt, now = Date.now()) => describe(servers?.[stateStore.keyOf(project, profile)], startedAt, now),
    close: () => save(Date.now())
  }
}

/** Für die Kommandozeile: der Stand, den der Hub zuletzt abgelegt hat, höchstens eine Minute alt. */
export function savedLastUse() {
  const { servers } = read()
  return (project, profile, startedAt, now = Date.now()) => describe(servers[stateStore.keyOf(project, profile)], startedAt, now)
}
