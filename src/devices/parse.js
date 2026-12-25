// Die reinen Teile der Geräteverwaltung: lesen, was adb und devicectl antworten,
// und daraus einen Zustand ableiten. Ohne Gerät prüfbar.

/** `offline` und `unauthorized` bleiben drin: Das ist ein Befund, kein fehlendes Gerät. */
export function parseAdbDevices(output) {
  return output
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [serial, state] = line.split(/\s+/)
      const route = serial.startsWith('emulator-') ? 'emulator' : /^[\d.]+:\d+$/.test(serial) ? 'network' : 'usb'
      return { serial, state, route }
    })
}

const ROUTE_RANK = { usb: 0, emulator: 1, network: 2 }

/**
 * Dasselbe Telefon hängt oft zweimal dran (Kabel und WLAN). Gruppiert wird nach der
 * Seriennummer der Hardware; das Kabel gewinnt, weil es an keinem Netz hängt.
 */
export function groupByHardware(entries) {
  const groups = new Map()
  for (const entry of entries) {
    const key = entry.hardware ?? entry.serial
    if (!groups.has(key)) groups.set(key, { id: key, routes: [] })
    groups.get(key).routes.push({ serial: entry.serial, route: entry.route })
  }
  for (const group of groups.values()) {
    group.routes.sort((a, b) => ROUTE_RANK[a.route] - ROUTE_RANK[b.route])
    group.serial = group.routes[0].serial
  }
  return [...groups.values()]
}

/** Ist das Panel an? `null`, wenn SurfaceFlinger nichts dazu sagt. Schlaf meldet ebenfalls `off`. */
export function parsePanelPower(surfaceDump) {
  const mode = /powerMode=(\w+)/.exec(surfaceDump)?.[1]
  if (!mode) return null
  return mode === 'Off' ? 'off' : 'on'
}

/** Liegt der Sperrbildschirm davor? `null`, wenn der Dump es nicht sagt. */
export function parseLocked(windowDump) {
  const showing = /\bisKeyguardShowing=(true|false)/.exec(windowDump)?.[1]
  return showing ? showing === 'true' : null
}

/** Antwort von `devicectl device info lockState`; `null` heißt, das Gerät hat nicht geantwortet. */
export function parseLockState(json) {
  try {
    const required = JSON.parse(json).result?.passcodeRequired
    return typeof required === 'boolean' ? required : null
  } catch {
    return null
  }
}

/**
 * Die Zustände haben verschiedene Auswege: Dunkel löst ein Befehl, gesperrt nur der
 * Mensch am Gerät, nicht erreichbar nur Kabel oder WLAN.
 */
export function readiness({ reachable, locked, panel, awake }) {
  if (!reachable) return 'nicht erreichbar'
  if (locked) return 'gesperrt'
  if (panel === 'off' || awake === false) return 'dunkel'
  // Ein fehlender Sperrzustand ist kein „bereit": Sonst tippt ein Agent gegen die Sperre.
  return locked === false ? 'bereit' : 'unklar'
}

/** Bei mehreren Treffern wird nicht geraten: Ein Griff am falschen Telefon fällt erst später auf. */
export function selectDevice(devices, wanted) {
  const names = (list) => list.map((d) => d.name).join(', ') || 'keins'
  if (!wanted) {
    if (devices.length === 1) return devices[0]
    throw new Error(devices.length ? `Mehrere Geräte, bitte eines nennen: ${names(devices)}` : 'Kein Gerät gefunden')
  }
  const exact = devices.find((d) => d.id === wanted)
  if (exact) return exact
  const needle = wanted.toLowerCase()
  const hits = devices.filter((d) =>
    [d.id, d.name, d.model, ...(d.routes ?? []).map((r) => r.serial)].some((v) => v?.toLowerCase().includes(needle))
  )
  if (hits.length === 1) return hits[0]
  throw new Error(
    hits.length ? `„${wanted}" passt auf mehrere: ${names(hits)}` : `Kein Gerät passt zu „${wanted}": ${names(devices)}`
  )
}

/** So lange gilt ein Abriss als Wackler. Danach hat jemand das Gerät mitgenommen. */
export const RECONNECT_MS = 2 * 60_000

/**
 * Was der Schirm-Wächter tut, nachdem scrcpy geendet hat: `restart`, `wait` oder `quit`.
 *
 * Nach einem langen Abriss gibt er auf: Wer das Telefon abgezogen und benutzt hat, soll beim
 * Einstecken keinen schwarzen Schirm bekommen. Drei Fehlstarts in Folge sind kein Wackler.
 */
export function keeperStep({ connected, goneMs, shortRuns }) {
  if (shortRuns >= 3 || goneMs > RECONNECT_MS) return 'quit'
  return connected ? 'restart' : 'wait'
}
