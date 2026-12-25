import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { stateDir } from './paths.js'
import { load as loadRegistry } from './registry.js'
import { diskLevel, gigabytes, memoryLevel } from './system.js'
import { timestamp } from './util/fmt.js'
import { readJson, writeJson } from './util/json.js'

/**
 * Meldet, wenn eine Platte fast voll ist oder der Arbeitsspeicher länger knapp bleibt.
 *
 * Wohin, entscheidet `settings.alertCommand`: ein Programm, das eine Meldung als JSON auf stdin bekommt.
 * Einstellen lässt es sich nur auf der Kommandozeile, nicht über die Oberfläche: Der Hub führt es aus.
 */
export const alertsFile = join(stateDir, 'alerts.json')
const RANK = { ok: 0, warn: 1, bad: 2 }
const MEMORY_PATIENCE_MS = 5 * 60_000
const MEMORY_AGAIN_MS = 6 * 60 * 60_000
const RETRY_MS = 10 * 60_000

export function deliver(command, alert) {
  return new Promise((resolve) => {
    const child = spawn(command, [], { stdio: ['pipe', 'ignore', 'pipe'], timeout: 30_000 })
    let problem = ''
    child.stderr.on('data', (chunk) => (problem = (problem + chunk).slice(-500)))
    child.once('error', (err) => resolve({ ok: false, problem: err.message }))
    // `exit`, nicht `close`: Lässt das Programm etwas im Hintergrund laufen, käme `close` nie.
    child.once('exit', (code) => resolve({ ok: code === 0, problem: problem.trim() || `Code ${code}` }))
    child.stdin.on('error', () => {})
    child.stdin.end(`${JSON.stringify(alert)}\n`)
  })
}

export function createAlerts({
  command = () => loadRegistry().settings.alertCommand,
  send = deliver,
  now = Date.now,
  file = alertsFile
} = {}) {
  let lowSince = null
  let retryAt = 0

  async function raise(state, key, entry, alert) {
    const { ok, problem } = await send(command(), { key, at: new Date(now()).toISOString(), ...alert })
    if (!ok) {
      retryAt = now() + RETRY_MS
      console.error(`${timestamp()} devhub  Warnung „${alert.title}“ ließ sich nicht melden: ${problem}`)
      return
    }
    console.log(`${timestamp()} devhub  Warnung gemeldet: ${alert.title}`)
    state[key] = entry
    writeJson(file, state)
  }

  async function check({ disks, memory }, read) {
    const low = memoryLevel(memory)
    lowSince = low === 'ok' ? null : (lowSince ?? now())
    if (!command() || now() < retryAt) return
    const state = readJson(file, {})

    for (const disk of disks) {
      const key = `disk:${disk.name}`
      const level = diskLevel(disk)
      const told = state[key]?.level ?? 'ok'
      if (RANK[level] > RANK[told]) {
        await raise(state, key, { level, at: now() }, {
          level,
          title: `${disk.name} ist fast voll`,
          text: `${disk.name}: Es sind nur noch ${gigabytes(disk.free)} frei.`,
          values: { Frei: gigabytes(disk.free), Größe: gigabytes(disk.total) }
        })
        continue
      }
      // Erst mit etwas Abstand wieder scharf, sonst meldete ein Wert an der Grenze sich ständig neu.
      const settled = diskLevel({ ...disk, free: disk.free * 0.8 })
      if (RANK[settled] < RANK[told]) {
        if (settled === 'ok') delete state[key]
        else state[key] = { ...state[key], level: settled }
        writeJson(file, state)
      }
    }

    // Kurze Engpässe beim Bauen sind normal und gehen von selbst vorbei.
    const lasting = lowSince !== null && now() - lowSince >= MEMORY_PATIENCE_MS
    if (lasting && now() - (state.memory?.at ?? 0) >= MEMORY_AGAIN_MS) {
      const [first, ...others] = (await read()).byMemory.slice(0, 3)
      await raise(state, 'memory', { level: low, at: now() }, {
        level: low,
        title: 'Arbeitsspeicher ist knapp',
        text: `Seit mindestens 5 Minuten sind nur noch ${memory.available} % verfügbar.${first ? ` Am meisten braucht „${first.name}“.` : ''}`,
        values: Object.fromEntries([
          ['Verfügbar', `${memory.available} %`],
          ...[first, ...others].filter(Boolean).map((c) => [c.name, gigabytes(c.bytes, 1)])
        ])
      })
    }
  }

  let checking = null
  return (state, read) => (checking ??= check(state, read).finally(() => (checking = null)))
}
