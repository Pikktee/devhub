import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DEVHUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'devhub-config-'))
process.env.DEVHUB_STATE_DIR = mkdtempSync(join(tmpdir(), 'devhub-state-'))
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'devhub-claude-'))
process.env.DEVHUB_MIN_MEMORY = '0'
delete process.env.HEAVY_SLOT_HELD

const { assess, createMonitor, diskLevel, groupProcesses, memoryLevel, parseCpuTime, parseProcesses, memoryOfTree, parseFootprints, programOf, rank, spentSince, staleServers } = await import('../src/system.js')
const { parseMemory } = await import('../src/util/memory.js')
const { createAlerts, deliver } = await import('../src/alerts.js')
const { snapshot } = await import('../src/queue.js')
const { repoRoot } = await import('../src/paths.js')

const GB = 1e9
const calm = { available: 60, pressure: 1 }

test('liest Speicher aus sysctl, und ohne die Werte bleibt er unbekannt', () => {
  const text = 'kern.memorystatus_level: 55\nkern.memorystatus_vm_pressure_level: 2\nvm.swapusage: total = 8192.00M  used = 6677.75M  free = 1514.25M  (encrypted)\n'
  assert.deepEqual(parseMemory(text), { available: 55, pressure: 2, swap: Math.round(6677.75 * 1024 ** 2) })
  assert.deepEqual(parseMemory(''), { available: null, pressure: 1, swap: 0 })
})

test('bewertet Platte und Speicher, kleine Platten nach Anteil', () => {
  assert.equal(diskLevel({ total: 245 * GB, free: 40 * GB }), 'ok')
  assert.equal(diskLevel({ total: 245 * GB, free: 17 * GB }), 'warn')
  assert.equal(diskLevel({ total: 245 * GB, free: 5 * GB }), 'bad')
  assert.equal(diskLevel({ total: 32 * GB, free: 7 * GB }), 'ok')
  assert.equal(memoryLevel(calm), 'ok')
  assert.equal(memoryLevel({ available: 15, pressure: 1 }), 'warn')
  assert.equal(memoryLevel({ available: 40, pressure: 4 }), 'bad')
  const state = assess({ cpu: 90, memory: calm, disks: [{ name: 'Interne Platte', total: 245 * GB, free: 17 * GB }] })
  assert.equal(state.load, 'Stark ausgelastet')
  assert.deepEqual(state.problems.map((p) => p.text), ['Interne Platte ist fast voll, noch 17 GB frei'])
})

test('ordnet Prozesse dem zu, der sie gestartet hat', () => {
  const processes = parseProcesses(`
    1     0     1   0.1   1000 /sbin/launchd
   10     1    10   1.0   1000 /Applications/Claude.app/Contents/MacOS/Claude
   11    10    11   1.0   1000 /Users/x/claude.app/Contents/MacOS/claude --args
   12    11    12  50.0   9000 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless
   20     1    20  30.0   1000 node /x/server.js
   30     1    30  90.0   1000 python3 film.py --key geheim
   31    30    31   0.0   1000 node dev.js queue hold film
   40     1    40   5.0   1000 /usr/libexec/logd
   50     1    50   5.0   1000 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome
   60     1    60   5.0   1000 /opt/bin/irgendwas`)
  const groups = groupProcesses(processes.map((p) => ({ ...p, cpu: p.time })), {
    owners: new Map([[11, { kind: 'session', name: 'Karten' }], [30, { kind: 'run', name: 'Film' }]]),
    groups: new Map([[20, { kind: 'server', name: 'Laden' }]])
  })
  const by = Object.fromEntries(groups.map((g) => [g.name, g]))
  assert.equal(by.Karten.cpu, 51)
  assert.deepEqual([...by.Karten.programs.keys()], ['claude', 'Google Chrome'])
  assert.equal(by.Laden.cpu, 30)
  assert.equal([...by.Film.programs.keys()][0], 'film.py')
  assert.equal(by['Google Chrome'].cpu, 5)
  assert.equal(by.macOS.kind, 'system')
  assert.equal(by.irgendwas.kind, 'other')
  assert.ok(![...groups].some((g) => [...g.programs.keys()].join().includes('geheim')))
})

test('rechnet Rechenzeit seit der letzten Messung aus', () => {
  assert.equal(parseCpuTime('198:48.12'), 198 * 60 + 48.12)
  assert.equal(parseCpuTime('2-01:00:00'), 2 * 86_400 + 3600)
  const now = [{ pid: 1, time: 10 }, { pid: 2, time: 3 }, { pid: 3, time: 1 }]
  // 2 ist neu, 3 hat eine wiederverwendete Nummer
  assert.deepEqual(spentSince(now, new Map([[1, 4], [3, 50]])).map((p) => p.cpu), [6, 3, 1])
})

test('trennt Prozessor und Speicher und mittelt über dieselbe Minute', async () => {
  const group = (name, cpu, memory) => ({ kind: 'session', name, key: name, cpu, memory, programs: new Map([['x', { cpu, memory }]]) })
  const samples = [
    { seconds: 15, groups: [group('Film', 75, 100), group('Studio', 0, 900)] },
    { seconds: 15, groups: [group('Film', 15, 200), group('Studio', 3, 800)] }
  ]
  const { byCpu, byMemory } = await rank(samples, { cores: 10 })
  assert.deepEqual(byCpu.map((c) => [c.name, c.percent]), [['Film', 30], ['Studio', 1]])
  assert.deepEqual(byMemory.map((c) => [c.name, c.bytes]), [['Studio', 800], ['Film', 200]])
})

test('nennt das Skript, nicht den Vorspann und keine Argumente', () => {
  assert.equal(programOf('/opt/bin/node --require /x/preflight.cjs --import file:///y /x/src/index.ts --token abc'), 'index.ts')
  assert.equal(programOf('/opt/bin/ffmpeg -i film.mp4'), 'ffmpeg')
  assert.equal(programOf('npm test'), 'npm')
})

test('findet Server, die seit Tagen laufen, aber keine fremden', () => {
  const now = Date.parse('2026-12-25T12:00:00Z')
  const project = (name, since, extra = {}) => ({
    name,
    title: name,
    profiles: [{ profile: 'default', state: 'läuft', since, processes: [{ memory: 5, ...extra }] }]
  })
  const projects = [project('alt', '2026-12-20T12:00:00Z'), project('neu', '2026-12-25T10:00:00Z'), project('fremd', '2026-12-20T12:00:00Z', { foreign: true })]
  assert.deepEqual(staleServers(projects, now).map((s) => [s.name, s.memory]), [['alt', 5]])
  // Was lange läuft, aber benutzt wird, ist nicht vergessen.
  projects[0].profiles[0].lastUse = { at: '2026-12-25T11:00:00Z', exact: true }
  assert.deepEqual(staleServers(projects, now), [])
})

test('misst diesen Rechner', async () => {
  const state = await createMonitor().read()
  assert.ok(state.cpu.percent >= 0 && state.cpu.percent <= 100)
  assert.ok(state.memory.available >= 0 && state.memory.available <= 100)
  assert.ok(state.disks[0].free > 0)
  assert.ok(state.byMemory.length && [...state.byMemory, ...state.byCpu].every((c) => typeof c.name === 'string'))
  assert.ok(state.byCpu.reduce((sum, c) => sum + c.percent, state.cpu.other) >= state.cpu.percent)
  assert.equal(state.history.length, 1)
})

test('merkt sich den Verlauf, auch wenn niemand Warnungen prüft', async () => {
  const monitor = createMonitor({ everyMs: 20 })
  monitor.start()
  let points = 0
  for (let i = 0; i < 200 && points < 3; i++) {
    await new Promise((r) => setTimeout(r, 30))
    points = (await monitor.read()).history.length
  }
  monitor.stop()
  assert.ok(points >= 3)
})

function alerts() {
  const sent = []
  const clock = { now: 1_000_000_000 }
  const options = {
    command: () => '/x',
    now: () => clock.now,
    file: join(mkdtempSync(join(tmpdir(), 'devhub-alerts-')), 'a.json'),
    send: async (_command, alert) => {
      sent.push(alert)
      return { ok: !options.broken, problem: 'kaputt' }
    }
  }
  const read = async () => ({ byMemory: [{ name: 'Film', bytes: 4 * GB }] })
  const check = createAlerts(options)
  return { sent, clock, options, check: (state) => check(state, read) }
}
const disk = (free) => ({ memory: calm, disks: [{ name: 'Interne Platte', total: 245 * GB, free: free * GB }] })

test('meldet eine volle Platte einmal je Stufe und erst mit Abstand wieder', async () => {
  const { sent, options, check } = alerts()
  for (const free of [50, 19, 18, 21, 19, 7, 9, 7]) await check(disk(free))
  assert.deepEqual(sent.map((a) => a.level), ['warn', 'bad'])
  await createAlerts(options)(disk(7)) // nach einem Neustart des Hubs
  assert.equal(sent.length, 2)
  for (const free of [40, 19]) await check(disk(free))
  assert.equal(sent.length, 3)
})

test('meldet knappen Speicher nur, wenn er knapp bleibt, und nicht stündlich', async () => {
  const { sent, clock, check } = alerts()
  const low = { memory: { available: 8, pressure: 2 }, disks: [] }
  const after = (minutes, state) => {
    clock.now += minutes * 60_000
    return check(state)
  }
  await check(low)
  await after(3, { memory: calm, disks: [] })
  await after(3, low)
  await after(4, low)
  assert.equal(sent.length, 0)
  await after(2, low)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /„Film“/)
  await after(60, low)
  assert.equal(sent.length, 1)
  await after(360, low)
  assert.equal(sent.length, 2)
})

test('versucht eine gescheiterte Meldung später noch einmal', async () => {
  const { sent, clock, options, check } = alerts()
  options.broken = true
  await check(disk(17))
  await check(disk(17))
  assert.equal(sent.length, 1)
  options.broken = false
  clock.now += 11 * 60_000
  await check(disk(17))
  await check(disk(17))
  assert.equal(sent.length, 2)
})

test('übergibt die Meldung als JSON auf stdin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'devhub-melder-'))
  const script = join(dir, 'melder')
  writeFileSync(script, `#!/bin/sh\ncat > "${dir}/da.json"\n`)
  chmodSync(script, 0o755)
  assert.equal((await deliver(script, { title: 'Hallo „du“ $(x)' })).ok, true)
  assert.equal(JSON.parse(readFileSync(join(dir, 'da.json'), 'utf8')).title, 'Hallo „du“ $(x)')
  assert.equal((await deliver(join(dir, 'fehlt'), {})).ok, false)
})

test('ein schwerer Lauf wartet auf freien Speicher, aber nicht ewig', async () => {
  const env = { ...process.env, DEVHUB_MIN_MEMORY: '101', DEVHUB_MEMORY_PATIENCE_MS: '2500' }
  const child = spawn(process.execPath, [join(repoRoot, 'bin', 'dev.js'), 'run', '--name', 'groß', '--', 'true'], { env })
  let out = ''
  child.stderr.on('data', (d) => (out += d))
  const done = new Promise((r) => child.once('exit', r))
  let waiting
  for (let i = 0; i < 200 && !waiting; i++) {
    waiting = (await snapshot()).waiting.find((t) => t.waitsFor === 'memory')
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.ok(waiting, 'meldet sich als wartend auf Speicher')
  assert.equal(await done, 0)
  assert.match(out, /wartet auf freien Arbeitsspeicher \(\d+ % verfügbar\)/)
})

test('scheitert die Prozessliste einmal, zählt danach nicht alte Rechenzeit als neue', async () => {
  const line = (time) => `  11  1  11  ${time}  1000  /opt/x/alt`
  const answers = [line('100:00.00'), null, line('100:00.00'), line('100:00.01')]
  const seen = []
  const activity = { observe: async ({ processes }) => void seen.push(processes[0].cpu), close() {} }
  const monitor = createMonitor({ everyMs: 20, activity, top: async () => '', ps: async () => (answers.length > 1 ? answers.shift() : answers[0]) })
  monitor.start()
  for (let i = 0; i < 200 && seen.length < 3; i++) await new Promise((r) => setTimeout(r, 20))
  monitor.stop()
  assert.ok(seen.length >= 3)
  assert.ok(Math.max(...seen) < 1, String(seen))
})

test('Speicher zählt mit, was macOS komprimiert hat, und samt allem Gestarteten', async () => {
  assert.deepEqual([...parseFootprints('PID    MEM\n11     916M+\n12*    5024K\n13     2G-\n')], [[11, 916 * 1024 ** 2], [12, 5024 * 1024], [13, 2 * 1024 ** 3]])
  assert.equal(parseFootprints(null).size, 0)
  const all = [[1, 0, 1], [2, 1, 10], [3, 2, 100], [4, 1, 1000]].map(([pid, ppid, rss]) => ({ pid, ppid, rss }))
  assert.equal(memoryOfTree(all, [2, 99]), 110)

  let asked = 0
  const text = ['  21  1  21  0:01.00  1000  /x/web', '  22  21  21  0:01.00  2000  /x/kind', '  30  1  30  0:01.00  50  /x/tool', '  31  30  30  0:01.00  10  devhub queue hold film'].join('\n')
  const monitor = createMonitor({ everyMs: 20, ps: async () => text, top: async () => (asked++, '21  900M\n') })
  assert.equal(monitor.memoryOfGroup(21), 0)
  await monitor.read()
  assert.equal(monitor.memoryOfGroup(21), 900 * 1024 ** 2 + 2000 * 1024) // das Kind kennt `top` noch nicht
  assert.equal(monitor.memoryOfRun({ processes: [{ pid: 31 }] }), 60 * 1024) // das Werkzeug, das den Platz hält
  monitor.start()
  await new Promise((r) => setTimeout(r, 120))
  monitor.stop()
  assert.equal(asked, 1)
})
