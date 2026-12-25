import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DEVHUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'devhub-config-'))
process.env.DEVHUB_STATE_DIR = mkdtempSync(join(tmpdir(), 'devhub-state-'))
// Ob dieser Rechner gerade Speicher übrig hat, soll kein Testergebnis ändern.
process.env.DEVHUB_MIN_MEMORY = '0'
// Laufen die Tests selbst unter `devhub run`, stellte sich hier sonst nichts an.
delete process.env.HEAVY_SLOT_HELD

const { acquire, freeSlot, moveBefore, moveToFront, queueDir, snapshot } = await import('../src/queue.js')
const { repoRoot } = await import('../src/paths.js')
const { createHub } = await import('../src/server/index.js')

const bin = join(repoRoot, 'bin', 'dev.js')
const dir = mkdtempSync(join(tmpdir(), 'devhub-lauf-'))
const pollMs = 20

async function until(check, what) {
  for (let i = 0; i < 400; i++) {
    const value = await check()
    if (value) return value
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.fail(`nicht eingetreten: ${what}`)
}

function devhub(...args) {
  const child = spawn(process.execPath, [bin, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
  child.out = ''
  child.stdout.on('data', (d) => (child.out += d))
  child.stderr.on('data', (d) => (child.out += d))
  child.done = new Promise((r) => child.once('exit', (code) => r(code)))
  return child
}

test('ein hängender Lauf lässt sich übergehen, ein Wartender nicht', async () => {
  const stuck = await acquire({ label: 'hängt', pollMs })
  const next = acquire({ label: 'nächster', pollMs })
  const waiting = await until(async () => (await snapshot()).waiting[0], 'nächster wartet')
  await assert.rejects(freeSlot(waiting.id), /läuft nicht/)
  assert.equal((await freeSlot(stuck.id)).label, 'hängt')
  const slot = await next
  assert.deepEqual((await snapshot()).running.map((t) => t.label), ['nächster'])
  slot.release()
})

test('eine lange belegte Sperre ist kein Grund, ohne Platz zu starten', async () => {
  const lock = join(process.env.DEVHUB_STATE_DIR, 'queue.lock')
  writeFileSync(lock, `${process.pid}-fremd`)
  let started = false
  const pending = acquire({ label: 'geduldig', pollMs }).then((slot) => ((started = true), slot))
  // Länger als die 10 s, nach denen withLock aufgibt.
  await new Promise((r) => setTimeout(r, 10_500))
  assert.equal(started, false)
  rmSync(lock)
  ;(await pending).release()
})

test('der Reihe nach, und Vorgezogene zuerst', async () => {
  const order = []
  const first = await acquire({ label: 'erster', pollMs })
  const jobs = []
  for (const label of ['zweiter', 'dritter']) {
    jobs.push(acquire({ label, pollMs }).then((slot) => (order.push(label), slot.release())))
    await until(async () => (await snapshot()).waiting.some((t) => t.label === label), `${label} wartet`)
  }
  const { running, waiting } = await snapshot()
  assert.deepEqual(running.map((t) => t.label), ['erster'])
  assert.deepEqual(waiting.map((t) => t.label), ['zweiter', 'dritter'])
  await moveToFront(waiting[1].id)
  first.release()
  await Promise.all(jobs)
  assert.deepEqual(order, ['dritter', 'zweiter'])
  await assert.rejects(moveToFront(waiting[1].id), /wartet nicht/)
})

test('Wartende lassen sich beliebig umordnen, auch der erste nach unten', async () => {
  const blocker = await acquire({ label: 'läuft', pollMs })
  const abort = new AbortController()
  const pending = []
  const ids = {}
  for (const label of ['a', 'b', 'c', 'd']) {
    pending.push(acquire({ label, pollMs, signal: abort.signal }).catch(() => {}))
    await until(async () => (ids[label] = (await snapshot()).waiting.find((t) => t.label === label)?.id), `${label} wartet`)
  }
  const order = async () => (await snapshot()).waiting.map((t) => t.label).join('')
  await moveBefore(ids.a, ids.c)
  assert.equal(await order(), 'bacd')
  await moveBefore(ids.b, null)
  assert.equal(await order(), 'acdb')
  await moveBefore(ids.d, ids.a)
  assert.equal(await order(), 'dacb')
  await moveToFront(ids.b)
  assert.equal(await order(), 'bdac')
  await assert.rejects(moveBefore(ids.b, 'weg'), { status: 409 })
  await assert.rejects(moveBefore(blocker.id, ids.a), { status: 404 })
  // Wer sich danach anstellt, kommt trotzdem ans Ende.
  pending.push(acquire({ label: 'e', pollMs, signal: abort.signal }).catch(() => {}))
  await until(async () => (await snapshot()).waiting.length === 5, 'e wartet')
  assert.equal(await order(), 'bdace')
  abort.abort()
  await Promise.all(pending)
  blocker.release()
})

test('ein toter Lauf hält keinen Platz, auch wenn seine PID neu vergeben ist', async () => {
  writeFileSync(
    join(queueDir, 'geist1.json'),
    JSON.stringify({ id: 'geist1', order: 1, label: 'Geist', cwd: '/', startedAt: 'x', processes: [{ pid: process.pid, start: 'Mon Jan  1 00:00:00 2001' }] })
  )
  assert.deepEqual((await snapshot()).running, [])
  const slot = await acquire({ label: 'danach', pollMs })
  assert.equal(existsSync(join(queueDir, 'geist1.json')), false)
  slot.release()
})

test('gleichzeitige Läufe überschneiden sich nicht', async () => {
  const log = join(dir, 'log')
  const script = 'const f=require("fs"),l=process.argv[1];f.appendFileSync(l,"+");setTimeout(()=>f.appendFileSync(l,"-"),150)'
  const runs = [1, 2, 3].map((n) => devhub('run', '--name', `lauf${n}`, '--', process.execPath, '-e', script, log))
  assert.deepEqual(await Promise.all(runs.map((r) => r.done)), [0, 0, 0], runs.map((r) => r.out).join('\n'))
  assert.equal(readFileSync(log, 'utf8'), '+-+-+-')
})

test('run reicht Schalter und Exit-Code durch und wartet nicht auf sich selbst', async () => {
  const inner = [process.execPath, bin, 'run', '--', process.execPath, '-e', 'process.exit(process.argv[1]==="--alle"?7:1)', '--', '--alle']
  assert.equal(await devhub('run', '--', ...inner).done, 7)
  assert.equal(await devhub('run', '--', 'gibt-es-nicht-xyz').done, 127)
})

test('ein angehaltener Wartender hält niemanden auf', async (t) => {
  const blocker = await acquire({ label: 'läuft', pollMs })
  const paused = devhub('run', '--name', 'angehalten', '--', 'true')
  t.after(() => paused.kill('SIGKILL'))
  await until(async () => (await snapshot()).waiting[0], 'erster wartet')
  // Hält er gerade die Sperre, gilt die erst nach 30 s als verwaist. Darum geht es hier nicht.
  const lock = join(process.env.DEVHUB_STATE_DIR, 'queue.lock')
  const holdsLock = () => existsSync(lock) && readFileSync(lock, 'utf8').startsWith(`${paused.pid}-`)
  await until(async () => {
    paused.kill('SIGSTOP')
    await new Promise((r) => setTimeout(r, 50))
    if (!holdsLock()) return true
    paused.kill('SIGCONT')
  }, 'angehalten ohne Sperre')
  const behind = acquire({ label: 'dahinter', pollMs })
  await until(async () => (await snapshot()).waiting.length === 2, 'zweiter wartet')
  blocker.release()
  const slot = await behind
  paused.kill('SIGCONT')
  assert.equal((await snapshot()).waiting[0].label, 'angehalten', 'er behält seinen Platz in der Schlange')
  slot.release()
  assert.equal(await paused.done, 0)
})

test('ein beendeter Lauf nimmt alles mit, was er gestartet hat, bevor der Platz frei wird', async () => {
  const run = devhub('run', '--', 'sh', '-c', 'sleep 60 & echo kind=$!; wait; echo weiter')
  const pid = Number((await until(() => run.out.match(/kind=(\d+)/), 'Enkel läuft'))[1])
  run.kill('SIGTERM')
  assert.equal(await run.done, 143)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.deepEqual((await snapshot()).running, [])
})

test('Exit-Codes wie in der Shell, auch bei Abstürzen', async () => {
  assert.equal(await devhub('run', '--', 'sh', '-c', 'kill -SEGV $$').done, 139)
  assert.equal(await devhub('run', '--', dir).done, 126)
  assert.equal(await devhub('run', '--', 'gibt-es-nicht-xyz').done, 127)
})

test('ein Dev-Server erbt den Platz des schweren Laufs nicht', async () => {
  const { childEnv } = await import('../src/env.js')
  process.env.HEAVY_SLOT_HELD = '1'
  assert.ok(!('HEAVY_SLOT_HELD' in childEnv()))
  delete process.env.HEAVY_SLOT_HELD
})

test('hart beendetes devhub gibt den Platz erst frei, wenn der Befehl endet', async () => {
  const run = devhub('run', '--name', 'zaeh', '--', process.execPath, '-e', 'setTimeout(()=>{},60000)')
  const ticket = await until(async () => (await snapshot()).running.find((t) => t.processes.length === 2), 'Befehl läuft')
  run.kill('SIGKILL')
  await run.done
  assert.equal((await snapshot()).running.length, 1)
  process.kill(ticket.processes[1].pid, 'SIGKILL')
  await until(async () => !(await snapshot()).running.length, 'Platz frei')
})

test('hold endet, wenn die Anmeldung scheitert, statt den Aufrufer hängen zu lassen', async () => {
  const child = spawn(process.execPath, [bin, 'queue', 'hold', 'x'], { env: { ...process.env, DEVHUB_STATE_DIR: '/dev/null/x' }, stdio: ['pipe', 'ignore', 'ignore'] })
  const code = await Promise.race([new Promise((r) => child.on('exit', r)), new Promise((r) => setTimeout(r, 8000, 'hängt'))])
  child.kill('SIGKILL')
  assert.equal(code, 1)
})

test('hold meldet wait und ok und endet mit der Pipe, auch beim Warten', async () => {
  const a = devhub('queue', 'hold', 'eins')
  await until(() => a.out.includes('ok\n'), 'eins hat den Platz')
  const b = devhub('queue', 'hold', 'zwei')
  const c = devhub('queue', 'hold', 'drei')
  await until(() => /wait Platz \d/.test(b.out) && /wait Platz \d/.test(c.out), 'beide warten')
  c.stdin.end()
  await c.done
  assert.doesNotMatch(c.out, /^ok$/m)
  a.stdin.end()
  await until(() => /^ok$/m.test(b.out), 'zwei rückt nach')
  b.kill('SIGTERM')
  await b.done
  const now = await snapshot()
  assert.deepEqual([now.running, now.waiting], [[], []])
})

test('der Hub zeigt die Schlange und zieht vor', async () => {
  const slot = await acquire({ label: 'läuft', pollMs })
  const hub = createHub()
  await new Promise((r) => hub.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${hub.address().port}/api/queue`
  try {
    assert.equal((await (await fetch(base)).json()).running[0].label, 'läuft')
    // Viele Sitzungen fragen zugleich: eine Messung, eine Antwort. Nach dem Schalten eine neue.
    const labels = async () =>
      (await (await fetch(base.replace('queue', 'overview'))).json()).queue.running.map((t) => t.label)
    assert.deepEqual(await labels(), ['läuft'])
    slot.release()
    assert.deepEqual(await labels(), ['läuft'])
    const res = await fetch(`${base}/abc/first`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(res.status, 404)
    assert.deepEqual(await labels(), [])
  } finally {
    hub.close()
    slot.release()
  }
})
