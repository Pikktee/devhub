import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DEVHUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'devhub-config-'))
process.env.DEVHUB_STATE_DIR = mkdtempSync(join(tmpdir(), 'devhub-state-'))
process.env.DEVHUB_MIN_MEMORY = '0'
process.env.DEVHUB_LONG_RUN_MS = '600'
delete process.env.HEAVY_SLOT_HELD

const { acquire, nextUp, snapshot } = await import('../src/queue.js')
const { repoRoot } = await import('../src/paths.js')
const pollMs = 20
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const labels = async () => (await snapshot()).running.map((t) => t.label)

test('neben einem langen Lauf startet der nächste, neben einem kurzen nicht', async () => {
  const film = await acquire({ label: 'Film', pollMs })
  const started = Date.now()
  const tests = await acquire({ label: 'Tests', pollMs })
  assert.ok(Date.now() - started >= 500, 'zu früh')
  // Auch der zweite steht erst allein im Weg und macht dann Platz.
  let third = null
  const pending = acquire({ label: 'Bau', pollMs }).then((slot) => (third = slot))
  await sleep(200)
  assert.equal(third, null)
  await pending
  assert.deepEqual(await labels(), ['Film', 'Tests', 'Bau'])
  // Mehr als drei nie, egal wie lange sie laufen.
  let fourth = null
  const last = acquire({ label: 'vierter', pollMs }).then((slot) => (fourth = slot))
  await sleep(900)
  assert.equal(fourth, null)
  film.release()
  await last
  for (const slot of [tests, third, fourth]) slot.release()
})

test('eine Messung bekommt den Rechner für sich', async () => {
  const film = await acquire({ label: 'Film', pollMs })
  let measuring = null
  const pending = acquire({ label: 'Messung', alone: true, pollMs }).then((slot) => (measuring = slot))
  await sleep(100)
  // Sie wartet auf das Ende des Films, hält die Tests dahinter aber nicht auf.
  const tests = await acquire({ label: 'Tests', pollMs })
  assert.equal(measuring, null)
  film.release()
  await sleep(100)
  assert.equal(measuring, null)
  tests.release()
  await pending
  assert.deepEqual(await labels(), ['Messung (allein)'])
  let beside = null
  const other = acquire({ label: 'Bau', pollMs }).then((slot) => (beside = slot))
  await sleep(900)
  assert.equal(beside, null, 'neben einer Messung läuft nichts, auch wenn sie lange dauert')
  measuring.release()
  ;(await other).release()
})

test('eine Messung verhungert nicht', () => {
  const now = Date.now()
  const ago = (ms) => new Date(now - ms).toISOString()
  const running = [{ startedAt: ago(3_600_000) }]
  const plain = { id: 'b', queuedAt: ago(1000) }
  const measure = (ms) => ({ id: 'a', alone: true, queuedAt: ago(ms) })
  assert.equal(nextUp({ running, waiting: [measure(60_000), plain] }, now), plain)
  assert.equal(nextUp({ running, waiting: [measure(61 * 60_000), plain] }, now), null)
  assert.equal(nextUp({ running: [], waiting: [measure(0), plain] }, now)?.id, 'a')
})

test('über den Befehl: ohne genug Speicher bleibt der lange Lauf allein, auch nach langem Warten', async () => {
  const env = {
    ...process.env,
    DEVHUB_STATE_DIR: mkdtempSync(join(tmpdir(), 'devhub-state-')),
    DEVHUB_LONG_RUN_MS: '0',
    DEVHUB_MIN_MEMORY: '200',
    DEVHUB_MEMORY_PATIENCE_MS: '0'
  }
  const run = (...args) => {
    const child = spawn(process.execPath, [join(repoRoot, 'bin', 'dev.js'), 'run', ...args], { env })
    child.out = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (child.out += d))
    child.done = new Promise((r) => child.once('exit', r))
    return child
  }
  const film = run('--name', 'Film', '--', process.execPath, '-e', 'console.log("an");setTimeout(()=>{},3000)')
  while (!film.out.includes('an')) await sleep(20)
  const next = run('--allein', '--name', 'Messung', '--', process.execPath, '-e', 'console.log("dran")')
  const tests = run('--name', 'Tests', '--', process.execPath, '-e', 'console.log("dran")')
  await sleep(1800)
  assert.match(tests.out, /wartet auf freien Arbeitsspeicher/)
  assert.match(next.out, /gerade läuft: Film/)
  assert.doesNotMatch(tests.out + next.out, /dran/)
  assert.deepEqual(await Promise.all([film.done, next.done, tests.done]), [0, 0, 0])
  assert.match(next.out, /dran/)
})
