import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { thaw } from './freeze.js'
import { stateDir } from './paths.js'
import { withLock } from './registry.js'
import { expectedMs, progressOf, ranMs, remember, watchOutput } from './run-progress.js'
import { readJson, writeJson } from './util/json.js'
import { measureMemory } from './util/memory.js'

/**
 * Warteschlange für schwere Läufe (volle Testsuiten, Bauten, Rendern).
 *
 * Es gibt keinen Verwalter: Jeder Wartende liest selbst die Marken und startet, wenn
 * er dran ist. So hängt kein Testlauf davon ab, dass der Hub läuft.
 *
 * Kurze Läufe gehen nacheinander. Wer länger als LONG_MS läuft (ein Film), hält niemanden mehr auf: Der
 * Nächste startet daneben, solange genug Speicher frei ist. So muss niemand vorher schätzen, wie lange etwas
 * dauert. Den langen Lauf dabei zurückzustufen (`taskpolicy -b`) lohnt nicht: Gemessen am 25.12.2026 rendert
 * ein Film dann nur noch mit einem Achtel des Tempos, und der kurze Lauf gewinnt kaum etwas.
 */
const LONG_MS = Number(process.env.DEVHUB_LONG_RUN_MS ?? 5 * 60_000)
const MAX_RUNNING = 3
export const queueDir = join(stateDir, 'queue')
const lockFile = join(stateDir, 'queue.lock')

/**
 * Ist beim Start kaum Speicher frei, lagert der Rechner aus, und alles wird langsamer als mit Warten.
 * Nach zehn Minuten geht es trotzdem los: Vielleicht gibt den Speicher niemand mehr her.
 */
export const MIN_MEMORY = Number(process.env.DEVHUB_MIN_MEMORY ?? 15)
/** Neben einem langen Lauf muss mehr frei sein, denn dessen Bedarf schwankt. Hier hilft auch Geduld nicht darüber hinweg. */
const MIN_MEMORY_BESIDE = MIN_MEMORY && MIN_MEMORY + 10
const MEMORY_PATIENCE_MS = Number(process.env.DEVHUB_MEMORY_PATIENCE_MS ?? 10 * 60_000)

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
 * Startzeit je PID und ob er angehalten ist (Strg-Z), gemessen mit einem einzigen `ps`. Die PID allein genügt nicht:
 * macOS vergibt sie neu, und ein fremder Prozess hielte den Platz für immer.
 */
function startTimes(pids) {
  return new Promise((resolve) => {
    const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' }
    const done = (err, stdout) => {
      // Exit 1 ohne Ausgabe heißt „keiner lebt“. Alles andere heißt: ps ging nicht (Sandbox).
      if (err && (err.code !== 1 || err.killed)) return resolve(null)
      const found = new Map()
      for (const line of stdout.split('\n')) {
        const [, pid, stat, start] = line.match(/^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/) ?? []
        if (pid && !stat.startsWith('Z')) found.set(Number(pid), { start, paused: stat.startsWith('T') })
      }
      resolve(found)
    }
    try {
      execFile('/bin/ps', ['-o', 'pid=,stat=,lstart=', '-p', pids.join(',')], { env, timeout: 5000 }, done)
    } catch (err) {
      done(err) // eine Sandbox verbietet schon den Aufruf
    }
  })
}

export async function identify(pid) {
  return { pid, start: (await startTimes([pid]))?.get(pid)?.start ?? null }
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
  const times = await startTimes([...new Set(tickets.flatMap((t) => [...t.processes, ...(t.frozen ?? [])].map((p) => p.pid)))])
  const lives = ({ pid, start }) => (times && start ? times.get(pid)?.start === start : pidExists(pid))
  const live = []
  for (const ticket of tickets) {
    // Angehaltene halten die Marke, bis sie jemand geweckt hat, auch wenn ihr Lauf längst tot ist.
    if ([...ticket.processes, ...(ticket.frozen ?? [])].some(lives)) {
      // Nur zum Lesen: In die Marke geschrieben, wäre es gleich veraltet.
      Object.defineProperty(ticket, 'orphan', { value: !ticket.processes.slice(0, 1).some(lives), enumerable: false })
      live.push({ ticket, paused: ticket.processes.some(({ pid }) => times?.get(pid)?.paused) })
    }
    else if (clean) rmSync(ticketFile(ticket.id), { force: true })
  }
  live.sort((a, b) => a.ticket.order - b.ticket.order)
  // Ein angehaltener Wartender behält seinen Rang, kann aber nicht starten. Er hielte alle dahinter auf.
  const stuck = ({ ticket, paused }) => paused && !ticket.startedAt
  return [...live.filter((t) => !stuck(t)), ...live.filter(stuck)].map((t) => t.ticket)
}

/** `devhub run` hart beendet, während sein Befehl stillstand: Niemand sonst weckte ihn wieder. */
async function wakeOrphans(tickets) {
  for (const { id, pausedAt, frozen, processes, orphan } of tickets) {
    if (!pausedAt || !orphan) continue
    await thaw(frozen ?? processes.slice(1))
    await notePause(id, null)
  }
}

function edit(id, change) {
  return locked(async () => {
    const ticket = readTickets().find((t) => t.id === id)
    if (ticket) writeJson(ticketFile(id), { ...ticket, ...change(ticket) })
  })
}

/** `frozen`: wer stillsteht, als [{ pid, start }]. Ohne `pausedAt` läuft er wieder. */
export const notePause = (id, pausedAt, frozen) =>
  edit(id, (t) => ({
    pausedAt: pausedAt ?? undefined,
    frozen: pausedAt ? frozen : undefined,
    pausedMs: (t.pausedMs ?? 0) + (!pausedAt && t.pausedAt ? Date.now() - Date.parse(t.pausedAt) : 0)
  }))

export async function snapshot() {
  const tickets = await liveTickets()
  await wakeOrphans(tickets)
  return {
    running: tickets.filter((t) => t.startedAt).map((t) => ({ ...t, orphan: t.orphan, progress: progressOf(t) })),
    waiting: tickets.filter((t) => !t.startedAt)
  }
}

/** So lange lässt ein Lauf, der allein sein will, andere neben einem langen vor. Danach bleibt der Platz für ihn frei. */
const ALONE_PATIENCE_MS = 60 * 60_000

/** Wer als Nächstes starten darf, oder null. Ob der Speicher reicht, entscheidet sich erst danach. */
export function nextUp({ running, waiting }, now = Date.now()) {
  if (!running.length) return waiting[0] ?? null
  const isLong = (t) => !t.alone && now - Date.parse(t.startedAt) >= LONG_MS
  // Steht einer wegen Speichermangel still, ist nichts übrig, was ein weiterer nehmen könnte.
  if (running.length >= MAX_RUNNING || !running.every(isLong) || running.some((t) => t.pausedAt)) return null
  for (const ticket of waiting) {
    if (!ticket.alone) return ticket
    if (now - Date.parse(ticket.queuedAt) > ALONE_PATIENCE_MS) return null
  }
  return null
}

/**
 * Stellt an und kommt zurück, sobald der Platz frei ist. `onWait` erhält die eigene
 * Position und was gerade läuft, aber nur, wenn sich daran etwas ändert. `alone`: für Messungen,
 * nichts anderes läuft daneben.
 */
export async function acquire({ label, alone = false, pausable = false, cwd = process.cwd(), onWait, signal, pollMs = 1000 }) {
  mkdirSync(queueDir, { recursive: true })
  const ticket = {
    id: randomBytes(3).toString('hex'),
    label: alone ? `${label} (allein)` : label,
    alone,
    // Nur `devhub run` hat den Befehl in der Hand und kann ihn anhalten.
    pausable,
    cwd,
    // Damit steht da später der Name der Sitzung statt des Ordners
    session: process.env.CLAUDE_CODE_SESSION_ID ?? null,
    queuedAt: new Date().toISOString(),
    startedAt: null,
    processes: [await identify(process.pid)],
    expectedMs: expectedMs({ cwd, label })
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
  let turnSince = null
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
      if (nextUp({ running, waiting }) === own) {
        const beside = running.length > 0
        turnSince = beside ? null : (turnSince ?? Date.now())
        const { available, pressure } = MIN_MEMORY ? await measureMemory() : {}
        // Ist die Messung gescheitert, spricht nichts gegen den Start. Daneben aber auch nichts dafür.
        const tooLittle = beside ? MIN_MEMORY > 0 && (available === null || available < MIN_MEMORY_BESIDE || pressure > 1) : available != null && available < MIN_MEMORY && Date.now() - turnSince < MEMORY_PATIENCE_MS
        if (tooLittle) {
          if (own.waitsFor !== 'memory') writeJson(ticketFile(ticket.id), { ...own, waitsFor: 'memory' })
          return { position: waiting.indexOf(own) + 1, running, memory: available }
        }
        Object.assign(ticket, own, { startedAt: new Date().toISOString(), waitsFor: undefined })
        writeJson(ticketFile(ticket.id), ticket)
        return { started: true }
      }
      // Vorgelassen worden, während er auf Speicher wartete: Jetzt wartet er wieder auf die Reihe.
      if (own.waitsFor) writeJson(ticketFile(ticket.id), { ...own, waitsFor: undefined })
      turnSince = null
      return { position: waiting.indexOf(own) + 1, running }
    })
    if (state?.started) break
    if (state) {
      const key = `${state.position}:${state.running.map((t) => t.id)}:${state.memory !== undefined}`
      if (key !== last) onWait?.(state)
      last = key
    }
    // Der Hub muss dafür nicht laufen.
    if (readTickets().some((t) => t.pausedAt)) await wakeOrphans(await liveTickets()).catch(() => {})
    await sleep(pollMs)
  }

  return {
    id: ticket.id,
    release,
    /** Liest den Fortschritt aus der Ausgabe von `pid` mit. Rückgabe: aufhören. */
    follow: (pid) => watchOutput({ pid, ran: () => ranMs(readTickets().find((t) => t.id === ticket.id) ?? ticket), save: (output) => edit(ticket.id, () => ({ output: output ?? undefined })) }),
    /** Gelungen: Die Dauer hilft, den nächsten Lauf dieses Namens zu schätzen. Vor `release` aufrufen. */
    async finished() {
      const own = readTickets().find((t) => t.id === ticket.id)
      if (own) await remember({ cwd, label }, ranMs(own)).catch(() => {})
    },
    /** Lebt der Befehl weiter, obwohl devhub hart beendet wurde, bleibt der Platz belegt. */
    async attach(pid) {
      const command = await identify(pid)
      if (!released) await edit(ticket.id, (t) => ({ processes: [...t.processes, command] }))
    }
  }
}

const changed = (message) => Object.assign(new Error(message), { status: 409 })

/** Ordnet einen Wartenden vor einem anderen ein, ohne `beforeId` ans Ende. `first` heißt: ganz nach vorn. */
async function place(id, beforeId, { first = false } = {}) {
  return locked(async () => {
    const waiting = (await liveTickets({ clean: true })).filter((t) => !t.startedAt)
    const ticket = waiting.find((t) => t.id === id)
    if (!ticket) throw Object.assign(new Error(`${id} wartet nicht (mehr)`), { status: 404 })
    if (id === beforeId) return { id }
    const others = waiting.filter((t) => t !== ticket)
    const index = first ? 0 : beforeId ? others.findIndex((t) => t.id === beforeId) : others.length
    // Wer verschiebt, sieht einen Stand von vorhin. Raten, was gemeint war, ordnete womöglich falsch.
    if (index < 0) throw changed('Die Warteschlange hat sich gerade geändert. Bitte noch einmal verschieben.')
    others.splice(index, 0, ticket)
    const start = Math.min(...waiting.map((t) => t.order))
    others.forEach((t, i) => t.order !== start + i && writeJson(ticketFile(t.id), { ...t, order: start + i }))
    return { id }
  })
}

export const moveToFront = (id) => place(id, null, { first: true })
export const moveBefore = (id, beforeId) => place(id, beforeId)

/**
 * Ein Lauf, der hängt, hielte sonst alle dahinter auf. Beendet wird er hier nicht: Bei Vitest
 * oder Gradle kennt devhub nur den Platzhalter, nicht den Lauf.
 */
export async function freeSlot(id) {
  return locked(async () => {
    const ticket = (await liveTickets()).find((t) => t.id === id && t.startedAt)
    if (!ticket) throw Object.assign(new Error(`${id} läuft nicht (mehr)`), { status: 404 })
    rmSync(ticketFile(id), { force: true })
    // Ohne Marke fände ihn niemand mehr, der ihn weckt.
    if (ticket.frozen) await thaw(ticket.frozen)
    return { id, label: ticket.label }
  })
}
