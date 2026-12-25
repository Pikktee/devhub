import { execFile } from 'node:child_process'
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { worktreeInfo } from './git.js'
import { stateDir } from './paths.js'
import { descendantsOf } from './probe.js'
import { withLock } from './registry.js'
import { readJson, writeJson } from './util/json.js'

/**
 * Wie weit ein schwerer Lauf ist, ohne dass er oder ein Agent etwas dafür tut. Zwei Quellen:
 * Zahlen in seiner Ausgabe („120/480“, „35 %“), sonst die Dauer früherer Läufe desselben Namens im selben Projekt.
 * Gibt es beides nicht, bleibt es bei „läuft seit“. Eine erfundene Zahl wäre schlechter als keine.
 */
export const durationsFile = join(stateDir, 'run-durations.json')
const KEEP = 5
const KEEP_NAMES = 200

export const keyOf = ({ cwd, label }) => `${worktreeInfo(cwd)?.mainPath ?? cwd}\n${label.replace(` in ${cwd}`, '')}`

const stored = () => {
  try {
    return readJson(durationsFile, {})
  } catch {
    return {}
  }
}

/** Der mittlere der letzten Läufe. Streuen sie stark, heißen verschiedene Dinge gleich: dann keine Schätzung. */
export function expectedMs(run) {
  const known = [...(stored()[keyOf(run)]?.ms ?? [])].sort((a, b) => a - b)
  if (!known.length || known.at(-1) > known[0] * 3) return undefined
  return known[Math.floor((known.length - 1) / 2)]
}

export const remember = (run, ms) =>
  withLock(
    async () => {
      const all = stored()
      const key = keyOf(run)
      all[key] = { at: Date.now(), ms: [...(all[key]?.ms ?? []), Math.round(ms)].slice(-KEEP) }
      writeJson(durationsFile, Object.fromEntries(Object.entries(all).sort(([, a], [, b]) => b.at - a.at).slice(0, KEEP_NAMES)))
    },
    { file: `${durationsFile}.lock` }
  )

/** Rechenzeit ohne die Pausen, die die Notbremse einlegt. */
export const ranMs = ({ startedAt, pausedAt, pausedMs = 0 }, now = Date.now()) => (pausedAt ? Date.parse(pausedAt) : now) - Date.parse(startedAt) - pausedMs

function about(ms) {
  const min = ms / 60_000
  if (min < 1) return 'unter 1 min'
  const step = min < 15 ? 1 : min < 90 ? 5 : 30
  const rounded = Math.round(min / step) * step
  if (rounded < 90) return `rund ${rounded} min`
  return `rund ${Math.floor(rounded / 60)} h${rounded % 60 ? ` ${rounded % 60} min` : ''}`
}

/** `{ percent, text }` für die Anzeige, oder null, wenn sich nichts Ehrliches sagen lässt. */
export function progressOf(run, now = Date.now()) {
  if (!run.startedAt) return null
  const ran = ranMs(run, now)
  let done, left
  if (run.output) {
    const { first, last } = run.output
    done = last.done
    left = Math.max(0, ((1 - last.done) * (last.ran - first.ran)) / (last.done - first.done) - (ran - last.ran))
  } else if (run.expectedMs) {
    if (ran > run.expectedMs * 1.1) return { percent: null, text: `dauert länger als sonst (${about(run.expectedMs)})` }
    done = Math.min(0.95, ran / run.expectedMs)
    left = Math.max(0, run.expectedMs - ran)
  } else return null
  const percent = Math.min(99, Math.floor(done * 100))
  return { percent, text: `${run.output ? '' : 'etwa '}${percent} %${run.pausedAt ? '' : `, noch ${about(left)}`}` }
}

const COUNT = /(?<![\w/.:,-])(\d{1,7})\s?(?:\/|von|of)\s?(\d{1,7})(?![\w/:%-]|[.,]\d)/g
const PERCENT = /(?<![\w.,-])(\d{1,3}(?:[.,]\d+)?)\s?%/g

/** Die letzte Zahl im Text, die ein Fortschritt sein könnte. */
export function readNumbers(text) {
  for (const line of text.split(/[\r\n]+/).reverse()) {
    if (line.startsWith('devhub: ')) continue // eigene Meldungen nennen Prozente vom Arbeitsspeicher
    const count = [...line.matchAll(COUNT)].map(([, n, of]) => ({ of: Number(of), done: Number(n) / Number(of) })).filter((c) => c.of >= 3 && c.done <= 1)
    const percent = [...line.matchAll(PERCENT)].map(([, n]) => ({ of: '%', done: Number(n.replace(',', '.')) / 100 })).filter((c) => c.done <= 1)
    const found = percent.at(-1) ?? count.at(-1)
    if (found) return found
  }
  return null
}

/**
 * Ob eine Zahl Fortschritt ist, zeigt erst ihr Verlauf: gleiche Gesamtzahl, mehrfach gestiegen, nie gefallen.
 * Beginnt sie später von vorn, hat der Lauf mehrere Abschnitte, und sie sagt nichts über das Ganze.
 */
export function trackNumbers() {
  let first = null
  let last = null
  let steps = 0
  let parts = false
  const trusted = () => steps >= 3 && last.done < 1 && last.ran - first.ran >= 5000
  return (found, ran) => {
    if (parts) return null
    if (found && last && (found.of !== last.of || found.done < last.done)) {
      parts = steps >= 3
      first = last = null
      steps = 0
      if (parts) return null
    }
    if (found && found.done !== last?.done) {
      last = { ...found, ran }
      first ??= last
      steps++
    }
    return last && trusted() ? { first, last } : null
  }
}

/** Dateien, in die der Lauf schreibt. Nur gelesen: Eine eigene Leitung dazwischen veränderte, wie er sich verhält. */
async function outputFiles(pid) {
  const pids = [pid, ...(await descendantsOf(pid).catch(() => []))].slice(0, 40)
  const text = await new Promise((r) => {
    const lsof = execFile('/usr/sbin/lsof', ['-a', '-w', '-S', '2', '-p', pids.join(','), '-d', '1,2', '-Ftn'], { timeout: 5000 }, (_, out) => r(out ?? ''))
    // An einem toten Netzlaufwerk kann es hängen. Das soll das Ende des Laufs nicht aufhalten.
    lsof.unref()
    lsof.stdout.unref?.()
    lsof.stderr.unref?.()
  })
  return [...new Set([...text.matchAll(/^tREG\nn(\/.+)$/gm)].map(([, file]) => file))]
}

const TAIL = 8192
function tailOf(file, from) {
  const fd = openSync(file, 'r')
  try {
    const { size } = fstatSync(fd)
    // Kürzer als vorhin: neu angefangen
    const start = Math.max(size < from ? 0 : from, size - TAIL)
    const buffer = Buffer.alloc(size - start)
    return buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, start))
  } finally {
    closeSync(fd)
  }
}

/** Liest mit, solange der Lauf läuft. `ran()`: Rechenzeit bis jetzt, `save(output)`: neuer Stand oder null. */
export function watchOutput({ pid, ran, save, everyMs = Number(process.env.DEVHUB_PROGRESS_MS ?? 5000), files = outputFiles }) {
  const seen = new Map()
  let searchAt = 0
  let saved = null
  let busy = false
  async function look() {
    if (Date.now() >= searchAt) {
      // In einer Datei, die es beim Start schon gab, stehen womöglich Zahlen eines früheren Laufs.
      const known = searchAt > 0
      searchAt = Date.now() + 6 * everyMs
      for (const file of await files(pid)) if (!seen.has(file)) seen.set(file, { from: known ? 0 : statSync(file).size, track: trackNumbers() })
    }
    let best = null
    for (const [file, { from, track }] of seen) {
      let found = null
      try {
        found = readNumbers(tailOf(file, from))
      } catch {
        continue // gelöscht
      }
      const output = track(found, ran())
      if (output && (!best || output.last.ran > best.last.ran)) best = output
    }
    if (best?.last.ran === saved?.last.ran) return
    saved = best
    await save(best)
  }
  const timer = setInterval(async () => {
    if (busy) return
    busy = true
    await look().catch(() => {})
    busy = false
  }, everyMs)
  timer.unref()
  return () => clearInterval(timer)
}
