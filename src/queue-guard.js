import { same, signal, thaw, treeOf } from './freeze.js'
import { MIN_MEMORY, notePause, snapshot } from './queue.js'
import { measureMemory } from './util/memory.js'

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

/** `null` heißt: so lassen. `memory.available` ist null, wenn die Messung gescheitert ist: Dann ändert sich nichts. */
export function decide({ id, running, memory, pausedAt }, now = Date.now()) {
  const oldest = running.toSorted((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
  const active = running.filter((t) => !t.pausedAt)
  if (running.length < 2 || !running.some((t) => t.id === id)) return pausedAt ? 'resume' : null
  if (pausedAt) {
    // Einer läuft immer. Sonst warteten alle auf Speicher, den vielleicht niemand mehr hergibt.
    if (!active.length) return oldest.find((t) => !t.orphan)?.id === id ? 'resume' : null
    if (memory?.available == null) return null
    return now - pausedAt >= MIN_PAUSE_MS && memory.available >= RESUME_AT && memory.pressure < 2 ? 'resume' : null
  }
  if (memory?.available == null || (memory.available >= PAUSE_BELOW && memory.pressure < 4)) return null
  // Nur wer sich selbst anhalten kann, und einer nach dem anderen: Ein zweiter folgt, wenn das nicht reicht.
  const able = oldest.filter((t) => t.pausable && !t.orphan && !t.pausedAt)
  return active.length > 1 && able[0]?.id === id ? 'pause' : null
}

/** Wacht über den eigenen Lauf. Rückgabe: aufhören, und zwar nie mit angehaltenem Befehl. */
export function guard({ id, pid, say, everyMs = Number(process.env.DEVHUB_GUARD_MS ?? 3000), measure = measureMemory }) {
  let pausedAt = null
  let frozen = []
  let noted = false // steht in der Marke, dass er angehalten ist
  let ended = false
  let work = Promise.resolve()

  const clearNote = async () => {
    await notePause(id, null)
    noted = false
  }
  /** Erst der Vermerk, dann anhalten: Stirbt devhub dazwischen, weckt der nächste Blick in die Schlange, wen er nennt. */
  async function stop(processes) {
    frozen = [...frozen, ...processes]
    noted = true
    await notePause(id, new Date(pausedAt).toISOString(), frozen)
    if (!ended) signal(processes, 'SIGSTOP')
  }
  async function pause(available) {
    const tree = await treeOf(pid)
    if (!tree.length || ended) return
    pausedAt = Date.now()
    try {
      await stop(tree)
    } catch (err) {
      pausedAt = null
      frozen = []
      throw err
    }
    say(`angehalten, der Arbeitsspeicher ist knapp (${available} % verfügbar). Geht von selbst weiter.`)
    // Der erste Durchgang kann jemanden erwischen, der gerade noch etwas startet.
    const late = (await treeOf(pid)).filter((p) => !frozen.some((f) => same(f, p)))
    if (late.length && !ended) await stop(late)
  }
  async function resume() {
    await thaw(frozen)
    pausedAt = null
    frozen = []
    say('läuft weiter')
    await clearNote()
  }
  async function check() {
    if (ended) return
    if (noted && !pausedAt) await clearNote() // beim letzten Mal misslungen, etwa bei voller Platte
    const { running } = await snapshot()
    const memory = running.length > 1 ? await measure() : null
    const what = ended ? null : decide({ id, running, memory, pausedAt })
    if (what === 'pause') await pause(memory.available)
    else if (what === 'resume') await resume()
  }

  const timer = PAUSE_BELOW ? setInterval(() => (work = work.then(check).catch(() => {})), everyMs) : null
  timer?.unref()
  return async () => {
    if (ended) return
    ended = true
    clearInterval(timer)
    // Sofort, denn wer angehalten ist, hört auch auf kein Strg-C. Danach noch einmal, falls eben einer dazukam.
    if (frozen.length) await thaw(frozen)
    await work
    if (frozen.length) await thaw(frozen)
    if (noted) await clearNote().catch(() => {})
  }
}
