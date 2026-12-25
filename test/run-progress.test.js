import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const stateDir = mkdtempSync(join(tmpdir(), 'devhub-state-'))
const env = { DEVHUB_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'devhub-config-')), DEVHUB_STATE_DIR: stateDir, DEVHUB_MIN_MEMORY: '0', DEVHUB_PROGRESS_MS: '100' }
Object.assign(process.env, env)
delete process.env.HEAVY_SLOT_HELD
const { durationsFile, expectedMs, progressOf, readNumbers, remember, trackNumbers } = await import('../src/run-progress.js')
const cli = new URL('../bin/dev.js', import.meta.url).pathname

test('nur Zahlen, die Fortschritt sein können', () => {
  const read = (t) => readNumbers(t)?.done
  assert.equal(read('Bild 120/480\n'), 0.25)
  assert.equal(read('Bild 3 von 12 fertig'), 0.25)
  assert.equal(read('10 %\r20 %\r35,5 %'), 0.355)
  assert.equal(read('frame 7/20 (35%)'), 0.35)
  assert.equal(read('Bild 5/10\ndevhub: angehalten, der Arbeitsspeicher ist knapp (12 % verfügbar).'), 0.5)
  for (const no of ['12/25/2026', 'src/3/4.js', '2026-12/25', '5/2', '1/2 ', '250 %', 'v1.2/3.4', 'nichts', '']) assert.equal(read(no), undefined, no)
})

test('erst der Verlauf macht eine Zahl glaubwürdig', () => {
  const track = trackNumbers()
  const of = (n, m = 100) => ({ of: m, done: n / m })
  assert.equal(track(of(10), 1000), null)
  assert.equal(track(of(10), 9000), null)
  assert.equal(track(of(20), 11000), null)
  assert.deepEqual(track(of(30), 21000), { first: { of: 100, done: 0.1, ran: 1000 }, last: { of: 100, done: 0.3, ran: 21000 } })
  assert.equal(track(null, 22000).last.done, 0.3)
  assert.equal(track(of(5), 30000), null) // zweiter Abschnitt
  for (const n of [10, 20, 30]) assert.equal(track(of(n), 40000 + n * 1000), null)
})

test('was dasteht: aus der Ausgabe, aus Erfahrung oder gar nichts', () => {
  const now = Date.now()
  const at = (min) => new Date(now - min * 60_000).toISOString()
  const run = { startedAt: at(6) }
  assert.equal(progressOf(run, now), null)
  assert.equal(progressOf({ expectedMs: 600_000 }, now), null)
  assert.deepEqual(progressOf({ ...run, expectedMs: 600_000 }, now), { percent: 60, text: 'etwa 60 %, noch rund 4 min' })
  assert.deepEqual(progressOf({ ...run, expectedMs: 300_000 }, now), { percent: null, text: 'dauert länger als sonst (rund 5 min)' })
  assert.deepEqual(progressOf({ ...run, expectedMs: 600_000, pausedMs: 120_000, pausedAt: at(1) }, now), { percent: 30, text: 'etwa 30 %' })
  const output = { first: { done: 0, ran: 0 }, last: { done: 0.25, ran: 300_000 } }
  assert.deepEqual(progressOf({ ...run, expectedMs: 1, output }, now), { percent: 25, text: '25 %, noch rund 14 min' })
  assert.match(progressOf({ ...run, output: { ...output, last: { done: 0.05, ran: 360_000 } } }, now).text, /rund 2 h$/)
})

test('die Mitte der letzten Läufe, bei starker Streuung nichts', async () => {
  const run = { cwd: '/a', label: 'npm test in /a' }
  assert.equal(expectedMs(run), undefined)
  for (const ms of [9, 100, 110, 120, 130, 140]) await remember(run, ms)
  assert.equal(expectedMs({ cwd: '/a', label: 'npm test' }), 120)
  assert.equal(expectedMs({ cwd: '/b', label: 'npm test' }), undefined)
  await remember(run, 1000)
  assert.equal(expectedMs(run), undefined)
})

const devhub = (args) => new Promise((r) => execFile(process.execPath, [cli, ...args], { env: { ...process.env, ...env } }, (err, out) => r({ code: err?.code ?? 0, out })))

test('ein echter Lauf: liest mit, merkt sich nur Gelungenes', async () => {
  const log = join(stateDir, 'lauf.log')
  writeFileSync(log, '99/100\n')
  const out = openSync(log, 'a')
  const script = 'let i=0;const t=setInterval(()=>{console.log("Bild "+(++i)+"/40");if(i>39)clearInterval(t)},200)'
  const child = spawn(process.execPath, [cli, 'run', '--name', 'Film', '--', process.execPath, '-e', script], { env: { ...process.env, ...env }, stdio: ['ignore', out, out] })
  const ended = new Promise((r) => child.once('exit', r))
  let shown
  for (let i = 0; i < 100 && !shown; i++) {
    await new Promise((r) => setTimeout(r, 100))
    shown = JSON.parse((await devhub(['queue', '--json'])).out).running[0]?.progress
  }
  assert.ok(shown?.percent > 50 && shown.percent < 100, JSON.stringify(shown))
  assert.match(shown.text, /^\d+ %, noch unter 1 min$/)
  assert.equal(await ended, 0)
  assert.equal(readdirSync(join(stateDir, 'queue')).length, 0)
  await devhub(['run', '--name', 'Kaputt', '--', '/usr/bin/false'])
  const names = Object.keys(JSON.parse(readFileSync(durationsFile, 'utf8'))).map((k) => k.split('\n')[1])
  assert.ok(names.includes('Film') && !names.includes('Kaputt'), names.join())
})

test('wer nur einen Platz hält, wird ebenso gemessen', async () => {
  const child = spawn(process.execPath, [cli, 'queue', 'hold', 'Gradle'], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] })
  child.stdout.on('data', (d) => String(d).includes('ok') && setTimeout(() => child.stdin.end(), 30))
  assert.equal(await new Promise((r) => child.once('exit', r)), 0)
  assert.ok(existsSync(durationsFile))
  assert.ok(expectedMs({ cwd: process.cwd(), label: 'Gradle' }) > 0)
})
