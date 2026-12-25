import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const stateDir = mkdtempSync(join(tmpdir(), 'devhub-state-'))
Object.assign(process.env, {
  DEVHUB_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'devhub-config-')),
  DEVHUB_STATE_DIR: stateDir,
  DEVHUB_MIN_PAUSE_MS: '0',
  DEVHUB_GUARD_MS: '50'
})
delete process.env.HEAVY_SLOT_HELD
delete process.env.DEVHUB_MIN_MEMORY

const { decide, guard, thaw } = await import('../src/queue-guard.js')
const { nextUp, queueDir, snapshot } = await import('../src/queue.js')
const { identify } = await import('../src/queue.js')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (check, what) => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await sleep(25)
  }
  assert.fail(what)
}

const at = (min) => new Date(Date.now() - min * 60_000).toISOString()
const film = { id: 'film', pausable: true, startedAt: at(50) }
const bau = { id: 'bau', pausable: true, startedAt: at(2) }
const tests = { id: 'tests', pausable: false, startedAt: at(1) }
const good = { available: 60, pressure: 1 }
const tight = { available: 9, pressure: 2 }

test('angehalten wird der älteste, der sich anhalten lässt, und nur neben anderen', () => {
  assert.equal(decide({ id: 'film', running: [film, bau], memory: tight }), 'pause')
  assert.equal(decide({ id: 'bau', running: [film, bau], memory: tight }), null)
  assert.equal(decide({ id: 'film', running: [film, bau], memory: good }), null)
  assert.equal(decide({ id: 'film', running: [film, bau], memory: { available: 40, pressure: 4 } }), 'pause')
  assert.equal(decide({ id: 'film', running: [film], memory: null }), null)
  assert.equal(decide({ id: 'bau', running: [{ ...film, pausable: false }, bau], memory: tight }), 'pause')
  // Reicht einer nicht, folgt der nächste, aber einer läuft immer.
  const stopped = { ...film, pausedAt: at(1) }
  assert.equal(decide({ id: 'bau', running: [stopped, bau, tests], memory: tight }), 'pause')
  assert.equal(decide({ id: 'bau', running: [stopped, bau], memory: tight }), null)
})

test('weiter geht es allein oder mit deutlich mehr Speicher, und solange startet niemand', () => {
  const pausedAt = Date.now() - 5000
  const stopped = { ...film, pausedAt: at(1) }
  assert.equal(decide({ id: 'film', running: [stopped], memory: null, pausedAt }), 'resume')
  assert.equal(decide({ id: 'film', running: [stopped, bau], memory: { available: 20, pressure: 1 }, pausedAt }), null)
  assert.equal(decide({ id: 'film', running: [stopped, bau], memory: good, pausedAt }), 'resume')
  const waiting = [{ id: 'neu', queuedAt: at(1) }]
  assert.equal(nextUp({ running: [film], waiting })?.id, 'neu')
  assert.equal(nextUp({ running: [stopped], waiting }), null)
})

const statOf = (pid) => execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })[0]
const ticket = async (id, pids, more = {}) => {
  const processes = await Promise.all(pids.map(identify))
  writeFileSync(join(queueDir, `${id}.json`), JSON.stringify({ id, order: 1, label: id, cwd: '/', queuedAt: at(9), startedAt: at(9), processes, ...more }))
}

test('hält den Befehl samt Kindern wirklich an und weckt ihn wieder', async (t) => {
  execFileSync('mkdir', ['-p', queueDir])
  const child = spawn('/bin/sh', ['-c', 'sleep 60 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'ignore'] })
  const inner = Number(await new Promise((r) => child.stdout.once('data', (d) => r(String(d)))))
  t.after(async () => {
    await thaw(child.pid)
    process.kill(inner)
    child.kill()
  })
  await ticket('film', [process.pid, child.pid], { pausable: true })
  await ticket('andere', [process.pid])
  let memory = tight
  const said = []
  const end = guard({ id: 'film', pid: child.pid, say: (s) => said.push(s), measure: async () => memory })
  await until(() => statOf(inner) === 'T' && statOf(child.pid) === 'T', 'angehalten')
  await until(() => said.length === 1, 'gemeldet')
  assert.ok((await snapshot()).running.find((r) => r.id === 'film').pausedAt)
  memory = good
  await until(() => statOf(inner) === 'S', 'weiter')
  await until(async () => !(await snapshot()).running.find((r) => r.id === 'film').pausedAt, 'Vermerk weg')
  memory = tight
  await until(() => statOf(inner) === 'T', 'wieder angehalten')
  await end()
  assert.equal(statOf(inner), 'S', 'das Ende lässt nichts stehen')
})

test('ist devhub selbst weg, weckt der nächste Blick in die Schlange den Befehl', async (t) => {
  const child = spawn('/bin/sleep', ['60'])
  t.after(() => child.kill('SIGKILL'))
  child.kill('SIGSTOP')
  const gone = Number(execFileSync('/bin/sh', ['-c', 'echo $$'], { encoding: 'utf8' }))
  const processes = [{ pid: gone, start: 'x' }, await identify(child.pid)]
  await ticket('waise', [], { processes, pausedAt: at(1) })
  await until(() => statOf(child.pid) === 'T', 'steht')
  await snapshot()
  await until(() => statOf(child.pid) === 'S', 'geweckt')
  assert.equal(JSON.parse(readFileSync(join(queueDir, 'waise.json'), 'utf8')).pausedAt, undefined)
})
