import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from './paths.js'
import { withLock } from './registry.js'
import { readJson, writeJson } from './util/json.js'

/**
 * Warteschlange für schwere Läufe (volle Testsuiten, Bauten, Rendern).
 *
 * Es gibt keinen Verwalter: Jeder Wartende liest selbst die Marken und startet, wenn
 * er dran ist. So hängt kein Testlauf davon ab, dass der Hub läuft.
 *
 * Es läuft immer nur einer, streng der Reihe nach. Eine Stufe „mittel“ für zwei zugleich gab es
 * kurz: Niemand konnte sagen, wo sie anfängt, und eng wird auf 16 GB zuerst der Speicher.
 */
export const queueDir = join(stateDir, 'queue')
const lockFile = join(stateDir, 'queue.lock')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ticketFile = (id) => join(queueDir, `${id}.json`)

/** Unter hoher Last dauert die Sperre auch einmal länger. Ein Fehler hieße: Der Lauf startet ohne Platz. */
async function locked(fn) {
  for (;;) {
    try {
      return await withLock(fn, { file: lockFile })
    } catch (err) {
      if (err.code !== 'LOCKED') throw err
    }
  }
}

/**
 * Startzeit je PID, gemessen mit einem einzigen `ps`. Die PID allein genügt nicht:
 * macOS vergibt sie neu, und ein fremder Prozess hielte den Platz für immer.
 */
function startTimes(pids) {
  return new Promise((resolve) => {
    const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' }
    execFile('/bin/ps', ['-o', 'pid=,stat=,lstart=', '-p', pids.join(',')], { env }, (err, stdout) => {
      // Exit 1 ohne Ausgabe heißt „keiner lebt“. Alles andere heißt: ps ging nicht (Sandbox).
      if (err && (err.code !== 1 || err.killed)) return resolve(null)
      const found = new Map()
      for (const line of stdout.split('\n')) {
        const [, pid, stat, start] = line.match(/^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/) ?? []
        if (pid && !stat.startsWith('Z')) found.set(Number(pid), start)
      }
      resolve(found)
    })
  })
}

export async function identify(pid) {
  return { pid, start: (await startTimes([pid]))?.get(pid) ?? null }
}

function pidExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

function readTickets() {
  let names
  try {
    names = readdirSync(queueDir)
  } catch {
    return []
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      try {
        return readJson(join(queueDir, name))
      } catch {
        return null // eben abgemeldet
      }
    })
    .filter((t) => t?.id && Array.isArray(t.processes))
}

async function liveTickets({ clean = false } = {}) {
  const tickets = readTickets()
  if (!tickets.length) return []
  const times = await startTimes([...new Set(tickets.flatMap((t) => t.processes.map((p) => p.pid)))])
  const lives = ({ pid, start }) => (times && start ? times.get(pid) === start : pidExists(pid))
  const live = []
  for (const ticket of tickets) {
    if (ticket.processes.some(lives)) live.push(ticket)
    else if (clean) rmSync(ticketFile(ticket.id), { force: true })
  }
  return live.sort((a, b) => a.order - b.order)
}

export async function snapshot() {
  const tickets = await liveTickets()
  return {
    running: tickets.filter((t) => t.startedAt),
    waiting: tickets.filter((t) => !t.startedAt)
  }
}

/**
 * Stellt an und kommt zurück, sobald der Platz frei ist. `onWait` erhält die eigene
 * Position und was gerade läuft, aber nur, wenn sich daran etwas ändert.
 */
export async function acquire({ label, cwd = process.cwd(), onWait, signal, pollMs = 1000 }) {
  mkdirSync(queueDir, { recursive: true })
  const ticket = {
    id: randomBytes(3).toString('hex'),
    label,
    cwd,
    queuedAt: new Date().toISOString(),
    startedAt: null,
    processes: [await identify(process.pid)]
  }
  let released = false
  const release = () => {
    released = true
    rmSync(ticketFile(ticket.id), { force: true })
  }

  await locked(async () => {
    ticket.order = Math.max(0, ...readTickets().map((t) => t.order)) + 1
    writeJson(ticketFile(ticket.id), ticket)
  })

  let last = ''
  for (;;) {
    if (signal?.aborted) {
      release()
      throw new Error('Warten abgebrochen')
    }
    const state = await locked(async () => {
      const tickets = await liveTickets({ clean: true })
      const running = tickets.filter((t) => t.startedAt)
      const waiting = tickets.filter((t) => !t.startedAt)
      const own = waiting.find((t) => t.id === ticket.id)
      if (!own) {
        // Jemand hat den Ordner geleert: wieder anmelden, nicht ewig auf nichts warten.
        writeJson(ticketFile(ticket.id), ticket)
        return null
      }
      if (!running.length && waiting[0] === own) {
        Object.assign(ticket, own, { startedAt: new Date().toISOString() })
        writeJson(ticketFile(ticket.id), ticket)
        return { started: true }
      }
      return { position: waiting.indexOf(own) + 1, running }
    })
    if (state?.started) break
    if (state) {
      const key = `${state.position}:${state.running.map((t) => t.id)}`
      if (key !== last) onWait?.(state)
      last = key
    }
    await sleep(pollMs)
  }

  return {
    id: ticket.id,
    release,
    /** Lebt der Befehl weiter, obwohl devhub hart beendet wurde, bleibt der Platz belegt. */
    async attach(pid) {
      ticket.processes.push(await identify(pid))
      // Ein kurzer Befehl kann inzwischen fertig sein; die Marke käme sonst zurück.
      if (!released) writeJson(ticketFile(ticket.id), ticket)
    }
  }
}

export async function moveToFront(id) {
  return locked(async () => {
    const waiting = (await liveTickets({ clean: true })).filter((t) => !t.startedAt)
    const ticket = waiting.find((t) => t.id === id)
    if (!ticket) throw Object.assign(new Error(`${id} wartet nicht (mehr)`), { status: 404 })
    if (waiting[0] !== ticket) writeJson(ticketFile(id), { ...ticket, order: waiting[0].order - 1 })
    return { id }
  })
}

/**
 * Ein Lauf, der hängt, hielte sonst alle dahinter auf. Beendet wird er hier nicht: Bei Vitest
 * oder Gradle kennt devhub nur den Platzhalter, nicht den Lauf.
 */
export async function freeSlot(id) {
  return locked(async () => {
    const ticket = (await liveTickets()).find((t) => t.id === id && t.startedAt)
    if (!ticket) throw Object.assign(new Error(`${id} läuft nicht (mehr)`), { status: 404 })
    rmSync(ticketFile(id), { force: true })
    return { id, label: ticket.label }
  })
}
