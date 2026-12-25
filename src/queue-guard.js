import { measureMemory } from './util/memory.js'
import { MIN_MEMORY, notePause, snapshot } from './queue.js'
import { descendantsOf } from './probe.js'

/**
 * Notbremse, solange mehrere schwere Läufe zugleich da sind. Vor dem Start zu messen genügt nicht: Ein Lauf
 * kann später auf 10 GB wachsen (so am 24.12.2026, danach war auch der Auslagerungsspeicher voll).
 *
 * Wird es eng, hält der am längsten laufende an, bis die anderen fertig sind oder wieder genug frei ist. Er
 * verliert nichts, und macOS kann seinen Speicher zusammenpacken. Beendet wird nie etwas.
 */
const PAUSE_BELOW = MIN_MEMORY
const RESUME_AT = MIN_MEMORY + 15
const MIN_PAUSE_MS = Number(process.env.DEVHUB_MIN_PAUSE_MS ?? 60_000)

/** `null` heißt: so lassen. `memory` nur, wenn mehrere laufen, sonst wird nicht gemessen. */
export function decide({ id, running, memory, pausedAt }, now = Date.now()) {
  if (running.length < 2 || !running.some((t) => t.id === id)) return pausedAt ? 'resume' : null
  if (pausedAt) return now - pausedAt >= MIN_PAUSE_MS && memory.available >= RESUME_AT && memory.pressure < 2 ? 'resume' : null
  if (memory.available >= PAUSE_BELOW && memory.pressure < 4) return null
  // Nur wer sich selbst anhalten kann, und einer nach dem anderen: Ein zweiter folgt, wenn das nicht reicht.
  const able = running.filter((t) => t.pausable && !t.pausedAt).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
  const active = running.filter((t) => !t.pausedAt)
  return active.length > 1 && able[0]?.id === id ? 'pause' : null
}

const send = (pids, signal) => {
  for (const pid of pids) {
    try {
      process.kill(pid, signal)
    } catch {
      /* schon weg */
    }
  }
}

export const treeOf = async (pid) => [pid, ...(await descendantsOf(pid).catch(() => []))]

/** Zweimal, weil der erste Durchgang jemanden erwischen kann, der gerade noch etwas startet. */
async function freeze(pid) {
  send(await treeOf(pid), 'SIGSTOP')
  send(await treeOf(pid), 'SIGSTOP')
}

export const thaw = async (pid) => send((await treeOf(pid)).reverse(), 'SIGCONT')

/** Wacht über den eigenen Lauf. Rückgabe: aufhören, und zwar nie mit angehaltenem Befehl. */
export function guard({ id, pid, say, everyMs = Number(process.env.DEVHUB_GUARD_MS ?? 3000), measure = measureMemory }) {
  let pausedAt = null
  let ended = false
  let work = Promise.resolve()
  async function check() {
    const { running } = await snapshot()
    const memory = running.length > 1 ? await measure() : null
    const what = ended ? null : decide({ id, running, memory, pausedAt })
    if (what === 'pause') {
      pausedAt = Date.now()
      // Erst der Vermerk: Stirbt devhub dazwischen, findet ihn der Hub und lässt den Befehl weiterlaufen.
      await notePause(id, new Date(pausedAt).toISOString())
      await freeze(pid)
      say(`angehalten, der Arbeitsspeicher ist knapp (${memory.available} % verfügbar). Geht von selbst weiter.`)
    } else if (what === 'resume') await resume()
  }
  async function resume() {
    await thaw(pid)
    pausedAt = null
    await notePause(id, null)
    say('läuft weiter')
  }
  const timer = PAUSE_BELOW ? setInterval(() => (work = work.then(check).catch(() => {})), everyMs) : null
  timer?.unref()
  return async () => {
    if (ended) return
    ended = true
    clearInterval(timer)
    await work
    if (pausedAt) await thaw(pid)
  }
}
