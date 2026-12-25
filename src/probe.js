import { realpathSync } from 'node:fs'
import net from 'node:net'
import { sep } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

function probeHost(port, host, timeout) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host })
    const done = (result) => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(result)
    }
    socket.setTimeout(timeout)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

/** Belegt heißt: jemand nimmt eine TCP-Verbindung an. Eine PID-Datei zu einem
 *  toten Prozess ist die häufigste Lüge in solchen Werkzeugen.
 *  Vite (und andere) lauschen auf macOS oft nur auf ::1 - 127.0.0.1 allein
 *  würde sie als „frei“ und „nicht bereit“ missverstehen. */
export async function probePort(port, { hosts = ['127.0.0.1', '::1'], timeout = 400 } = {}) {
  const list = Array.isArray(hosts) ? hosts : [hosts]
  const results = await Promise.all(list.map((host) => probeHost(port, host, timeout)))
  return results.some(Boolean)
}

async function lsof(args) {
  try {
    const { stdout } = await run('lsof', args, { timeout: 5000 })
    return stdout
  } catch (err) {
    // lsof beendet sich mit 1, wenn nichts passt - das ist kein Fehler.
    return err.stdout ?? ''
  }
}

function parseLsof(stdout) {
  const rows = []
  for (const line of stdout.split('\n').slice(1)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 8) continue
    // Die Adresse steht vor dem abschließenden "(LISTEN)", nicht am Zeilenende.
    const port = Number(line.match(/:(\d+)\s+\(LISTEN\)\s*$/)?.[1] ?? line.match(/:(\d+)\s*$/)?.[1])
    rows.push({ command: parts[0], pid: Number(parts[1]), port: Number.isFinite(port) ? port : undefined })
  }
  return rows
}

export async function listenerOn(port) {
  const rows = parseLsof(await lsof(['-nP', `-iTCP:${port}`, '-sTCP:LISTEN']))
  return rows[0] ?? null
}

/**
 * `lsof -g` liefert auf macOS nichts Verlässliches - die Mitglieder der Gruppe
 * kommen darum aus `ps`, und erst danach wird nach offenen Ports gefragt.
 */
export async function groupMembers(pgid) {
  try {
    const { stdout } = await run('ps', ['-Ao', 'pid=,pgid=,rss='], { timeout: 5000 })
    return stdout
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter(([pid, group]) => Number.isFinite(pid) && group === Number(pgid))
      .map(([pid, , rss]) => ({ pid, rss: rss * 1024 }))
  } catch {
    return []
  }
}

/** Nach dem Start: lauscht die Prozessgruppe wirklich auf der zugewiesenen
 *  Nummer - oder ist Next.js still ausgewichen? */
export async function listeningPortsOfGroup(pgid) {
  const members = await groupMembers(pgid)
  if (!members.length) return []
  const rows = parseLsof(await lsof(['-nP', '-a', '-p', members.map((m) => m.pid).join(','), '-iTCP', '-sTCP:LISTEN']))
  return [...new Set(rows.map((r) => r.port).filter(Boolean))]
}

export function isAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

/** Alles, was ein Prozess gestartet hat, auch über mehrere Stufen. */
export async function descendantsOf(pid) {
  const { stdout } = await run('ps', ['-Ao', 'pid=,ppid='], { timeout: 5000 })
  const pairs = stdout.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number))
  const found = [pid]
  for (const parent of found) for (const [child, ppid] of pairs) if (ppid === parent && !found.includes(child)) found.push(child)
  return found.slice(1)
}

/** Startzeit eines Prozesses, wie `ps` sie sieht - zusammen mit der PID ein Ausweis. */
export async function startTimeOf(pid, { TZ = 'UTC' } = {}) {
  if (!pid) return null
  try {
    // Verglichen wird Text: In einer deutschen Shell oder nach einer Reise hieße derselbe Zeitpunkt anders.
    const env = { ...process.env, LC_ALL: 'C', TZ }
    if (!TZ) delete env.TZ
    const { stdout } = await run('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 5000, env })
    return stdout.trim() || null
  } catch {
    return null
  }
}

/**
 * Gehört die Gruppe noch uns? state.json überlebt einen Neustart, PIDs nicht:
 * dieselbe Nummer kann inzwischen eine Shell im Terminal sein. Erkannt wird die
 * eigene Gruppe an der Startzeit ihres Anführers, sonst daran, dass sie auf dem
 * zugewiesenen Port lauscht. Ohne Beleg wird nichts beendet.
 */
export async function ownsGroup({ pgid, pid, started, port }) {
  const leader = pgid ?? pid
  if (!leader) return false
  if (started) {
    const now = await startTimeOf(leader)
    // Früher stand hier die Ortszeit. Solche Einträge gelten weiter, bis der Server neu startet.
    if (now) return now === started || (await startTimeOf(leader, { TZ: null })) === started
  }
  if (!port) return false
  return (await listeningPortsOfGroup(leader)).includes(port)
}

/** So lange nach dem Start darf ein Server sich ablösen und zählt noch als der eigene. */
const DETACH_MS = 120_000

/**
 * Manche Server starten sich selbst als eigene Gruppe neu und beenden den Prozess, den devhub kennt.
 * Als eigener gilt so einer nur, wenn alles passt: zugewiesener Port, Ordner des Projekts, eigene Gruppe
 * ohne Elternprozess und kurz nach unserem Start entstanden.
 */
export async function detachedServer({ port, cwd, started, pgid }) {
  // Ältere Einträge stehen in Ortszeit, siehe `ownsGroup`.
  const begun = [Date.parse(`${started} UTC`), Date.parse(started)]
  if (!port || !cwd || Number.isNaN(begun[0])) return null
  const pid = (await listenerOn(port))?.pid
  if (!pid || pid === pgid) return null
  try {
    const { stdout } = await run('ps', ['-o', 'ppid=,pgid=', '-p', String(pid)], { timeout: 5000 })
    const [parent, group] = stdout.trim().split(/\s+/).map(Number)
    if (parent !== 1 || group !== pid) return null
    const since = await startTimeOf(pid)
    const born = Date.parse(`${since} UTC`)
    if (!begun.some((at) => born >= at && born - at <= DETACH_MS)) return null
    const dir = (await lsof(['-a', '-p', String(pid), '-d', 'cwd', '-Fn'])).match(/^n(.+)$/m)?.[1]
    const home = realpathSync(cwd)
    const place = dir && realpathSync(dir)
    return place === home || place?.startsWith(home + sep) ? { pid, pgid: pid, started: since } : null
  } catch {
    return null
  }
}
