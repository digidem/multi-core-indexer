// @ts-check
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import ram from 'random-access-memory'
import Hypercore from 'hypercore'
import RandomAccessFile from 'random-access-file'
import MultiCoreIndexer from '../index.js'
import { BatchError, IndexerClosed } from 'multi-core-indexer/errors.js'
import {
  create,
  createTempDir,
  trackCore,
  closeCreatedCores,
  replicate,
  generateFixture,
  generateFixtures,
  createMultiple,
  assertSameEntries,
  uniqueEntries,
} from './helpers/index.js'
import { testKeypairs, expectedStorageNames } from './fixtures.js'
import { pDefer } from '../lib/utils.js'

/** @typedef {import('../lib/types.js').Entry<'binary'>} Entry */

const DEFAULT_MAX_BATCH = 100

// Cores are backed by RocksDB storage: close them after each test so native
// resources don't accumulate across tests
test.afterEach(() => closeCreatedCores())

test('Indexer waits for core to be ready before idling', async (t) => {
  const delayingCoreReady = pDefer()
  t.after(() => delayingCoreReady.resolve({}))

  const core = trackCore(
    new Hypercore(createTempDir(), {
      preload: () => delayingCoreReady.promise,
    }),
  )
  assert(!isCoreReady(core), 'test setup: core is not ready at the start')

  const indexer = new MultiCoreIndexer([core], {
    batch: async () => {
      assert.fail('This should never be called')
    },
    storage: createTempDir(),
  })
  t.after(() => indexer.close())

  assert(!isCoreReady(core), 'test setup: core is still not ready')
  assert.equal(indexer.state.current, 'indexing')

  await delay(1)

  assert(!isCoreReady(core), 'test setup: core is still not ready')
  assert.equal(indexer.state.current, 'indexing')

  delayingCoreReady.resolve({})

  await indexer.idle()
  assert.equal(indexer.state.current, 'idle')
})

test('Indexes all items already in a core', async () => {
  const cores = await createMultiple(5)
  const expected = await generateFixtures(cores, 100)
  /** @type {Entry[]} */
  const entries = []
  const storageDir = createTempDir()
  /** @type {import('random-access-file')[]} */
  const storages = []
  /** @param {string} name */
  function createStorage(name) {
    const storage = new RandomAccessFile(name, { directory: storageDir })
    storages.push(storage)
    return storage
  }
  const indexer = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    maxBatch: 50,
    storage: createStorage,
  })
  await indexer.idle()
  assertSameEntries(entries, expected)
  for (const core of cores) {
    const indexes = entries
      .filter((entry) => entry.key.equals(core.key))
      .map((entry) => entry.index)
    assert.deepEqual(
      indexes,
      indexes.toSorted((a, b) => a - b),
      'entries from one core arrive in order',
    )
  }
  await indexer.close()
  assert.ok(
    storages.every((storage) => storage.closed),
    'all storages are closed',
  )
})

test('Indexes all items already in a core (some empty cores)', async () => {
  const cores = await createMultiple(5)
  const expected = await generateFixtures(cores.slice(0, 3), 100)
  /** @type {Entry[]} */
  const entries = []

  const indexer = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    maxBatch: 50,
    storage: createTempDir(),
  })
  await indexer.idle()
  assertSameEntries(entries, expected)
  await indexer.close()
})

test('idle() can be awaited more than once, and when already idle', async () => {
  const cores = await createMultiple(5)
  const expected = await generateFixtures(cores, 100)
  /** @type {Entry[]} */
  const entries = []
  const indexer = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    maxBatch: 50,
    storage: createTempDir(),
  })
  await Promise.all([indexer.idle(), indexer.idle(), indexer.idle()])
  assertSameEntries(entries, expected)
  await indexer.idle()
  assertSameEntries(
    entries,
    expected,
    'idle() when already idle resolves without indexing anything',
  )
  await indexer.close()
})

test('Indexes items appended after initial index', async () => {
  const cores = await createMultiple(5)
  /** @type {Entry[]} */
  const entries = []
  const indexer = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    maxBatch: 50,
    storage: createTempDir(),
  })
  const expected = await generateFixtures(cores, 100)
  await indexer.idle()
  assertSameEntries(entries, expected)
  await indexer.close()
})

test('State transitions', async () => {
  const indexer = new MultiCoreIndexer([], {
    batch: async () => {},
    storage: createTempDir(),
  })
  assert.equal(indexer.state.current, 'idle', 'starts in idle state')
  await indexer.idle()
  const core = await create()
  indexer.addCore(core)
  assert.equal(indexer.state.current, 'indexing', 'indexing after core added')
  await indexer.idle()
  assert.equal(indexer.state.current, 'idle', 'returns to an idle state')
  const closePromise = indexer.close()
  assert.equal(
    indexer.state.current,
    'closing',
    'moves to a "closing" state immediately after calling close',
  )
  await closePromise
  assert.equal(
    indexer.state.current,
    'closed',
    'moves to a "closed" state after closing',
  )
})

test('Indexes cores added with addCore method', async () => {
  const cores = await createMultiple(5)
  /** @type {Entry[]} */
  const entries = []
  const indexer = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    maxBatch: 50,
    storage: createTempDir(),
  })
  const initialExpected = await generateFixtures(cores, 100)
  await indexer.idle()
  assertSameEntries(entries, initialExpected)
  const newCores = await createMultiple(5)
  for (const core of newCores) {
    indexer.addCore(core)
  }
  const expected = await generateFixtures([...cores, ...newCores], 100)
  await indexer.idle()
  assertSameEntries(entries, [...initialExpected, ...expected])
  await indexer.close()
})

test('A core that is added twice is indexed once', async () => {
  const cores = await createMultiple(2)
  const expected = await generateFixtures(cores, 10)
  /** @type {Entry[]} */
  const entries = []
  const indexer = new MultiCoreIndexer([cores[0], cores[1], cores[0]], {
    batch: async (data) => {
      entries.push(...data)
    },
    storage: createTempDir(),
  })
  indexer.addCore(cores[1])
  await indexer.idle()
  assertSameEntries(entries, expected)
  assert.equal(indexer.state.remaining, 0)
  expected.push(...(await generateFixtures(cores, 10)))
  await indexer.idle()
  assertSameEntries(entries, expected, 'later appends are indexed once too')
  await indexer.close()
})

test('index sparse hypercores', async () => {
  const coreCount = 5
  const localCores = await createMultiple(coreCount)
  /** @type {Entry[]} */
  const expected = []
  /** @type {Entry[]} */
  const expected2 = []
  const remoteCores = Array(coreCount)
  for (const [i, core] of localCores.entries()) {
    const fixture = await generateFixtures([core], 100)
    expected.push.apply(expected, fixture.slice(5, 20))
    expected2.push.apply(expected2, fixture.slice(50, 60))
    remoteCores[i] = await create(core.key)
    replicate(core, remoteCores[i])
  }

  for (const core of remoteCores) {
    await core.download({ start: 5, end: 20 }).downloaded()
  }
  /** @type {Entry[]} */
  const entries = []
  const indexer = new MultiCoreIndexer(remoteCores, {
    batch: async (data) => {
      entries.push(...data)
    },
    storage: createTempDir(),
  })
  await indexer.idle()

  assertSameEntries(entries, expected)

  for (const core of remoteCores) {
    await core.download({ start: 50, end: 60 }).downloaded()
  }
  await indexer.idle()

  assertSameEntries(entries, [...expected, ...expected2])
  await indexer.close()
})

test('Appends from a replicated core are indexed', async () => {
  const coreCount = 5
  const localCores = await createMultiple(coreCount)
  const expected1 = await generateFixtures(localCores, 50)

  const remoteCores = Array(coreCount)
  for (const [i, core] of localCores.entries()) {
    const remote = (remoteCores[i] = await create(core.key))
    replicate(core, remoteCores[i])
    await remote.update({ wait: true })
    await remote.download({ start: 0, end: remote.length }).downloaded()
  }
  /** @type {Entry[]} */
  const entries = []
  const indexer = new MultiCoreIndexer(remoteCores, {
    batch: async (data) => {
      entries.push(...data)
    },
    storage: createTempDir(),
  })
  await indexer.idle()
  assertSameEntries(entries, expected1)

  const expected2 = await generateFixtures(localCores, 50)
  for (const [i, remote] of remoteCores.entries()) {
    await remote.download({ start: 50, end: localCores[i].length }).downloaded()
  }
  await indexer.idle()

  assertSameEntries(entries, [...expected1, ...expected2])
  await indexer.close()
})

test('Maintains index state (memory storage)', async () => {
  const cores = await createMultiple(5)
  const expected1 = await generateFixtures(cores, 1000)
  const createRAM = ram.reusable()

  /** @type {Entry[]} */
  const entries1 = []
  const indexer1 = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries1.push(...data)
    },
    storage: createRAM,
  })
  await indexer1.idle()
  assertSameEntries(entries1, expected1)
  await indexer1.close()

  const expected2 = await generateFixtures(cores, 1000)
  /** @type {Entry[]} */
  const entries2 = []
  const indexer2 = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries2.push(...data)
    },
    storage: createRAM,
  })
  await indexer2.idle()
  assertSameEntries(entries2, expected2)
  await indexer2.close()
})

test('Maintains index state (file storage)', async () => {
  const { temporaryDirectoryTask } = await import('tempy')
  await temporaryDirectoryTask(async (dir) => {
    const cores = await createMultiple(5)
    const expected1 = await generateFixtures(cores, 1000)

    /** @type {Entry[]} */
    const entries1 = []
    const indexer1 = new MultiCoreIndexer(cores, {
      batch: async (data) => {
        entries1.push(...data)
      },
      storage: dir,
    })
    await indexer1.idle()
    assertSameEntries(entries1, expected1)
    await indexer1.close()

    const expected2 = await generateFixtures(cores, 1000)
    /** @type {Entry[]} */
    const entries2 = []
    const indexer2 = new MultiCoreIndexer(cores, {
      batch: async (data) => {
        entries2.push(...data)
      },
      storage: dir,
    })
    await indexer2.idle()
    assertSameEntries(entries2, expected2)
    await indexer2.close()
  })
})

test('Index state is persisted without close() (process killed)', async () => {
  const cores = await createMultiple(3)
  await generateFixtures(cores, 10)
  const storageDir = createTempDir()
  const stateWritten = pDefer()
  let writes = 0
  /** @param {string} name */
  function createStorage(name) {
    const storage = new RandomAccessFile(name, { directory: storageDir })
    const write = storage.write.bind(storage)
    storage.write = (offset, data, cb) =>
      write(offset, data, (err) => {
        cb?.(err)
        if (++writes === cores.length) stateWritten.resolve()
      })
    return storage
  }

  const indexer1 = new MultiCoreIndexer(cores, {
    // Async, so the read that delivered these entries has finished by the
    // time they are marked as indexed
    batch: () => delay(1),
    storage: createStorage,
  })
  await indexer1.idle()
  // State is written just after 'idle': one write for each core
  await stateWritten.promise
  // indexer1 is deliberately left open until the end of the test

  /** @type {Entry[]} */
  const entries = []
  const indexer2 = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    storage: storageDir,
  })
  await indexer2.idle()
  assert.deepEqual(entries, [], 'nothing is indexed a second time')
  await indexer2.close()
  await indexer1.close()
})

test("'idle' does not wait for index state to be written", async () => {
  const cores = await createMultiple(1)
  await generateFixtures(cores, 10)
  /** @type {Array<() => void>} */
  const heldWrites = []
  const indexer = new MultiCoreIndexer(cores, {
    batch: async () => {},
    storage: () => {
      const storage = new ram()
      const originalWrite = storage._write.bind(storage)
      // @ts-expect-error - patching the internal write method to hold writes
      storage._write = (req) => heldWrites.push(() => originalWrite(req))
      return storage
    },
  })
  // Would never resolve if 'idle' waited for the held write
  await indexer.idle()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(heldWrites.length, 1, 'the write is still pending')
  for (const release of heldWrites) release()
  await indexer.close()
})

test('Entries are re-indexed if index storage reset', async () => {
  const cores = await createMultiple(5)
  const expected = await generateFixtures(cores, 1000)

  /** @type {Entry[]} */
  const entries1 = []
  const indexer1 = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries1.push(...data)
    },
    storage: createTempDir(),
  })
  await indexer1.idle()
  assertSameEntries(entries1, expected)
  await indexer1.close()

  /** @type {Entry[]} */
  const entries2 = []
  const indexer2 = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries2.push(...data)
    },
    storage: createTempDir(),
  })
  await indexer2.idle()
  assertSameEntries(entries2, expected)
  await indexer2.close()
})

test('Entries are re-indexed if index storage unlinked', async () => {
  const cores = await createMultiple(5)

  const storageDir = createTempDir()

  const indexer1 = new MultiCoreIndexer(cores, {
    batch: async () => {},
    storage: storageDir,
  })
  const expected = await generateFixtures(cores, 3)
  await indexer1.idle()
  await indexer1.close()
  await indexer1.unlink()

  /** @type {Entry[]} */
  const entries = []
  const indexer2 = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    storage: storageDir,
  })
  await indexer2.idle()

  assertSameEntries(entries, expected)

  await indexer2.close()
})

test('Entries can be explicitly reindexed with a startup option', async (t) => {
  const cores = await createMultiple(3)
  const [core1, core2, core3] = cores
  const expectedIn1And2 = new Set(await generateFixtures([core1, core2], 3))
  const expectedIn3 = new Set(await generateFixtures([core3], 3))
  const allExpected = new Set([...expectedIn1And2, ...expectedIn3])

  const storage = createTempDir()

  /** @type {Set<Entry>} */ const entriesBeforeReindex = new Set()
  const indexer1 = new MultiCoreIndexer(cores, {
    batch: async (entries) => {
      for (const entry of entries) entriesBeforeReindex.add(entry)
    },
    storage,
  })
  await indexer1.idle()
  await indexer1.close()
  assert.deepEqual(
    entriesBeforeReindex,
    allExpected,
    'test setup: entries are indexed once',
  )

  /** @type {Set<Entry>} */ const entriesAfterReindex = new Set()
  const indexer2 = new MultiCoreIndexer([core1, core2], {
    batch: async (entries) => {
      for (const entry of entries) entriesAfterReindex.add(entry)
    },
    storage,
    reindex: true,
  })
  t.after(() => indexer2.close())

  await indexer2.idle()
  assert.deepEqual(entriesAfterReindex, expectedIn1And2)

  indexer2.addCore(core3)
  await indexer2.idle()
  assert.deepEqual(entriesAfterReindex, allExpected)
})

test('Entries are batched up to maxBatch when indexing is slower than reads', async () => {
  const cores = await createMultiple(5)
  await generateFixtures(cores, 500)

  for (const batchSize of [50, 100, 500]) {
    /** @type {number[]} */
    const batchSizes = []
    const indexer = new MultiCoreIndexer(cores, {
      batch: async (data) => {
        batchSizes.push(data.length)
        // Long enough for reads to refill the stream buffer
        await delay(Math.max(50, batchSize / 2))
      },
      maxBatch: batchSize,
      storage: createTempDir(),
    })
    await indexer.idle()
    assert.ok(
      batchSizes.every((size) => size <= batchSize),
      `No batch is larger than ${batchSize}`,
    )
    assert.ok(
      batchSizes.filter((size) => size === batchSize).length >
        batchSizes.length / 2,
      `Most batches are ${batchSize}`,
    )
    await indexer.close()
  }
})

test('sync state / progress', async (t) => {
  const clock = mockClock(t)
  const numberOfCores = 5
  const entriesPerCore = 300
  const cores = await createMultiple(numberOfCores)
  await generateFixtures(cores, entriesPerCore)
  /** @type {import('../').IndexState[]} */
  const stateEvents = []
  const indexer = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      clock.advance(data.length)
    },
    storage: createTempDir(),
  })
  // Time before the first batch (opening cores) must not affect the rate
  clock.advance(5000)
  indexer.on('index-state', (state) => stateEvents.push(state))
  await indexer.idle()
  assert.ok(stateEvents.length > 10, 'At least 10 index-state events')
  assert.deepEqual(stateEvents[0], {
    entriesPerSecond: 0,
    remaining: numberOfCores * entriesPerCore,
    current: 'indexing',
  })
  // Ends with idle and 0 remaining
  assert.equal(stateEvents[stateEvents.length - 1].current, 'idle')
  assert.equal(stateEvents[stateEvents.length - 1].remaining, 0)
  for (const { entriesPerSecond } of stateEvents.slice(1)) {
    assert.equal(Math.round(entriesPerSecond), 1000)
  }

  await indexer.close()
})

test('Once settled, one slow batch only moves entriesPerSecond by a fifth of the difference', async (t) => {
  const clock = mockClock(t)
  let msPerEntry = 1
  const core = await create()
  const indexer = new MultiCoreIndexer([core], {
    batch: async (data) => clock.advance(data.length * msPerEntry),
    storage: createTempDir(),
  })
  for (let i = 0; i < 50; i++) {
    await core.append('a')
    await indexer.idle()
  }
  assert.equal(Math.round(indexer.state.entriesPerSecond), 1000)

  msPerEntry = 10 // 100 entries per second
  await core.append('b')
  await indexer.idle()
  assert.equal(Math.round(indexer.state.entriesPerSecond), 820)

  await indexer.close()
})

test('entriesPerSecond adapts quickly when small batches are followed by large ones', async (t) => {
  const clock = mockClock(t)
  let msPerEntry = 10
  const core = await create()
  const indexer = new MultiCoreIndexer([core], {
    batch: async (data) => clock.advance(data.length * msPerEntry),
    storage: createTempDir(),
  })
  for (let i = 0; i < 20; i++) {
    await core.append('a')
    await indexer.idle()
  }
  assert.equal(Math.round(indexer.state.entriesPerSecond), 100)

  msPerEntry = 1 // 1000 entries per second
  await core.append(generateFixture(0, 100))
  await indexer.idle()
  assert.ok(indexer.state.entriesPerSecond > 900)

  await indexer.close()
})

test('entriesPerSecond includes time spent reading but not time spent idle', async (t) => {
  const clock = mockClock(t)
  const core = await create()
  const indexer = new MultiCoreIndexer([core], {
    batch: async (data) => clock.advance(data.length),
    storage: createTempDir(),
  })
  await core.append('a')
  await indexer.idle()
  clock.advance(5000)
  await core.append('b')
  await indexer.idle()
  assert.equal(Math.round(indexer.state.entriesPerSecond), 1000)

  const originalGet = core.get.bind(core)
  // @ts-expect-error - patching for the test
  core.get = (index, opts) => {
    clock.advance(9)
    return originalGet(index, opts)
  }
  await core.append('c')
  await indexer.idle()
  // 100 entries per second, weighted 1 against 0.8 + 0.64 for the first two
  assert.equal(Math.round(indexer.state.entriesPerSecond), 631)

  await indexer.close()
})

test('A batch that takes no measurable time does not change entriesPerSecond', async (t) => {
  const clock = mockClock(t)
  let msPerEntry = 0
  const core = await create()
  const indexer = new MultiCoreIndexer([core], {
    batch: async (data) => clock.advance(data.length * msPerEntry),
    storage: createTempDir(),
  })
  await core.append('a')
  await indexer.idle()
  assert.equal(indexer.state.entriesPerSecond, 0)

  msPerEntry = 1
  await core.append('b')
  await indexer.idle()
  assert.equal(Math.round(indexer.state.entriesPerSecond), 1000)

  msPerEntry = 0
  await core.append('c')
  await indexer.idle()
  assert.equal(Math.round(indexer.state.entriesPerSecond), 1000)

  await indexer.close()
})

test('entriesPerSecond is finite when batches take less than a millisecond', async () => {
  const core = await create()
  /** @type {number[]} */
  const rates = []
  const indexer = new MultiCoreIndexer([core], {
    batch: async () => {},
    storage: createTempDir(),
  })
  indexer.on('index-state', (state) => rates.push(state.entriesPerSecond))
  for (let i = 0; i < 50; i++) {
    await core.append('a')
    await indexer.idle()
  }
  assert.ok(rates.length >= 50)
  assert.ok(rates.every(Number.isFinite), `all rates are finite: ${rates}`)

  await indexer.close()
})

test('state getter', async () => {
  const cores = await createMultiple(2)
  const entries = []
  const indexer = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    storage: createTempDir(),
  })
  assert.deepEqual(indexer.state.current, 'indexing')
  await indexer.idle()
  await generateFixtures(cores, 100)
  assert.deepEqual(indexer.state.current, 'indexing')
  await indexer.idle()
  assert.deepEqual(indexer.state.current, 'idle')
  assert.deepEqual(entries.length, 200)
  await indexer.close()
})

test('empty cores, no indexing event before idle', async () => {
  const cores = await createMultiple(2)
  const indexer = new MultiCoreIndexer(cores, {
    batch: async () => {},
    storage: createTempDir(),
  })
  indexer.on('index-state', (state) => {
    if (state.current === 'indexing') assert.fail()
  })
  indexer.on('indexing', assert.fail)
  assert.deepEqual(indexer.state.current, 'indexing')
  await indexer.idle()
  await indexer.close()
})

test('state.remaining counts every entry not yet resolved by the batch function', async () => {
  const total = 250
  const cores = await createMultiple(1)
  await generateFixtures(cores, total)
  let resolved = 0
  const indexer = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      assert.equal(
        indexer.state.remaining,
        total - resolved,
        'entries in the current batch still count as remaining',
      )
      await delay(1)
      resolved += data.length
    },
    maxBatch: 50,
    storage: createTempDir(),
  })
  await indexer.idle()
  assert.equal(resolved, total)
  assert.deepEqual(indexer.state.remaining, 0)
  await indexer.close()
})

test('Closing before batch complete should resume on next start', async () => {
  const cores = await createMultiple(5)
  const expected = await generateFixtures(cores, 1000)
  const storageDir = createTempDir()

  /** @type {Entry[]} */
  const entries = []
  const indexer1 = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    storage: storageDir,
  })
  // Wait until indexing is half-done, then close the indexer.
  await /** @type {Promise<void>} */ (
    new Promise((res) => {
      indexer1.on('index-state', onIndexState)
      function onIndexState(state) {
        if (state.remaining > 2500) return
        indexer1.off('index-state', onIndexState)
        res()
      }
    })
  )
  await indexer1.close()
  assert.ok(
    indexer1.state.remaining <= 2500,
    'Stopped with half of the entries indexed',
  )

  const indexer2 = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    storage: storageDir,
  })
  await indexer2.idle()
  assertSameEntries(
    uniqueEntries(entries),
    expected,
    'every entry is indexed at least once (delivery is at-least-once, so a batch in flight at close may be re-delivered)',
  )
  assert.ok(
    entries.length - expected.length <= DEFAULT_MAX_BATCH,
    'no more than the batch in flight at close is delivered again',
  )
  await indexer2.close()
})

test('double-closing is a no-op', async (t) => {
  const indexer = new MultiCoreIndexer([], {
    batch: async () => {},
    storage: createTempDir(),
  })
  const closePromise = indexer.close()
  t.after(() => closePromise)

  assert.equal(indexer.close(), closePromise, 'returns the same promise')
  await assert.doesNotReject(() => indexer.close())
})

test('closing causes many methods to fail', async (t) => {
  {
    const indexer = new MultiCoreIndexer([], {
      batch: async () => {},
      storage: createTempDir(),
    })
    const closePromise = indexer.close()
    t.after(() => closePromise)
    const core = await create()
    assert.throws(() => indexer.addCore(core), { code: 'INDEXER_CLOSED' })
  }

  {
    const indexer = new MultiCoreIndexer([], {
      batch: async () => {},
      storage: createTempDir(),
    })
    const closePromise = indexer.close()
    t.after(() => closePromise)
    await assert.rejects(() => indexer.idle(), { code: 'INDEXER_CLOSED' })
  }
})

test('closing resolves existing idle promises', async () => {
  const indexer = new MultiCoreIndexer([], {
    batch: async () => {},
    storage: createTempDir(),
  })

  const core = await create()
  indexer.addCore(core)

  const idlePromises = [indexer.idle(), indexer.idle(), indexer.idle()]

  await indexer.close()

  await assert.doesNotReject(() => Promise.all(idlePromises))
})

test('unlinking requires the indexer to be closed', async () => {
  const indexer = new MultiCoreIndexer([], {
    batch: async () => {},
    storage: createTempDir(),
  })

  await indexer.idle()
  await assert.rejects(
    () => indexer.unlink(),
    { code: 'INDEXER_NOT_CLOSED' },
    'rejects when idle',
  )

  const core = await create()
  indexer.addCore(core)
  await assert.rejects(
    () => indexer.unlink(),
    { code: 'INDEXER_NOT_CLOSED' },
    'rejects when indexing',
  )

  const closePromise = indexer.close()
  await assert.rejects(
    () => indexer.unlink(),
    { code: 'INDEXER_NOT_CLOSED' },
    'rejects when closing',
  )

  await closePromise
  await assert.doesNotReject(() => indexer.unlink())
})

// This checks that storage names do not change between versions, which would be a breaking change
test('Consistent storage folders', async () => {
  const storageNames = []
  const cores = []
  for (const keyPair of testKeypairs.slice(0, 5)) {
    // compat: true creates cores whose key is the raw public key, as in
    // hypercore 10, so that these fixture storage names stay stable
    cores.push(await create({ keyPair, compat: true }))
  }
  function createStorage(name) {
    storageNames.push(name)
    return new ram()
  }
  const indexer = new MultiCoreIndexer(cores, {
    batch: async () => {},
    storage: createStorage,
  })
  for (const keyPair of testKeypairs.slice(5)) {
    indexer.addCore(await create({ keyPair, compat: true }))
  }
  await indexer.idle()
  assert.deepEqual(storageNames.sort(), expectedStorageNames)
})

test('Indexes all items already in a core - cores not ready', async () => {
  /** @type {Hypercore[]} */
  const cores = []
  /** @type {string[]} */
  const coreDirs = []
  for (let i = 0; i < 5; i++) {
    const dir = createTempDir()
    coreDirs.push(dir)
    cores.push(trackCore(new Hypercore(dir)))
  }
  const expected = await generateFixtures(cores, 100)
  await Promise.all(cores.map((core) => core.close()))
  for (let i = 0; i < 5; i++) {
    cores[i] = trackCore(new Hypercore(coreDirs[i]))
  }
  /** @type {Entry[]} */
  const entries = []
  const indexer = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    storage: createTempDir(),
  })
  assert.equal(indexer.state.current, 'indexing')
  await indexer.idle()
  assertSameEntries(entries, expected)
  await indexer.close()
})

/**
 * @param {Readonly<Hypercore>} core
 * @returns {boolean}
 */
function isCoreReady(core) {
  return core.writable
}

test('Batch callback rejection emits error and indexer still closes', async () => {
  const cores = await createMultiple(2)
  await generateFixtures(cores, 100)
  const batchError = new Error('batch failed')
  const indexer = new MultiCoreIndexer(cores, {
    batch: async () => {
      throw batchError
    },
    storage: createTempDir(),
  })
  /** @type {Error[]} */
  const errors = []
  indexer.on('error', (error) => errors.push(error))
  const idlePromise = indexer.idle()
  const [err] = await once(indexer, 'error')
  assert.equal(
    err.code,
    'BATCH_ERROR',
    "emitted as a BATCH_ERROR 'error' event",
  )
  assert.equal(err.cause, batchError, 'the batch error is the cause')
  assert.ok(
    err instanceof BatchError,
    "instanceof works with the 'multi-core-indexer/errors.js' export",
  )
  assert.throws(
    () => indexer.addCore(cores[0]),
    IndexerClosed,
    'addCore() throws an IndexerClosed after the error',
  )
  await assert.rejects(
    () => idlePromise,
    { code: 'BATCH_ERROR' },
    'pending idle() rejects with the batch error',
  )
  await assert.rejects(
    () => indexer.idle(),
    /Cannot await idle/,
    'idle() called after the error rejects',
  )
  assert.throws(
    () => indexer.addCore(cores[0]),
    /Cannot add core/,
    'addCore() called after the error throws',
  )
  const closePromise = indexer.close()
  assert.equal(
    indexer.close(),
    closePromise,
    'close() after the error returns the same promise',
  )
  await assert.doesNotReject(() => closePromise, 'close() still resolves')
  assert.equal(indexer.state.current, 'closed')
  assert.equal(errors.length, 1, "'error' is emitted only once")
})

test('Batch error followed by close() during teardown is still emitted', async () => {
  const cores = await createMultiple(2)
  await generateFixtures(cores, 100)
  const batchError = new Error('batch failed')
  /** @type {() => void} */
  let onBatchRejected = () => {}
  const batchRejected = new Promise((res) => {
    onBatchRejected = /** @type {() => void} */ (res)
  })
  const indexer = new MultiCoreIndexer(cores, {
    batch: async () => {
      queueMicrotask(onBatchRejected)
      throw batchError
    },
    storage: createTempDir(),
  })
  /** @type {Error[]} */
  const errors = []
  indexer.on('error', (error) => errors.push(error))
  await batchRejected
  // Land inside the window where the pipeline is tearing down from the error
  // but the pipe callback has not yet delivered it
  await new Promise((res) => setImmediate(res))
  assert.throws(
    () => indexer.addCore(cores[0]),
    /Cannot add core/,
    'addCore() throws while the pipeline is dying',
  )
  await indexer.close()
  assert.equal(errors.length, 1, 'error preceding close() is still emitted')
  assert.equal(errors[0].code, 'BATCH_ERROR')
  assert.equal(errors[0].cause, batchError)
})

test('Closing a core while indexing: indexer idles, resumes after reopen', async () => {
  const coreDir = createTempDir()
  const storageDir = createTempDir()
  const core = trackCore(new Hypercore(coreDir))
  await core.ready()
  const expected = await generateFixtures([core], 1000)
  const maxBatch = 10

  /** @type {Entry[]} */
  const entries1 = []
  const indexer1 = new MultiCoreIndexer([core], {
    batch: async (data) => {
      entries1.push(...data)
      // Slow batches so the core is closed while indexing is in progress
      await delay(10)
    },
    maxBatch,
    storage: storageDir,
  })
  await once(indexer1, 'index-state')
  await core.close()
  // The closed core has nothing more that can be indexed, so the indexer
  // must reach idle (rather than hang) even though not everything is indexed
  await indexer1.idle()
  assert.ok(
    entries1.length < expected.length,
    'test setup: core closed before indexing completed',
  )
  assert.ok(
    entries1.length > maxBatch,
    'test setup: more than one batch before indexing stopped',
  )
  await indexer1.close()

  // A new indexer for the re-opened core picks up where indexing stopped
  const reopened = trackCore(new Hypercore(coreDir))
  /** @type {Entry[]} */
  const entries2 = []
  const indexer2 = new MultiCoreIndexer([reopened], {
    batch: async (data) => {
      entries2.push(...data)
    },
    storage: storageDir,
  })
  await indexer2.idle()
  await indexer2.close()
  assertSameEntries(
    uniqueEntries([...entries1, ...entries2]),
    expected,
    'every entry is indexed at least once across both indexers',
  )
  assert.ok(
    entries1.length + entries2.length - expected.length <= maxBatch,
    'no more than the batch in flight at close is delivered again',
  )
})

test('Closing a core after indexing completes: idle() still resolves', async () => {
  const core = trackCore(new Hypercore(createTempDir()))
  await core.ready()
  await generateFixtures([core], 10)
  const indexer = new MultiCoreIndexer([core], {
    batch: async () => {},
    storage: createTempDir(),
  })
  await indexer.idle()
  // core.close() drops core.length to 0 synchronously, before the indexer
  // observes the close: `remaining` must not go negative or flip the state
  // back to 'indexing' in that window
  const coreClosePromise = core.close()
  assert.equal(indexer.state.remaining, 0, 'remaining stays 0 during close')
  assert.equal(indexer.state.current, 'idle', 'state stays idle during close')
  await indexer.idle()
  await coreClosePromise
  await indexer.idle()
  assert.equal(indexer.state.remaining, 0)
  await indexer.close()
})

test('Index storage write failure (disk full) is emitted as an error', async () => {
  const cores = await createMultiple(1)
  await generateFixtures(cores, 10)
  // Shaped like the error an fs write callback delivers on a full disk,
  // which is how index-storage failures typically show up on mobile
  const storageError = Object.assign(
    new Error('ENOSPC: no space left on device, write'),
    { code: 'ENOSPC' },
  )
  let failWrites = false
  const indexer = new MultiCoreIndexer(cores, {
    batch: async () => {},
    storage: () => {
      const storage = new ram()
      const originalWrite = storage._write.bind(storage)
      // @ts-expect-error - patching the internal write method to fail on demand
      storage._write = (req) => {
        if (failWrites) {
          process.nextTick(() => req.callback(storageError))
        } else {
          originalWrite(req)
        }
      }
      return storage
    },
  })
  await indexer.idle()
  failWrites = true
  /** @type {Error[]} */
  const errors = []
  indexer.on('error', (error) => errors.push(error))
  const errorPromise = once(indexer, 'error')
  await generateFixtures(cores, 10)
  const [err] = await errorPromise
  assert.equal(err.code, 'STORAGE_ERROR', 'emitted as a STORAGE_ERROR')
  assert.equal(err.cause, storageError, 'the storage error is the cause')
  assert.equal(
    /** @type {Error & { code: string }} */ (err.cause).code,
    'ENOSPC',
    'the underlying code is preserved, so consumers can classify disk-full errors',
  )
  await assert.doesNotReject(() => indexer.close(), 'close() still resolves')
  assert.equal(indexer.state.current, 'closed')
  assert.equal(errors.length, 1, "'error' is emitted only once")
})

test('Index state that failed to write is written by close()', async () => {
  const cores = await createMultiple(1)
  await generateFixtures(cores, 10)
  const createRAM = ram.reusable()
  let failNextWrite = true
  const indexer1 = new MultiCoreIndexer(cores, {
    batch: () => delay(1),
    storage: (name) => {
      const storage = createRAM(name)
      const originalWrite = storage._write.bind(storage)
      // @ts-expect-error - patching the internal write method to fail once
      storage._write = (req) => {
        if (!failNextWrite) return originalWrite(req)
        failNextWrite = false
        process.nextTick(() => req.callback(new Error('write failed')))
      }
      return storage
    },
  })
  const [err] = await once(indexer1, 'error')
  assert.equal(err.code, 'STORAGE_ERROR')
  await indexer1.close()

  const indexer2 = new MultiCoreIndexer(cores, {
    batch: async () => assert.fail('nothing is indexed a second time'),
    storage: createRAM,
  })
  await indexer2.idle()
  await indexer2.close()
})

test('Core read failure is emitted as an indexer error', async () => {
  const cores = await createMultiple(1)
  await generateFixtures(cores, 10)
  const readError = Object.assign(new Error('EIO: i/o error, read'), {
    code: 'EIO',
  })
  const core = cores[0]
  const originalGet = core.get.bind(core)
  // Patched because failures of the native RocksDB storage can't be injected:
  // they reach the indexer as a rejected get() on a core that is not closing
  // @ts-expect-error - patching for the test
  core.get = (index, opts) =>
    index === 5 ? Promise.reject(readError) : originalGet(index, opts)
  const indexer = new MultiCoreIndexer(cores, {
    batch: async () => {},
    storage: createTempDir(),
  })
  const [err] = await once(indexer, 'error')
  assert.equal(err.code, 'HYPERCORE_ERROR', 'emitted as a HYPERCORE_ERROR')
  assert.equal(err.cause, readError, 'the read error is the cause')
  await assert.doesNotReject(() => indexer.close(), 'close() still resolves')
  assert.equal(indexer.state.current, 'closed')
})

test('A batch in flight when closing is persisted, and not delivered again on restart', async () => {
  const coreDir = createTempDir()
  const storageDir = createTempDir()
  const core = trackCore(new Hypercore(coreDir))
  await core.ready()
  const expected = await generateFixtures([core], 100)

  /** @type {Entry[]} */
  const entries1 = []
  const batchStarted = pDefer()
  const batchGate = pDefer()
  let batchCount = 0
  let heldCount = 0
  const indexer1 = new MultiCoreIndexer([core], {
    batch: async (data) => {
      entries1.push(...data)
      if (++batchCount === 2) {
        heldCount = data.length
        batchStarted.resolve()
        // Hold the second batch in flight until close() has been called
        await batchGate.promise
      }
    },
    maxBatch: 10,
    storage: storageDir,
  })
  await batchStarted.promise
  const closePromise = indexer1.close()
  // Give close() time to get as far as it can while the batch is in flight
  await delay(50)
  batchGate.resolve()
  await closePromise
  assert.ok(heldCount > 0, 'test setup: a batch was in flight at close')
  // RocksDB locks the storage directory, so close before re-opening
  await core.close()

  const reopened = trackCore(new Hypercore(coreDir))
  /** @type {Entry[]} */
  const entries2 = []
  const indexer2 = new MultiCoreIndexer([reopened], {
    batch: async (data) => {
      entries2.push(...data)
    },
    storage: storageDir,
  })
  await indexer2.idle()
  await indexer2.close()
  const all = [...entries1, ...entries2]
  assertSameEntries(
    uniqueEntries(all),
    expected,
    'every entry is delivered at least once across restarts',
  )
  assert.equal(
    all.length,
    expected.length,
    'the batch that finished during close() is not delivered again',
  )
})

test("Without an 'error' listener the error is uncaught, but close() still resolves", async () => {
  // Runs in a child process: with no 'error' listener the error is
  // (intentionally) thrown as an uncaught exception, which would fail this
  // test process. The child traps it like a crash-reporting app would, then
  // checks that close() still resolves.
  const packageRoot = fileURLToPath(new URL('..', import.meta.url))
  const indexerUrl = pathToFileURL(path.join(packageRoot, 'index.js')).href
  const script = `
    import MultiCoreIndexer from ${JSON.stringify(indexerUrl)}
    import Hypercore from 'hypercore'
    import { mkdtempSync } from 'node:fs'
    import { tmpdir } from 'node:os'
    import { join } from 'node:path'
    process.on('uncaughtException', (err) => {
      console.log('uncaught:' + err.code + ':' + err.cause?.message)
    })
    async function main() {
      const core = new Hypercore(mkdtempSync(join(tmpdir(), 'mci-core-')))
      await core.ready()
      await core.append(['a', 'b', 'c'])
      const indexer = new MultiCoreIndexer([core], {
        batch: async () => {
          throw new Error('batch failed')
        },
        storage: mkdtempSync(join(tmpdir(), 'mci-index-')),
      })
      const timeout = setTimeout(() => {
        console.log('close-hung')
        process.exit(1)
      }, 8000)
      // The indexer closes itself when the error fires
      while (indexer.state.current === 'indexing' || indexer.state.current === 'idle') {
        await new Promise((res) => setTimeout(res, 10))
      }
      await indexer.close()
      clearTimeout(timeout)
      console.log('close-resolved')
      await core.close()
      process.exit(0)
    }
    main()
  `
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script],
    {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 20_000,
    },
  )
  assert.match(
    result.stdout,
    /uncaught:BATCH_ERROR:batch failed/,
    'the batch error is thrown as an uncaught exception',
  )
  assert.match(result.stdout, /close-resolved/, 'close() still resolves')
})

test('A core that fails to open is emitted as a HYPERCORE_ERROR', async () => {
  const core = await create()
  const updateError = new Error('update failed')
  // @ts-expect-error - patching for the test
  core.update = () => Promise.reject(updateError)
  const indexer = new MultiCoreIndexer([core], {
    batch: async () => {},
    storage: createTempDir(),
  })
  const [err] = await once(indexer, 'error')
  assert.equal(err.code, 'HYPERCORE_ERROR')
  assert.equal(err.cause, updateError)
  await indexer.close()
})

test('A core that fails to become ready is emitted as a HYPERCORE_ERROR', async () => {
  const core = trackCore(new Hypercore(createTempDir()))
  const readyError = new Error('ready failed')
  core.ready = () => Promise.reject(readyError)
  const indexer = new MultiCoreIndexer([core], {
    batch: async () => {},
    storage: createTempDir(),
  })
  const [err] = await once(indexer, 'error')
  assert.equal(err.code, 'HYPERCORE_ERROR')
  assert.equal(err.cause, readyError)
  await indexer.close()
  assert.equal(indexer.state.current, 'closed')
})

test('Storage that fails to open is emitted as a STORAGE_ERROR', async () => {
  const core = await create()
  const storageError = new Error('createStorage failed')
  const indexer = new MultiCoreIndexer([core], {
    batch: async () => {},
    storage: () => {
      throw storageError
    },
  })
  const [err] = await once(indexer, 'error')
  assert.equal(err.code, 'STORAGE_ERROR')
  assert.equal(err.cause, storageError)
  await indexer.close()
})

test('unlink() rejects with STORAGE_ERROR when storage fails', async () => {
  const core = await create()
  const storageError = new Error('unlink failed')
  const indexer = new MultiCoreIndexer([core], {
    batch: async () => {},
    storage: () => {
      const storage = new ram()
      // @ts-expect-error - patching the internal unlink method to fail
      storage._unlink = (req) => req.callback(storageError)
      return storage
    },
  })
  await indexer.idle()
  await indexer.close()
  await assert.rejects(() => indexer.unlink(), {
    code: 'STORAGE_ERROR',
    cause: storageError,
  })
})

test('unlink() rejects with STORAGE_ERROR when storage cannot be created', async () => {
  const core = trackCore(new Hypercore(createTempDir()))
  const storageError = new Error('createStorage failed')
  const indexer = new MultiCoreIndexer([core], {
    batch: async () => {},
    storage: () => {
      throw storageError
    },
  })
  // Closed before the core opens, so storage is first created by unlink()
  await indexer.close()
  await assert.rejects(() => indexer.unlink(), {
    code: 'STORAGE_ERROR',
    cause: storageError,
  })
})

test('Blocks downloaded while a batch is in flight are each indexed once', async () => {
  // Enough that reads stall on the held batch while downloads queue up
  const blockCount = 1000
  const a = await create()
  await a.append(generateFixture(0, blockCount))
  const b = await create(a.key)
  replicate(a, b)

  /** @type {Map<number, number>} */
  const seen = new Map()
  const firstBatchStarted = pDefer()
  const gate = pDefer()
  const indexer = new MultiCoreIndexer([b], {
    batch: async (data) => {
      for (const { index } of data) seen.set(index, (seen.get(index) || 0) + 1)
      firstBatchStarted.resolve()
      await gate.promise
    },
    storage: createTempDir(),
  })
  await b.download({ start: 0, end: 1 }).downloaded()
  await firstBatchStarted.promise
  await b.download({ start: 1, end: blockCount }).downloaded()
  gate.resolve()
  await indexer.idle()

  assert.equal(seen.size, blockCount, 'every downloaded block is indexed')
  assert.ok(
    [...seen.values()].every((count) => count === 1),
    'no block is indexed more than once',
  )
  await indexer.close()
})

test('Blocks appended and downloaded while idle are each indexed once', async () => {
  const a = await create()
  const first = await generateFixtures([a], 50)
  const b = await create(a.key)
  replicate(a, b)
  await b.update({ wait: true })
  await b.download({ start: 0, end: 50 }).downloaded()

  /** @type {Entry[]} */
  const entries = []
  const indexer = new MultiCoreIndexer([b], {
    batch: async (data) => {
      entries.push(...data)
    },
    storage: createTempDir(),
  })
  await indexer.idle()

  // With a live download, each new block is both an append and a download
  const range = b.download({ start: 50, end: -1 })
  const allDownloaded = pDefer()
  let downloads = 0
  b.on('download', () => {
    if (++downloads === 50) allDownloaded.resolve()
  })
  const second = await generateFixtures([a], 50)
  await allDownloaded.promise
  await indexer.idle()
  range.destroy()

  assertSameEntries(entries, [...first, ...second])
  await indexer.close()
})

test('Cleared blocks are skipped', async () => {
  // More than one read batch (32), so whole read batches are empty
  const blockCount = 200
  const core = await create()
  await core.append(generateFixture(0, blockCount))
  await core.clear(0, 100)

  /** @type {number[]} */
  const indexes = []
  const indexer = new MultiCoreIndexer([core], {
    batch: async (data) => {
      indexes.push(...data.map((entry) => entry.index))
    },
    storage: createTempDir(),
  })
  await indexer.idle()
  assert.deepEqual(
    indexes,
    Array.from({ length: 100 }, (_, i) => i + 100),
    'only blocks that still exist are indexed, in order',
  )
  assert.equal(indexer.state.remaining, 0)
  await indexer.close()
})

for (const { valueEncoding, blocks } of [
  { valueEncoding: 'utf-8', blocks: ['one', 'two', 'thrée'] },
  { valueEncoding: 'json', blocks: [{ a: 1 }, ['b', null], 'c', 4] },
]) {
  test(`Blocks are decoded with the core's ${valueEncoding} encoding`, async () => {
    const core = await create({ valueEncoding })
    await core.append(blocks)
    /** @type {unknown[]} */
    const received = []
    const indexer = new MultiCoreIndexer([core], {
      batch: async (data) => {
        received.push(...data.map((entry) => entry.block))
      },
      storage: createTempDir(),
    })
    await indexer.idle()
    assert.deepEqual(received, blocks)
    await indexer.close()
  })
}

test('Blocks of an encrypted core are decrypted', async () => {
  const core = await create({ encryption: { key: Buffer.alloc(32, 1) } })
  const blocks = generateFixture(0, 10)
  await core.append(blocks)
  /** @type {Buffer[]} */
  const received = []
  const indexer = new MultiCoreIndexer([core], {
    batch: async (data) => {
      received.push(...data.map((entry) => entry.block))
    },
    storage: createTempDir(),
  })
  await indexer.idle()
  assert.deepEqual(received, blocks)
  await indexer.close()
})

test('Indexes many small cores', async () => {
  const cores = await createMultiple(50)
  const expected = await generateFixtures(cores, 5)
  /** @type {Entry[]} */
  const entries = []
  const indexer = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    storage: createTempDir(),
  })
  await indexer.idle()
  assertSameEntries(entries, expected)
  await indexer.close()
})

/**
 * Replace `performance.now()` with a clock that only moves when advanced, so
 * that measured rates do not depend on how fast the test machine is.
 *
 * @param {import('node:test').TestContext} t
 */
function mockClock(t) {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  return {
    /** @param {number} ms */
    advance(ms) {
      now += ms
    },
  }
}
