import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { logDir } from './paths.js'

const READ_BYTES = 1024 * 1024
const MAX_BYTES = 20 * 1024 * 1024
const KEEP_BYTES = 5 * 1024 * 1024

/** Das Ende einer Datei, ab dem ersten vollständigen Zeilenanfang. Ganz gelesen wird nie: Ein Log kann hunderte MB groß sein. */
export function readTail(file, bytes = READ_BYTES) {
  const fd = openSync(file, 'r')
  try {
    const { size } = fstatSync(fd)
    const start = Math.max(0, size - bytes)
    const buffer = Buffer.alloc(size - start)
    const read = readSync(fd, buffer, 0, buffer.length, start)
    const from = start ? buffer.indexOf(10) + 1 : 0
    return buffer.subarray(from, read)
  } finally {
    closeSync(fd)
  }
}

export function tailLog(file, lines = 12) {
  try {
    return readTail(file).toString('utf8').split('\n').filter(Boolean).slice(-lines)
  } catch {
    return []
  }
}

/**
 * Kürzt große Logs auf ihr Ende. Geschrieben wird in dieselbe Datei: Laufende Server halten sie offen
 * und hängen an (`a`), schreiben danach also einfach weiter.
 */
export function trimLogs({ dir = logDir, max = MAX_BYTES, keep = KEEP_BYTES } = {}) {
  let names = []
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.log'))
  } catch {
    return []
  }
  const trimmed = []
  for (const name of names) {
    const file = join(dir, name)
    try {
      const { size, atime, mtime } = statSync(file)
      if (size <= max) continue
      writeFileSync(file, readTail(file, keep))
      utimesSync(file, atime, mtime) // sonst sähe es aus, als hätte der Server eben etwas getan
      trimmed.push({ file, before: size })
    } catch {
      /* eben gelöscht oder nicht lesbar */
    }
  }
  return trimmed
}
