import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'devhub-nutzung-'))
process.env.DEVHUB_STATE_DIR = join(dir, 'state')
process.env.DEVHUB_CONFIG_DIR = join(dir, 'config')
const { connectionsTo, createActivity, savedLastUse } = await import('../src/activity.js')
const stateStore = await import('../src/state.js')

const MIN = 60_000
const start = Date.parse('2026-12-20T10:00:00.000Z')
const startedAt = new Date(start).toISOString()
const iso = (ms) => new Date(ms).toISOString()
const T = start + 3 * 1440 * MIN // drei Tage später sieht devhub zum ersten Mal hin

mkdirSync(join(dir, 'logs'))
const log = (name, text, at) => {
  const file = join(dir, 'logs', name)
  writeFileSync(file, text)
  utimesSync(file, at / 1000, at / 1000)
  return file
}
const server = (name, pgid, port, logFile) => stateStore.put(name, 'default', { startedAt, processes: [{ name: 'web', pgid, pid: pgid, port, logFile }] })
const look = (activity, at, cpu = {}) => activity.observe({ at, seconds: 15, processes: [11, 12].map((pgid) => ({ pgid, cpu: cpu[pgid] ?? 0.01 })) })

test('Verbindungen zählen nur an den eigenen Ports und nur, wenn sie stehen', () => {
  const text = `tcp4  0  0  127.0.0.1.5123  127.0.0.1.60001  ESTABLISHED
tcp4  0  0  127.0.0.1.60001  127.0.0.1.5123  ESTABLISHED
tcp6  0  0  ::1.5123  ::1.60002  TIME_WAIT
tcp6  0  0  ::1.5124  ::1.60003  ESTABLISHED
tcp4  0  0  *.5123  *.*  LISTEN`
  assert.deepEqual([...connectionsTo(new Set([5123]), text)], ['5123 127.0.0.1.60001'])
  assert.equal(connectionsTo(new Set([5123]), null).size, 0)
})

test('Logs mit Zugriffen gelten rückwirkend, sonst zählt erst ab dem ersten Blick', async () => {
  server('api', 11, 5001, log('api.log', '{"req":{"method":"GET","url":"/"}}\n', T - 120 * MIN))
  const plain = log('web.log', 'bereit\n', T - 300 * MIN)
  server('web', 12, 5002, plain)
  let net = ''
  let asked = 0
  const activity = createActivity({ netstat: async () => (asked++, net) })
  const api = (at) => activity.lastUseOf('api', 'default', startedAt, at)
  const web = (at) => activity.lastUseOf('web', 'default', startedAt, at)

  await look(activity, T)
  assert.deepEqual(api(T), { at: iso(T - 120 * MIN), exact: true })
  assert.equal(web(T + MIN), null) // „seit mindestens einer Minute" sagte nichts
  assert.deepEqual(web(T + 60 * MIN), { at: iso(T), exact: false })
  assert.equal(activity.lastUseOf('web', 'default', iso(T), T), null) // eben neu gestartet

  // Nichts tun ist keine Nutzung, rechnen schon
  await look(activity, T + 20 * MIN, { 12: 0.3 })
  assert.equal(web(T + 60 * MIN).exact, false)
  await look(activity, T + 30 * MIN, { 12: 3 })
  assert.deepEqual(web(T + 60 * MIN), { at: iso(T + 30 * MIN), exact: true })
  assert.equal(api(T + 30 * MIN).at, iso(T - 120 * MIN))

  // Ein kurzes Anklopfen zählt nicht, wer bleibt, schon
  net = 'tcp4 0 0 127.0.0.1.5001 127.0.0.1.7001 ESTABLISHED'
  await look(activity, T + 40 * MIN)
  net = 'tcp4 0 0 127.0.0.1.5001 127.0.0.1.7002 ESTABLISHED'
  await look(activity, T + 41 * MIN)
  assert.equal(api(T + 41 * MIN).at, iso(T - 120 * MIN))
  await look(activity, T + 42 * MIN)
  assert.equal(api(T + 42 * MIN).at, iso(T + 42 * MIN))

  // Dazwischen wird nicht noch einmal gefragt
  const before = asked
  await look(activity, T + 42 * MIN + 15_000)
  assert.equal(asked, before)

  appendFileSync(plain, 'neu\n')
  utimesSync(plain, (T + 50 * MIN) / 1000, (T + 50 * MIN) / 1000)
  await look(activity, T + 51 * MIN)
  assert.equal(web(T + 51 * MIN).at, iso(T + 50 * MIN))
})

test('geschrieben wird höchstens einmal in der Minute und nur bei Neuem', async () => {
  const file = join(process.env.DEVHUB_STATE_DIR, 'activity.json')
  const activity = createActivity({ netstat: async () => '' })
  const at = T + 60 * MIN
  await look(activity, at, { 11: 5 })
  assert.ok(existsSync(file))
  assert.equal(savedLastUse()('api', 'default', startedAt, at).at, iso(at))
  const seen = () => JSON.parse(readFileSync(file, 'utf8')).seen
  await look(activity, at + 15_000, { 11: 5 })
  assert.equal(seen(), at)
  await look(activity, at + 60_000, { 11: 5 })
  assert.equal(seen(), at + 60_000)
  const { mtimeMs } = statSync(file)
  await look(activity, at + 200_000)
  assert.equal(statSync(file).mtimeMs, mtimeMs)
})

test('war devhub länger aus, beginnt die Zählung ohne Zugriffe im Log neu', async () => {
  const at = T + 600 * MIN
  const activity = createActivity({ netstat: async () => '' })
  await look(activity, at)
  assert.deepEqual(activity.lastUseOf('web', 'default', startedAt, at + 30 * MIN), { at: iso(at), exact: false })
  assert.equal(activity.lastUseOf('api', 'default', startedAt, at).exact, true)
})
