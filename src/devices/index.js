import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as registryStore from '../registry.js'
import { placeOf } from '../sessions.js'
import { activeClaims, assertFree } from './claims.js'
import { createAppleLive } from './apple-live.js'
import { displayOff, displayOn, panelPower } from './display.js'
import { groupByHardware, parseAdbDevices, parseLocked, parseLockState, readiness } from './parse.js'
import { onCable } from './usbmux.js'
import { adbPath, deviceSettings, run, runBinary, shell } from './tools.js'

const HINTS = {
  dunkel: 'devhub device ready',
  gesperrt: 'am Gerät entsperren',
  'nicht erreichbar': 'entsperren und ans Kabel oder ins selbe WLAN'
}
const withHint = (device) => ({ ...device, hint: HINTS[device.state] ?? null })

async function androidDevices(test) {
  const adb = adbPath()
  const entries = parseAdbDevices((await run(adb, ['devices', '-l'])) ?? '')
  const online = entries.filter((entry) => entry.state === 'device')
  await Promise.all(
    online.map(async (entry) => {
      entry.hardware = (await shell(entry.serial, 'getprop ro.serialno'))?.trim() || entry.serial
    })
  )
  const devices = await Promise.all(
    groupByHardware(online).map(async (group) => {
      const [props, power, windows, panel, stayOn] = await Promise.all([
        shell(group.serial, 'getprop ro.product.manufacturer; getprop ro.product.model; getprop ro.build.version.release'),
        shell(group.serial, 'dumpsys power'),
        shell(group.serial, 'dumpsys window'),
        panelPower(group.serial),
        shell(group.serial, 'settings get global stay_on_while_plugged_in')
      ])
      const [manufacturer, model, os] = (props ?? '').split('\n').map((line) => line.trim())
      const isTest = test.includes(group.id)
      return {
        ...group,
        platform: 'android',
        name: [manufacturer, model].filter(Boolean).join(' ') || group.id,
        model,
        os: `Android ${os}`,
        test: isTest,
        screenshot: true,
        panel,
        state: readiness({
          reachable: true,
          locked: parseLocked(windows ?? ''),
          panel,
          awake: power === null ? undefined : /mWakefulness=Awake/.test(power)
        }),
        // Bit 1 Netzteil, Bit 2 USB. Welches von beiden ein Mac ist, meldet jedes Gerät anders.
        problem:
          isTest && stayOn !== null && (Number(stayOn) & 3) !== 3
            ? 'Bleibt am Strom nicht an und sperrt sich: „Aktiv lassen" in den Entwickleroptionen einschalten.'
            : null
      }
    })
  )
  const broken = entries
    .filter((entry) => entry.state !== 'device')
    .map((entry) => ({
      id: entry.serial,
      serial: entry.serial,
      routes: [{ serial: entry.serial, route: entry.route }],
      platform: 'android',
      name: entry.serial,
      test: false,
      state: 'nicht erreichbar',
      problem: `adb meldet „${entry.state}"`
    }))
  return [...devices, ...broken]
}

/** devicectl antwortet nur in eine Datei verlässlich; stdout ist für Menschen und ändert sich. */
async function devicectl(args, timeout = 12000) {
  const file = join(tmpdir(), `devhub-devicectl-${randomUUID()}.json`)
  try {
    await run('/usr/bin/xcrun', ['devicectl', ...args, '--quiet', '--json-output', file], { timeout })
    return readFileSync(file, 'utf8')
  } catch {
    return null
  } finally {
    rmSync(file, { force: true })
  }
}

/**
 * Nach einer Pause scheitert die erste Anfrage nach rund 18 s mit „Could not allocate a resource",
 * die zweite antwortet sofort (iPad 6, 2026-12-25). Ohne zweiten Versuch gälte es als weg.
 */
async function askLocked(id, gone) {
  const ask = async (seconds) =>
    parseLockState(
      (await devicectl(['device', 'info', 'lockState', '--device', id, '--timeout', String(seconds)], (seconds + 5) * 1000)) ?? ''
    )
  const first = await ask(gone ? 8 : 25)
  return first === null && !gone ? ask(8) : first
}

/** Was der Mac über gekoppelte Geräte weiß, ohne sie zu fragen. Das dauert keine halbe Sekunde. */
async function appleList(test) {
  let list
  try {
    list = JSON.parse(await devicectl(['list', 'devices']))?.result?.devices ?? []
  } catch {
    return []
  }
  const cable = await onCable().catch(() => [])
  return list.map((entry) => ({
    id: entry.identifier,
    cable: cable.some((d) => d.udid === entry.hardwareProperties?.udid),
    udid: entry.hardwareProperties?.udid ?? null,
    platform: 'ios',
    name: entry.deviceProperties?.name ?? entry.identifier,
    model: entry.hardwareProperties?.marketingName,
    os: `iOS ${entry.deviceProperties?.osVersionNumber}`,
    test: test.includes(entry.identifier),
    gone: entry.connectionProperties?.tunnelState === 'unavailable',
    // iPadOS 17 lehnt Bildschirmfotos ab (iPad 6, 2026-12-25), neuere Geräte melden die Fähigkeit.
    screenshot: Number.parseInt(entry.deviceProperties?.osVersionNumber, 10) > 17,
    problem: null
  }))
}

/** Gefragt wird das Gerät: Der Tunnel steht auch bei einem erreichbaren auf „disconnected". */
async function withLockState({ gone, ...device }) {
  const locked = await askLocked(device.id, gone)
  return { ...device, state: readiness({ reachable: locked !== null, locked }) }
}

const appleDevices = async (test) => Promise.all((await appleList(test)).map(withLockState))

export const appleLive = createAppleLive({ list: () => appleList(deviceSettings().test ?? []), complete: withLockState })

/** Dazu der Name der Sitzung, die das Gerät belegt. */
export const described = (claim) =>
  claim ? { ...claim, sessionTitle: placeOf({ cwd: claim.owner, session: claim.session }).sessionTitle } : null

/** Alle Geräte mit Zustand und Belegung. `apple: false` spart die Sekunden, die devicectl braucht. */
export async function listDevices({ apple = true, android: withAndroid = true } = {}) {
  const test = deviceSettings().test ?? []
  const [android, ios] = await Promise.all([withAndroid ? androidDevices(test) : [], apple ? appleDevices(test) : []])
  const claims = activeClaims()
  return [...android, ...ios].map((device) => withHint({ ...device, claim: described(claims[device.id]) }))
}

/** Umschalten stört eine laufende Messung, auch das Einschalten. Deshalb gilt die Belegung für beides. */
export async function setDisplay(device, wanted, { owner, force = false }) {
  if (device.platform !== 'android') throw new Error(`${device.name}: Den Schirm schaltet devhub nur an Android-Geräten.`)
  if (device.state === 'nicht erreichbar') throw new Error(`${device.name} ist nicht erreichbar.`)
  if (!['on', 'off', 'toggle'].includes(wanted)) throw Object.assign(new Error('display: on, off oder toggle'), { status: 400 })
  if (!force) assertFree(device, owner)
  // Gemessen, nicht gemerkt: Der Wächter kann laufen und der Schirm trotzdem an sein.
  const off = wanted === 'toggle' ? device.panel !== 'off' : wanted === 'off'
  await (off ? displayOff(device) : displayOn(device))
  return off ? 'off' : 'on'
}

/** Nur eingetragene Testgeräte dürfen entsperrt dunkel bleiben. */
export async function markAsTest(device, on) {
  await registryStore.withLock(async () => {
    const registry = registryStore.load()
    const devices = registry.settings.devices ?? {}
    const test = new Set(devices.test ?? [])
    if (on) test.add(device.id)
    else test.delete(device.id)
    registry.settings.devices = { ...devices, test: [...test] }
    registryStore.save(registry)
  })
}

/**
 * Was gerade auf dem Gerät zu sehen ist, als JPEG. Geht auch bei dunklem Schirm. Eine Belegung gilt
 * hier ebenfalls, denn das Aufnehmen kostet das Gerät Rechenzeit. Auf dem Mac bleibt nichts liegen.
 */
export async function screenshot(device, { owner, force = false }) {
  if (!device.screenshot) throw Object.assign(new Error(`${device.name} kann keine Bildschirmfotos liefern.`), { status: 400 })
  if (!force) assertFree(device, owner)
  const dir = mkdtempSync(join(tmpdir(), 'devhub-bild-'))
  const png = join(dir, 'bild.png')
  const jpeg = join(dir, 'bild.jpg')
  try {
    if (device.platform === 'android') writeFileSync(png, (await runBinary(adbPath(), ['-s', device.serial, 'exec-out', 'screencap', '-p'])) ?? '')
    else await run('/usr/bin/xcrun', ['devicectl', 'device', 'capture', 'screenshot', '--device', device.id, '--destination', png, '--timeout', '20'], { timeout: 25_000 })
    // Drei Megabyte PNG wären unterwegs zu viel
    await run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '75', '-Z', '1600', png, '--out', jpeg])
    return readFileSync(jpeg)
  } catch {
    throw Object.assign(new Error(`${device.name} hat kein Bild geliefert. Ist es entsperrt und erreichbar?`), { status: 502 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
