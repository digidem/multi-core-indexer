// @ts-check
import test from 'node:test'
import assert from 'node:assert/strict'
import Bitfield from '../../lib/bitfield.js'

test('bitfield - set and get', function () {
  const b = new Bitfield()
  assert.equal(b.get(42), false)
  b.set(42, true)
  assert.equal(b.get(42), true)
  b.set(42, false)
  assert.equal(b.get(42), false)
  // Clearing a bit on a page that does not exist creates nothing
  b.set(1e9, false)
  assert.equal(b.get(1e9), false)
  b.set(1e9, true)
  assert.equal(b.get(1e9), true)
})

test('bitfield - stage does not change the bitfield', function () {
  const b = new Bitfield()
  b.set(1, true)
  const pages = b.stage([2, 32768 + 5])
  assert.equal(b.get(2), false)
  assert.equal(b.get(32768 + 5), false)
  assert.deepEqual(
    pages.map(({ page }) => page),
    [0, 1],
  )
  const reloaded = new Bitfield(pages)
  assert.equal(reloaded.get(1), true, 'existing bits are in the staged page')
  assert.equal(reloaded.get(2), true)
  assert.equal(reloaded.get(32768 + 5), true)
  assert.equal(reloaded.get(3), false)
})

test('bitfield - loads pages from unaligned and short buffers', function () {
  const staged = new Bitfield().stage([0, 31, 32, 100])[0].bits
  // Offset by one byte, as a buffer sliced out of a larger one may be
  const unaligned = Buffer.alloc(staged.byteLength + 1).subarray(1)
  staged.copy(unaligned)
  const b = new Bitfield([{ page: 3, bits: unaligned }])
  for (const i of [0, 31, 32, 100]) assert.equal(b.get(3 * 32768 + i), true)
  assert.equal(b.get(3 * 32768 + 1), false)

  const short = new Bitfield([{ page: 0, bits: staged.subarray(0, 8) }])
  assert.equal(short.get(32), true)
  assert.equal(short.get(100), false, 'bits past a short buffer are unset')
})
