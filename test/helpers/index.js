// @ts-check

import assert from 'node:assert/strict'
import Hypercore from 'hypercore'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const BLOCK_LENGTH = Buffer.from('block000000').byteLength

/** @typedef {import('../../lib/types.js').Entry<'binary'>} Entry */
/** @typedef {import('node:events').EventEmitter} EventEmitter */

/** @type {string[]} */
const tempDirs = []

// Hypercore 11 requires real disk storage (RocksDB), so tests create
// temporary directories which are cleaned up when the test process exits.
process.on('exit', () => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors
    }
  }
})

/**
 * Create a temporary directory for core or index storage, removed on process
 * exit.
 *
 * @returns {string}
 */
export function createTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-core-indexer-'))
  tempDirs.push(dir)
  return dir
}

/**
 *
 * @param {Hypercore} a
 * @param {Hypercore} b
 * @returns
 */
export function replicate(a, b) {
  const s1 = a.replicate(true, { keepAlive: false })
  const s2 = b.replicate(false, { keepAlive: false })
  s1.on('error', (err) =>
    console.log(`replication stream error (initiator): ${err}`),
  )
  s2.on('error', (err) =>
    console.log(`replication stream error (responder): ${err}`),
  )
  s1.pipe(s2).pipe(s1)
  return [s1, s2]
}

/** @type {Hypercore[]} */
const createdCores = []

/**
 * Track a core so that it is closed by closeCreatedCores()
 *
 * @template {Hypercore} T
 * @param {T} core
 * @returns {T}
 */
export function trackCore(core) {
  createdCores.push(core)
  return core
}

/**
 * Close all cores created via create() or trackCore(). Call this from a
 * test.afterEach() hook: cores are backed by RocksDB storage, so leaving them
 * open between tests leaks native resources and slows later tests.
 */
export async function closeCreatedCores() {
  const closing = createdCores.splice(0, createdCores.length)
  await Promise.all(closing.map((core) => core.close().catch(noop)))
}

function noop() {}

/** @param {any} args */
export async function create(...args) {
  const core = trackCore(new Hypercore(createTempDir(), ...args))
  await core.ready()
  return core
}

/**
 *
 * @param {number} start
 * @param {number} end
 * @returns {Buffer[]}
 */
export function generateFixture(start, end) {
  const blocks = []
  for (let i = start; i < end; i++) {
    blocks.push(
      Buffer.from(
        `block${i.toString().padStart(BLOCK_LENGTH - 'block'.length, '0')}`,
      ),
    )
  }
  return blocks
}

/**
 *
 * @param {Hypercore[]} cores
 * @param {number} count
 * @returns {Promise<Entry[]>}
 */
export async function generateFixtures(cores, count) {
  /** @type {Entry[]} */
  const entries = []
  for (const core of cores) {
    const offset = core.length
    const blocks = generateFixture(offset, offset + count)
    await core.append(blocks)
    entries.push.apply(entries, blocksToExpected(blocks, core.key, offset))
  }
  return entries
}

// How long a stream must remain drained/idle before we consider it done.
// Needs to comfortably cover the latency of disk (RocksDB) reads and writes,
// which can leave the stream drained for longer than this between events.
const QUIET_WINDOW_MS = 100

/**
 * The index stream can become momentarily drained between reads and
 * appends/downloads of new data. This throttle drained will resolve only when
 * the stream has remained drained for > QUIET_WINDOW_MS
 * @param {EventEmitter} emitter
 * @returns {Promise<void>}
 */
export function throttledDrain(emitter) {
  return throttledStreamEvent(emitter, 'drained')
}

/**
 * @param {EventEmitter} emitter
 * @param {string} eventName
 * @returns {Promise<void>}
 */
function throttledStreamEvent(emitter, eventName) {
  return new Promise((resolve) => {
    /** @type {ReturnType<setTimeout>} */
    let timeoutId

    function onEvent() {
      clearTimeout(timeoutId)
      timeoutId = setTimeout(() => {
        emitter.off(eventName, onEvent)
        emitter.off('indexing', onIndexing)
        resolve()
      }, QUIET_WINDOW_MS)
    }

    emitter.on(eventName, onEvent)
    emitter.on('indexing', onIndexing)
    // The event may already have fired before the listener was attached
    if ('drained' in emitter && emitter.drained) onEvent()
    function onIndexing() {
      clearTimeout(timeoutId)
    }
  })
}

/**
 *
 * @param {Entry} a
 * @param {Entry} b
 * @returns number
 */
function sort(a, b) {
  const aKey = a.key.toString('hex') + a.block.toString()
  const bKey = b.key.toString('hex') + b.block.toString()
  return aKey < bKey ? -1 : aKey > bKey ? 1 : 0
}

/**
 * Assert that two lists have the same entries, in any order. Reports only the
 * first difference: assert.deepEqual() uses gigabytes of memory to diff
 * thousands of entries.
 *
 * @param {Entry[]} actual
 * @param {Entry[]} expected
 * @param {string} [message]
 */
export function assertSameEntries(actual, expected, message = 'same entries') {
  assert.equal(actual.length, expected.length, `${message}: number of entries`)
  const sortedExpected = expected.toSorted(sort)
  for (const [i, entry] of actual.toSorted(sort).entries()) {
    if (isDeepStrictEqual(entry, sortedExpected[i])) continue
    assert.deepEqual(entry, sortedExpected[i], message)
  }
}

/**
 *
 * @param {Buffer[]} blocks
 * @param {Buffer} key
 * @returns
 */
export function blocksToExpected(blocks, key, offset = 0) {
  return blocks.map((block, i) => ({
    key,
    block,
    index: i + offset,
  }))
}

/**
 * @param {number} n
 * @returns {Promise<import('hypercore')[]>}
 */
export async function createMultiple(n) {
  const cores = []
  for (let i = 0; i < n; i++) {
    cores.push(await create())
  }
  return cores
}

/**
 * @typedef {import('../../lib/types.js').IndexStateStore & {
 *   write: (rows: import('../../lib/types.js').IndexStateRow[]) => void,
 *   pages: Map<string, Map<number, Buffer>>,
 * }} TestStateStore
 */

/**
 * An in-memory index state store. A test's batch function calls `write()`
 * with the rows it is given, standing in for a consumer that writes them in
 * its database transaction.
 *
 * @returns {TestStateStore}
 */
export function createStateStore() {
  /** @type {Map<string, Map<number, Buffer>>} */
  const pages = new Map()
  return {
    pages,
    read(discoveryKey) {
      const core = pages.get(discoveryKey.toString('hex'))
      return Array.from(core ?? [], ([page, bits]) => ({ page, bits }))
    },
    delete(discoveryKey) {
      pages.delete(discoveryKey.toString('hex'))
    },
    write(rows) {
      for (const { discoveryKey, page, bits } of rows) {
        const id = discoveryKey.toString('hex')
        let core = pages.get(id)
        if (!core) pages.set(id, (core = new Map()))
        core.set(page, Buffer.from(bits))
      }
    },
  }
}
