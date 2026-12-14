// @ts-check
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import ram from 'random-access-memory'
import Hypercore from 'hypercore'
import { CoreIndexStream } from '../../lib/core-index-stream.js'
import {
  create,
  createTempDir,
  trackCore,
  closeCreatedCores,
  replicate,
  generateFixture,
  throttledDrain,
} from '../helpers/index.js'

// Cores are backed by RocksDB storage: close them after each test so native
// resources don't accumulate across tests
test.afterEach(() => closeCreatedCores())

test('destroy before open', async () => {
  let storageCreated = false
  function createStorage() {
    storageCreated = true
    return new ram()
  }
  const a = trackCore(new Hypercore(createTempDir()))
  const stream = new CoreIndexStream(a, createStorage, false)
  stream.destroy()
  await once(stream, 'close')
  assert.equal(storageCreated, false, 'storage never created')
})

test('unlink before open', async () => {
  let storageCreated = false
  function createStorage() {
    storageCreated = true
    return new ram()
  }
  const core = trackCore(new Hypercore(createTempDir()))
  const stream = new CoreIndexStream(core, createStorage, false)
  await stream.unlink()
  assert.equal(storageCreated, true, 'storage was created')
})

test("'indexing' and 'drained' events are paired", async () => {
  const a = await create()
  const blocks = generateFixture(0, 100)
  await a.append(blocks)
  const b = await create(a.key)

  replicate(a, b)

  const stream = new CoreIndexStream(b, () => new ram(), false)
  let indexingEvents = 0
  let idleEvents = 0
  stream.on('indexing', () => {
    assert.equal(indexingEvents, idleEvents)
    indexingEvents++
  })
  stream.on('drained', () => {
    idleEvents++
    assert.equal(indexingEvents, idleEvents)
  })
  stream.resume()

  // Download in separate waves, draining in between, so that the stream goes
  // through multiple indexing -> drained cycles
  for (const [start, end] of [
    [0, 30],
    [30, 60],
    [60, 100],
  ]) {
    const range = b.download({ start, end })
    await range.downloaded()
    await throttledDrain(stream)
  }

  assert.equal(indexingEvents, idleEvents)
  // This is just to check that we're actually testing something
  assert.ok(indexingEvents > 2)
})

test('Core closed while reads are pending: blocks are skipped without error', async (t) => {
  const a = await create()
  await a.append(generateFixture(0, 10))
  /** @type {Promise<void> | undefined} */
  let closePromise
  const originalGet = a.get.bind(a)
  // Trigger close from inside the first read: core.close() sets `closing`
  // synchronously, so the read below rejects the same way as an in-flight
  // read of a core that is closed while indexing
  // @ts-expect-error - patching for the test
  a.get = (index, opts) => {
    closePromise ??= a.close()
    return originalGet(index, opts)
  }
  const stream = new CoreIndexStream(a, () => new ram(), false)
  t.after(() => stream.destroy())
  /** @type {Error[]} */
  const errors = []
  stream.on('error', (err) => errors.push(err))
  stream.on('data', () => assert.fail('no entries should be pushed'))
  await once(stream, 'drained')
  assert.equal(errors.length, 0, 'read rejections from the close are skipped')
  assert.equal(stream.remaining, 0)
  await closePromise
})
