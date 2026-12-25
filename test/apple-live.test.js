import assert from 'node:assert/strict'
import test from 'node:test'
import { CHECKING, createAppleLive } from '../src/devices/apple-live.js'

test('Geräte stehen sofort da, jedes Ergebnis kommt für sich nach', async () => {
  let time = 1_000_000
  const answers = {}
  const asked = []
  const devices = createAppleLive({
    now: () => time,
    list: async () => [{ id: 'a', name: 'iPhone' }, { id: 'b', name: 'iPad' }],
    complete: (d) => (asked.push(d.id), new Promise((resolve, reject) => (answers[d.id] = { resolve: (state) => resolve({ ...d, state }), reject })))
  })
  const states = async () => (await devices()).map((d) => d.state)
  const settle = () => new Promise((r) => setImmediate(r))
  assert.deepEqual(await states(), [CHECKING, CHECKING])
  answers.a.resolve('bereit')
  await settle()
  assert.deepEqual(await states(), ['bereit', CHECKING]) // das iPad hält das iPhone nicht mehr auf
  assert.deepEqual(asked, ['a', 'b']) // niemand wird doppelt gefragt
  time += 30_000
  assert.deepEqual(await states(), ['bereit', CHECKING]) // aufgefrischt wird nebenher
  assert.deepEqual(asked, ['a', 'b', 'a'])
  answers.b.reject(new Error('weg'))
  await settle()
  await states()
  assert.deepEqual(asked, ['a', 'b', 'a', 'b'])
  time += 3 * 60_000
  assert.deepEqual(await states(), [CHECKING, CHECKING]) // zu alt, um es noch zu behaupten
})
