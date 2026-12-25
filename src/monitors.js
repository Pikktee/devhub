import { run } from './devices/tools.js'

/** Die Bildschirme dieses Macs. Er selbst bleibt wach, Läufe und Testgeräte merken nichts davon. */

/** 'on', 'off' oder null, wenn keiner angeschlossen ist oder die Abfrage scheitert. */
export function parseMonitors(json) {
  try {
    const all = JSON.parse(json).SPDisplaysDataType.flatMap((card) => card.spdisplays_ndrvs ?? [])
    if (!all.length) return null
    return all.every((d) => d.spdisplays_asleep === 'spdisplays_yes') ? 'off' : 'on'
  } catch {
    return null
  }
}

export const monitorState = async () => parseMonitors(await run('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'], { timeout: 5000 }))

/** `delayMs`: Wer am Mac klickt, hat die Hand noch an der Maus, und jede Bewegung weckte sie gleich wieder. */
export async function setMonitors(on, { delayMs = 0, exec = run, state = monitorState } = {}) {
  await new Promise((r) => setTimeout(r, delayMs))
  // `caffeinate -u` gilt als Tastendruck. Es verlängert nur um die angegebene Sekunde.
  const done = on ? await exec('/usr/bin/caffeinate', ['-u', '-t', '1']) : await exec('/usr/bin/pmset', ['displaysleepnow'])
  if (done === null) throw new Error(`Die Monitore ließen sich nicht ${on ? 'ein' : 'aus'}schalten.`)
  // Sie brauchen ein, zwei Sekunden. Wer gleich danach fragt, bekäme sonst noch den alten Zustand.
  for (let i = 0; i < 6 && (await state()) === (on ? 'off' : 'on'); i++) await new Promise((r) => setTimeout(r, 250))
}
