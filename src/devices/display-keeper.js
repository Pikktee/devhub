// Hält scrcpy am Laufen, solange der Schirm aus bleiben soll. Gestartet von display.js,
// abgekoppelt vom Hub, beendet per SIGTERM.
//
// Ein Wackler am USB beendet scrcpy, und der Schirm geht wieder an. Nach einem kurzen
// Abriss startet es deshalb neu, nach einem langen nicht.
import { spawn } from 'node:child_process'
import { keeperStep } from './parse.js'
import { shell } from './tools.js'

const [serial] = process.argv.slice(2)
let child = null
let stopping = false

process.on('SIGTERM', () => {
  stopping = true
  // TERM und nicht INT: Im Hintergrund gestartet, überhört scrcpy SIGINT.
  if (child) child.kill('SIGTERM')
  else process.exit(0)
})

/** Ohne Bild, Ton und Fenster: Es soll nur den Schirm schalten, nicht das Telefon belasten. */
function runScrcpy() {
  return new Promise((resolve) => {
    const args = ['-s', serial, '--turn-screen-off', '--no-power-on', '--no-video', '--no-audio', '--no-window', '--no-clipboard-autosync']
    child = spawn(process.env.SCRCPY, args, { stdio: ['ignore', 'inherit', 'inherit'] })
    const done = () => {
      child = null
      resolve()
    }
    child.once('exit', done)
    child.once('error', (err) => {
      console.error(err.message)
      done()
    })
  })
}

let shortRuns = 0
while (!stopping) {
  const startedAt = Date.now()
  await runScrcpy()
  if (stopping) break
  const endedAt = Date.now()
  shortRuns = endedAt - startedAt < 10000 ? shortRuns + 1 : 0
  let step = 'wait'
  while (step === 'wait' && !stopping) {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const connected = (await shell(serial, 'echo ok', { timeout: 4000 })) !== null
    step = keeperStep({ connected, goneMs: Date.now() - endedAt, shortRuns })
  }
  console.log(`${new Date().toISOString()} scrcpy beendet, weiter mit: ${step}`)
  if (step === 'quit') break
}
