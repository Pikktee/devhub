import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, statSync, writeFileSync, writeSync, utimesSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DEVHUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'devhub-config-'))
process.env.DEVHUB_STATE_DIR = mkdtempSync(join(tmpdir(), 'devhub-state-'))
process.env.DEVHUB_MIN_MEMORY = '0'

const roots = mkdtempSync(join(tmpdir(), 'devhub-wurzel-'))
const registryStore = await import('../src/registry.js')
const stateStore = await import('../src/state.js')
const { listProjects } = await import('../src/discovery.js')
const { createHub } = await import('../src/server/index.js')
const { detachedServer, ownsGroup, startTimeOf } = await import('../src/probe.js')
const { openLocalPath } = await import('../src/open.js')
const { startProcess, stopGroup } = await import('../src/runners/process.js')
const { readTail, tailLog, trimLogs } = await import('../src/logs.js')
const { deliver } = await import('../src/alerts.js')
const { down, reclaimDetached, up } = await import('../src/supervisor.js')
const { isAlive } = await import('../src/probe.js')

const project = (name, files) => {
  mkdirSync(join(roots, name), { recursive: true })
  for (const [file, text] of Object.entries(files)) writeFileSync(join(roots, name, file), text)
  return join(roots, name)
}

test('eine kaputte package.json nimmt den anderen Projekten nichts, und der letzte Stand gilt weiter', () => {
  project('gut', { 'package.json': '{"scripts":{"dev":"vite"}}' })
  const broken = project('kaputt', { 'package.json': '{"scripts":{"dev":"vite"}}' })
  project('immer-kaputt', { 'package.json': '{"a":1,}', 'devhub.json': '{' })
  const registry = registryStore.load()
  registry.settings.roots = [roots]
  const profilesOf = (name) => Object.keys(listProjects(registry).find((p) => p.name === name).profiles)
  assert.deepEqual(profilesOf('kaputt'), ['default'])
  writeFileSync(join(broken, 'package.json'), '<<<<<<< HEAD')
  assert.deepEqual(profilesOf('kaputt'), ['default'])
  assert.deepEqual(profilesOf('gut'), ['default'])
})

test('eine ungültige Adresse bekommt eine Antwort und beendet den Hub nicht', async (t) => {
  const hub = createHub()
  await new Promise((r) => hub.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => hub.close(r)))
  const raw = (path) =>
    new Promise((resolve) => {
      const socket = net.connect(hub.address().port, '127.0.0.1', () => socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`))
      let text = ''
      socket.on('data', (d) => (text += d))
      socket.on('close', () => resolve(text.split('\r\n')[0]))
    })
  assert.match(await raw('/%'), / 400 /)
  assert.match(await raw('//'), / 400 /)
  assert.match(await raw('/api/health'), / 200 /)
})

test('ein fehlendes Programm ist eine Meldung, kein Absturz', async () => {
  const spec = { name: 'web', cmd: ['gibt-es-nicht-xyz'], env: {} }
  assert.throws(() => startProcess({ spec, cwd: roots, port: 1, vars: {}, logFile: join(roots, 'x.log') }), /gibt-es-nicht-xyz nicht gefunden/)
  await assert.rejects(openLocalPath(roots, { editor: 'gibt-es-nicht-xyz' }), /ließ sich nicht starten/)
  await new Promise((r) => setTimeout(r, 50)) // das error-Ereignis kommt später
})

test('Logs werden vom Ende gelesen und so gekürzt, dass offene Dateien weiterschreiben', () => {
  const dir = mkdtempSync(join(tmpdir(), 'devhub-logs-'))
  const file = join(dir, 'a.log')
  const fd = openSync(file, 'a')
  for (let i = 0; i < 3000; i++) writeSync(fd, `Zeile ${i} äöü\n`)
  assert.match(readTail(file, 100).toString(), /^Zeile \d+ äöü\n/)
  assert.deepEqual(trimLogs({ dir, max: 100_000 }), [])
  utimesSync(file, 1000, 1000)
  assert.equal(trimLogs({ dir, max: 10_000, keep: 2000 }).length, 1)
  assert.equal(statSync(file).mtimeMs, 1_000_000) // Kürzen ist keine Nutzung
  assert.ok(statSync(file).size <= 2000)
  writeSync(fd, 'danach\n')
  closeSync(fd)
  assert.deepEqual(tailLog(file, 2), ['Zeile 2999 äöü', 'danach'])
  assert.doesNotMatch(readFileSync(file, 'utf8'), /\0/)
  assert.deepEqual(tailLog(join(dir, 'fehlt.log')), [])
})

test('die Startzeit hängt nicht an der Zeitzone, alte Einträge in Ortszeit gelten weiter', async (t) => {
  const child = spawn('/bin/sleep', ['30'], { detached: true })
  const before = process.env.TZ
  t.after(() => {
    child.kill()
    if (before === undefined) delete process.env.TZ
    else process.env.TZ = before
  })
  const started = await startTimeOf(child.pid)
  const local = await startTimeOf(child.pid, { TZ: null })
  process.env.TZ = 'Asia/Tokyo'
  assert.equal(await startTimeOf(child.pid), started)
  assert.equal(await ownsGroup({ pgid: child.pid, started }), true)
  if (before === undefined) delete process.env.TZ
  else process.env.TZ = before
  assert.equal(await ownsGroup({ pgid: child.pid, started: local }), true)
})

test('ein Programm, das etwas im Hintergrund zurücklässt, hält die Warnung nicht auf', async () => {
  const script = join(roots, 'melder')
  writeFileSync(script, '#!/bin/sh\ncat >/dev/null\n/bin/sleep 5 &\nexit 0\n')
  chmodSync(script, 0o755)
  const start = Date.now()
  assert.equal((await deliver(script, {})).ok, true)
  assert.ok(Date.now() - start < 4000)
})

test('starten beendet den eigenen Vorgänger, der noch lebt, aber nicht mehr antwortet', async (t) => {
  const path = project('haenger', {
    'server.mjs': `import http from 'node:http'
const s = http.createServer((q, r) => r.end('ok')).listen(Number(process.argv[2]), '127.0.0.1')
process.on('SIGUSR2', () => s.close())
setInterval(() => {}, 1000)`
  })
  writeFileSync(join(path, 'devhub.json'), JSON.stringify({ profiles: { default: [{ name: 'web', role: 'frontend', cmd: [process.execPath, 'server.mjs', '{port}'] }] } }))
  const registry = registryStore.load()
  registry.settings.roots = [roots]
  registry.projects.haenger = { path, slot: 93 }
  registryStore.save(registry)
  t.after(async () => {
    await down('haenger')
  })
  await up('haenger')
  const first = stateStore.get('haenger', 'default').processes[0].pid
  process.kill(first, 'SIGUSR2')
  await new Promise((r) => setTimeout(r, 300))
  await up('haenger')
  const second = stateStore.get('haenger', 'default').processes[0].pid
  assert.notEqual(second, first)
  assert.equal(isAlive(first), false)
  await stopGroup(second)
})

test('ein Server, der sich selbst ablöst, bleibt der eigene und lässt sich stoppen', async (t) => {
  const path = project('abloeser', {
    'server.mjs': `import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const port = Number(process.argv[2])
if (process.argv[3]) http.createServer((q, r) => r.end('ok')).listen(port, '127.0.0.1')
else {
  writeFileSync('umgebung', String(process.env.CLAUDECODE))
  spawn(process.execPath, ['server.mjs', String(port), 'kind'], { detached: true, stdio: 'ignore' }).unref()
  const look = () => net.connect(port, '127.0.0.1').on('connect', () => process.exit(0)).on('error', () => setTimeout(look, 50))
  look()
}`
  })
  writeFileSync(join(path, 'devhub.json'), JSON.stringify({ profiles: { default: [{ name: 'web', role: 'frontend', cmd: [process.execPath, 'server.mjs', '{port}'] }] } }))
  const registry = registryStore.load()
  registry.settings.roots = [roots]
  registry.projects.abloeser = { path, slot: 92 }
  registryStore.save(registry)
  const before = process.env.CLAUDECODE
  process.env.CLAUDECODE = '1'
  t.after(async () => {
    if (before === undefined) delete process.env.CLAUDECODE
    else process.env.CLAUDECODE = before
    await down('abloeser')
  })
  const entry = () => stateStore.get('abloeser', 'default').processes[0]

  const first = await up('abloeser')
  assert.equal(first.ok, true)
  assert.equal(readFileSync(join(path, 'umgebung'), 'utf8'), 'undefined')
  const { pid, port, started } = entry()
  assert.equal(isAlive(pid), true)

  // So sehen Vermerke aus, die vor dieser Erkennung entstanden sind.
  const old = { ...entry(), pid: 999_999, pgid: 999_999 }
  const forget = (more) => stateStore.put('abloeser', 'default', { ...stateStore.get('abloeser', 'default'), processes: [{ ...old, ...more }] })
  forget()
  assert.deepEqual((await up('abloeser')).kept, ['web'])
  assert.equal(entry().pid, pid)
  forget()
  await reclaimDetached()
  assert.equal(entry().pid, pid)

  forget({ started: await startTimeOf(pid, { TZ: null }) }) // ältere Einträge in Ortszeit
  await reclaimDetached()
  assert.equal(entry().pid, pid)

  // Anderer Ordner oder andere Startzeit: nicht unserer.
  assert.equal(await detachedServer({ ...old, cwd: tmpdir() + '/..' + '/..' + '/usr' }), null)
  assert.equal(await detachedServer({ ...old, started: 'Mon Jan  1 00:00:00 2024' }), null)
  forget({ started: 'Mon Jan  1 00:00:00 2024' })
  assert.equal((await down('abloeser')).ok, false)
  assert.equal(isAlive(pid), true)

  stateStore.put('abloeser', 'default', { project: 'abloeser', profile: 'default', processes: [{ ...old, port, started }] })
  const stopped = await down('abloeser')
  assert.deepEqual([stopped.ok, stopped.stopped], [true, ['web']])
  assert.equal(isAlive(pid), false)
})
