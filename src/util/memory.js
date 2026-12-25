import { execFile } from 'node:child_process'
import { freemem, totalmem } from 'node:os'

const MB = 1024 ** 2

export function parseMemory(text) {
  const value = (key) => text?.match(new RegExp(`^${key.replaceAll('.', '\\.')}: (.+)$`, 'm'))?.[1]
  const available = Number.parseInt(value('kern.memorystatus_level'), 10)
  const [, used, unit] = value('vm.swapusage')?.match(/used = ([\d.]+)([MG])/) ?? []
  return {
    available: Number.isFinite(available) ? available : null,
    pressure: Number(value('kern.memorystatus_vm_pressure_level')) || 1,
    swap: used ? Math.round(Number(used) * (unit === 'G' ? 1024 * MB : MB)) : 0
  }
}

/** `available` ist null, wenn die Messung scheitert.
 *  In Prozent verfügbar statt belegt: macOS füllt freien Speicher mit Zwischenspeichern, „belegt" ist fast immer hoch. */
export async function measureMemory() {
  const keys = ['kern.memorystatus_level', 'kern.memorystatus_vm_pressure_level', 'vm.swapusage']
  const text =
    process.platform === 'darwin' &&
    (await new Promise((resolve) => execFile('/usr/sbin/sysctl', keys, { timeout: 3000 }, (_err, stdout) => resolve(stdout))))
  const found = parseMemory(text || '')
  // `freemem` zählt auf dem Mac nur leere Seiten, etwa 1 %. Das sähe nach Speichernot aus, wo nur die Messung fehlt.
  const other = process.platform === 'darwin' ? null : Math.round((freemem() / totalmem()) * 100)
  return { ...found, total: totalmem(), available: found.available ?? other }
}
