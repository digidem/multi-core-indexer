// @ts-check
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import ram from 'random-access-memory'
import { Writable } from 'streamx'
import { CoreIndexStream } from '../../lib/core-index-stream.js'
import { MultiCoreIndexStream } from '../../lib/multi-core-index-stream.js'
import {
  create,
  closeCreatedCores,
  replicate,
  createMultiple,
  generateFixtures,
  throttledDrain,
  sortEntries,
} from '../helpers/index.js'

// Cores are backed by RocksDB storage: close them after each test so native
// resources don't accumulate across tests
test.afterEach(() => closeCreatedCores())

test('Indexes all items already in a core', async () => {
  const cores = await createMultiple(5)
  const expected = await generateFixtures(cores, 1000)
  const indexStreams = cores.map(
    (core) => new CoreIndexStream(core, () => new ram(), false),
  )
  const entries = []
  const stream = new MultiCoreIndexStream(indexStreams)
  const ws = new Writable({
    writev: (data, cb) => {
      entries.push(...data)
      cb()
    },
  })
  stream.pipe(ws)
  await throttledDrain(stream)
  assert.deepEqual(sortEntries(entries), sortEntries(expected))
  assert.notEqual(entries.length, 0, 'has entries')
  stream.destroy()
  // Need the noop catch here because once() will reject if the source emits an
  // error event while waiting, and the destroy() bubbles up an error in the
  // writestream
  await once(ws, 'close').catch(() => {})
})

test('Adding index streams after initialization', async () => {
  const cores = await createMultiple(3)
  const expected = await generateFixtures(cores, 100)
  const indexStreams = cores.map(
    (core) => new CoreIndexStream(core, () => new ram(), false),
  )
  const entries = []
  const stream = new MultiCoreIndexStream(indexStreams.slice(0, 2))
  stream.addStream(indexStreams[2])
  // Check re-adding a stream that is already being indexed is a no-op
  stream.addStream(indexStreams[1])
  const ws = new Writable({
    writev: (data, cb) => {
      entries.push(...data)
      cb()
    },
  })
  stream.pipe(ws)
  await throttledDrain(stream)
  assert.deepEqual(sortEntries(entries), sortEntries(expected))
  assert.notEqual(entries.length, 0, 'has entries')
  stream.destroy()
  // Need the noop catch here because once() will reject if the source emits an
  // error event while waiting, and the destroy() bubbles up an error in the
  // writestream
  await once(ws, 'close').catch(() => {})
})

test('.remaining is as expected', async () => {
  const coreCount = 5
  const blockCount = 100
  const cores = await createMultiple(coreCount)
  const expected = await generateFixtures(cores, blockCount)
  const indexStreams = cores.map(
    (core) => new CoreIndexStream(core, () => new ram(), false),
  )
  const entries = []
  const stream = new MultiCoreIndexStream(indexStreams, { highWaterMark: 10 })
  const ws = new Writable({
    writev: (data, cb) => {
      entries.push(...data)
      for (const { key, index } of data) {
        stream.setIndexed(key.toString('hex'), index)
      }
      assert.equal(
        stream.remaining,
        coreCount * blockCount - entries.length,
        'got expected .remaining ' + (coreCount * blockCount - entries.length),
      )
      cb()
    },
  })
  stream.pipe(ws)
  await throttledDrain(stream)
  assert.deepEqual(sortEntries(entries), sortEntries(expected))
  assert.notEqual(entries.length, 0, 'has entries')
  stream.destroy()
  // Need the noop catch here because once() will reject if the source emits an
  // error event while waiting, and the destroy() bubbles up an error in the
  // writestream
  await once(ws, 'close').catch(() => {})
})

test('Indexes items appended after initial index', async (t) => {
  const cores = await createMultiple(5)
  const indexStreams = cores.map(
    (core) => new CoreIndexStream(core, () => new ram(), false),
  )
  const entries = []
  const stream = new MultiCoreIndexStream(indexStreams, { highWaterMark: 10 })
  t.after(() => destroyStream(stream))
  stream.on('data', (entry) => entries.push(entry))
  await throttledDrain(stream)
  assert.deepEqual(entries, [], 'no entries before append')
  const expected = await generateFixtures(cores, 100)
  await throttledDrain(stream)
  assert.deepEqual(sortEntries(entries), sortEntries(expected))
  stream.destroy()
  await once(stream, 'close')
})

test('index sparse hypercores', async (t) => {
  const coreCount = 5
  const localCores = await createMultiple(coreCount)
  const expected = []
  const expected2 = []
  const indexStreams = []
  const remoteCores = Array(coreCount)
  for (const [i, core] of localCores.entries()) {
    const fixture = await generateFixtures([core], 100)
    expected.push.apply(expected, fixture.slice(5, 20))
    expected2.push.apply(expected2, fixture.slice(50, 60))
    remoteCores[i] = await create(core.key)
    replicate(core, remoteCores[i])
  }

  for (const core of remoteCores) {
    const range = core.download({ start: 5, end: 20 })
    await range.downloaded()
    indexStreams.push(new CoreIndexStream(core, () => new ram(), false))
  }
  const entries = []
  const stream = new MultiCoreIndexStream(indexStreams, { highWaterMark: 10 })
  t.after(() => destroyStream(stream))
  stream.on('data', (entry) => entries.push(entry))
  await throttledDrain(stream)

  assert.deepEqual(sortEntries(entries), sortEntries(expected))

  await Promise.all([
    throttledDrain(stream),
    ...remoteCores.map((core) =>
      core.download({ start: 50, end: 60 }).downloaded(),
    ),
  ])

  assert.deepEqual(
    sortEntries(entries),
    sortEntries([...expected, ...expected2]),
  )
})

test('Appends from a replicated core are indexed', async (t) => {
  const coreCount = 5
  const localCores = await createMultiple(coreCount)
  const expected1 = await generateFixtures(localCores, 50)
  const indexStreams = []
  const remoteCores = Array(coreCount)
  for (const [i, core] of localCores.entries()) {
    const remote = (remoteCores[i] = await create(core.key))
    replicate(core, remoteCores[i])
    await remote.update({ wait: true })
    const range = remote.download({ start: 0, end: remote.length })
    await range.downloaded()
    indexStreams.push(new CoreIndexStream(core, () => new ram(), false))
  }
  const entries = []
  const stream = new MultiCoreIndexStream(indexStreams, { highWaterMark: 10 })
  t.after(() => destroyStream(stream))
  stream.on('data', (entry) => entries.push(entry))
  await throttledDrain(stream)

  assert.deepEqual(sortEntries(entries), sortEntries(expected1))

  const expected2 = await generateFixtures(localCores, 50)
  for (const remote of remoteCores) {
    remote.download({ start: 0, end: remote.length })
  }
  await throttledDrain(stream)

  assert.deepEqual(
    sortEntries(entries),
    sortEntries([...expected1, ...expected2]),
  )
})

test('Maintains index state', async (t) => {
  const cores = await createMultiple(5)
  const storages = []
  await generateFixtures(cores, 1000)
  const entries = []

  for (const core of cores) {
    const storage = ram.reusable()
    storages.push(storage)
    const indexStream = new CoreIndexStream(core, storage, false)
    indexStream.on('data', ({ index }) => {
      indexStream.setIndexed(index)
    })
    await throttledDrain(indexStream)
    await destroyStream(indexStream)
  }

  const indexStreams = cores.map(
    (core, i) => new CoreIndexStream(core, storages[i], false),
  )
  const stream = new MultiCoreIndexStream(indexStreams)
  t.after(() => destroyStream(stream))
  stream.on('data', (entry) => {
    entries.push(entry)
    stream.setIndexed(entry.key.toString('hex'), entry.index)
  })

  const expectedPromise = generateFixtures(cores, 1000)
  await throttledDrain(stream)
  const expected = await expectedPromise
  assert.deepEqual(sortEntries(entries), sortEntries(expected))
})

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
