// Den Schirm eines Testgeräts ausschalten, ohne dass es schläft.
//
// Per Taste oder KEYCODE_SLEEP sperrt sich das Gerät, und jemand muss den Code eingeben.
// scrcpy schaltet nur das Panel ab: Android bleibt wach und entsperrt. Es muss dafür
// mitlaufen, sonst geht der Schirm wieder an; das übernimmt display-keeper.js.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stableNode } from '../env.js'
import { home } from '../paths.js'
import { parseLocked, parsePanelPower } from './parse.js'
import { adbPath, run, scrcpyPath, shell } from './tools.js'

const KEEPER = join(dirname(fileURLToPath(import.meta.url)), 'display-keeper.js')
/**
 * Bewusst nicht je Instanz: Das Telefon gibt es nur einmal, und eine zweite devhub-Instanz
 * soll den laufenden Wächter finden, statt einen weiteren danebenzustellen.
 */
const KEEPER_DIR = process.env.DEVHUB_STATE_DIR ?? join(home, '.local', 'state', 'devhub')
const fileFor = (id, ext) => join(KEEPER_DIR, `display-${id.replace(/[^\w.-]/g, '_')}.${ext}`)

/** Die Nummer allein beweist nichts, sie wird neu vergeben. Der Befehl dahinter muss passen. */
async function keeperPid(id) {
  const file = fileFor(id, 'pid')
  if (!existsSync(file)) return null
  const pid = Number(readFileSync(file, 'utf8'))
  if (!Number.isInteger(pid) || pid < 2) return null
  const command = (await run('/bin/ps', ['-o', 'command=', '-p', String(pid)])) ?? ''
  return command.includes('display-keeper.js') && command.includes(id) ? pid : null
}

export const panelPower = async (serial) => parsePanelPower((await shell(serial, 'dumpsys SurfaceFlinger')) ?? '')

async function waitForPanel(serial, wanted, timeoutMs = 10000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if ((await panelPower(serial)) === wanted) return true
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return false
}

async function stopKeeper(id) {
  const pid = await keeperPid(id)
  if (pid) process.kill(pid, 'SIGTERM')
  rmSync(fileFor(id, 'pid'), { force: true })
}

export async function displayOff(device) {
  if (!device.test)
    throw new Error(
      `${device.name} ist kein Testgerät. Ein entsperrtes Telefon mit schwarzem Schirm sieht aus wie ein gesperrtes. "devhub device add ${device.id}" trägt es ein.`
    )
  if (!scrcpyPath()) throw new Error('scrcpy fehlt. Paket: https://github.com/Genymobile/scrcpy/releases')
  if (parseLocked((await shell(device.serial, 'dumpsys window')) ?? '') !== false)
    throw new Error(`${device.name} ist gesperrt. Erst entsperren, dann ausschalten.`)
  // Ohne Strom oder mit verstelltem Wert schliefe es bald ein, und Schlaf heißt Sperre.
  if (!/mStayOn=true/.test((await shell(device.serial, 'dumpsys power')) ?? ''))
    throw new Error('Das Gerät würde einschlafen und sich sperren: Kabel und „Aktiv lassen" in den Entwickleroptionen prüfen.')
  // Eine offene App rechnet sonst im Dunkeln weiter.
  await shell(device.serial, 'input keyevent KEYCODE_HOME')

  if (!(await keeperPid(device.id))) {
    mkdirSync(KEEPER_DIR, { recursive: true })
    const log = openSync(fileFor(device.id, 'log'), 'w')
    const keeper = spawn(stableNode(), [KEEPER, device.serial, device.id], {
      detached: true,
      stdio: ['ignore', log, log],
      env: { ...process.env, ADB: adbPath(), SCRCPY: scrcpyPath() }
    })
    writeFileSync(fileFor(device.id, 'pid'), String(keeper.pid))
    keeper.unref()
  }
  if (await waitForPanel(device.serial, 'off')) return
  await stopKeeper(device.id)
  throw new Error(`Der Schirm ging nicht aus. Protokoll: ${fileFor(device.id, 'log')}`)
}

/** scrcpy stellt den Schirm beim Beenden selbst wieder her; ein Weckbefehl allein tut es nicht. */
export async function displayOn(device) {
  await shell(device.serial, 'input keyevent KEYCODE_WAKEUP')
  await stopKeeper(device.id)
  if (!(await waitForPanel(device.serial, 'on'))) throw new Error('Der Schirm ging nicht an.')
}
