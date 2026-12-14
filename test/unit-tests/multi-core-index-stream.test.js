// @ts-check
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import ram from 'random-access-memory'
import { CoreIndexStream } from '../../lib/core-index-stream.js'
import { MultiCoreIndexStream } from '../../lib/multi-core-index-stream.js'
import { create, closeCreatedCores, createMultiple } from '../helpers/index.js'

// Cores are backed by RocksDB storage: close them after each test so native
// resources don't accumulate across tests
test.afterEach(() => closeCreatedCores())

test('Source stream errors after destroy() are ignored', async () => {
  const core = await create()
  const stream = new CoreIndexStream(core, () => new ram(), false)
  const multi = new MultiCoreIndexStream([stream])
  /** @type {Error[]} */
  const errors = []
  multi.on('error', (err) => errors.push(err))
  multi.destroy()
  // Emitted in the window between destroy() and teardown removing listeners
  stream.emit('error', new Error('source error during teardown'))
  await once(multi, 'close')
  assert.equal(errors.length, 0, 'source error is not forwarded')
})

test("'destroying' is emitted synchronously when a source starts dying", async () => {
  const core = await create()
  const stream = new CoreIndexStream(core, () => new ram(), false)
  const multi = new MultiCoreIndexStream([stream])
  multi.on('error', () => {})
  let emitted = 0
  multi.on('destroying', () => emitted++)
  stream.destroy(new Error('read failed'))
  assert.equal(
    emitted,
    1,
    "forwarded from the source's predestroy, before its teardown completes",
  )
  // catch: once() rejects on the 'error' event emitted before 'close'
  await once(multi, 'close').catch(() => {})
  assert.equal(emitted, 1, 'not re-emitted when the multi stream itself dies')
})

test('adding the same stream twice is a no-op', async () => {
  const [core] = await createMultiple(1)
  await core.append(Buffer.from('block'))
  const source = new CoreIndexStream(core, () => new ram(), false)
  const stream = new MultiCoreIndexStream([source])
  stream.addStream(source)
  const entries = []
  stream.on('data', (entry) => entries.push(entry))
  await once(stream, 'drained')
  assert.equal(entries.length, 1)
  stream.addStream(source)
  assert.equal(stream.drained, true, 'not waiting for the stream again')
  await destroyStream(stream)
})

test('addStream() after destroy() throws', async () => {
  const [coreA, coreB] = await createMultiple(2)
  const streamA = new CoreIndexStream(coreA, () => new ram(), false)
  const streamB = new CoreIndexStream(coreB, () => new ram(), false)
  const multi = new MultiCoreIndexStream([streamA])
  multi.on('error', () => {})
  multi.destroy(new Error('pipeline error'))
  assert.throws(
    () => multi.addStream(streamB),
    /Cannot add stream/,
    'a stream added during teardown would never be destroyed',
  )
  // catch: once() rejects on the 'error' event emitted before 'close'
  await once(multi, 'close').catch(() => {})
  await destroyStream(streamB)
})

/**
 * Destroy a stream and wait for it to close
 *
 * @param {import('streamx').Readable} stream
 */
async function destroyStream(stream) {
  if (stream.destroyed) return
  stream.destroy()
  await once(stream, 'close')
}
