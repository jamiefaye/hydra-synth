import { test } from 'node:test'
import assert from 'node:assert/strict'
import arrayUtils from './array-utils.js'

const at = (arr, time) => arrayUtils.getValue(arr)({ time, bpm: 60 })

test('a flat array steps once a beat and wraps', () => {
  assert.deepEqual([0.5, 1.5, 2.5, 3.5].map(t => at([3, 4, 5], t)), [3, 4, 5, 3])
})

test('a nested array plays inside its own step, always as a number', () => {
  const arr = [3, 4, [5, 6, 3]]
  assert.deepEqual([0.5, 1.5, 2.1, 2.5, 2.9, 3.5].map(t => at(arr, t)), [3, 4, 5, 6, 3, 3])
})

test('before time 0 the array still gives one of its values', () => {
  assert.equal(at([0, 1], -0.5), 1)
})
