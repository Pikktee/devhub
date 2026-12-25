import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { childPath } from '../env.js'
import { home } from '../paths.js'
import * as registryStore from '../registry.js'

const exec = promisify(execFile)

/** `settings.devices`: `test` (Kennungen der Testgeräte), dazu auf Wunsch `adb` und `scrcpy` als Pfad. */
export const deviceSettings = () => registryStore.load().settings.devices ?? {}

/**
 * adb und scrcpy sind keine Abhängigkeiten: devhub benutzt sie, wenn sie da sind.
 * Unter launchd fehlt ANDROID_HOME, deshalb geht der Pfad auch über die Einstellung.
 */
export function findTool(name, candidates) {
  const onPath = childPath()
    .split(delimiter)
    .map((dir) => join(dir, name))
  return [...candidates, ...onPath].filter(Boolean).find((path) => existsSync(path)) ?? null
}

export const adbPath = () =>
  findTool('adb', [
    process.env.ADB,
    deviceSettings().adb,
    process.env.ANDROID_HOME && join(process.env.ANDROID_HOME, 'platform-tools', 'adb'),
    join(home, 'Library', 'Android', 'sdk', 'platform-tools', 'adb')
  ])

export const scrcpyPath = () =>
  findTool('scrcpy', [process.env.SCRCPY, deviceSettings().scrcpy, join(home, '.local', 'share', 'devhub', 'scrcpy', 'scrcpy')])

/** Fehlschlag wird zu `null`, wo „gibt es nicht" eine Antwort ist. */
export async function run(file, args, { timeout = 15000 } = {}) {
  if (!file) return null
  try {
    const { stdout } = await exec(file, args, { timeout, maxBuffer: 64 * 1024 * 1024 })
    return stdout
  } catch {
    return null
  }
}

/** Wie `run`, aber für Bilder: Als Text gelesen wären sie zerstört. */
export async function runBinary(file, args, { timeout = 15000 } = {}) {
  if (!file) return null
  try {
    return (await exec(file, args, { timeout, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' })).stdout
  } catch {
    return null
  }
}

export const shell = (serial, command, options) => run(adbPath(), ['-s', serial, 'shell', command], options)
