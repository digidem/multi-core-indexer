// @ts-check
// The indexer with index state in SQLite, through the shipped helper, next to
// a consumer that indexes into the same database, as @comapeo/core would.
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import path from 'node:path'
import Database from 'better-sqlite3'
import MultiCoreIndexer from '../index.js'
import { createSqliteStateStore } from 'multi-core-indexer/sqlite.js'
import {
  closeCreatedCores,
  createMultiple,
  createTempDir,
  generateFixtures,
} from './helpers/index.js'

/** @typedef {import('../lib/types.js').Entry<'binary'>} Entry */

test.afterEach(() => closeCreatedCores())

/** @param {string} file */
function openDb(file) {
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.exec(`CREATE TABLE IF NOT EXISTS docs (
    id TEXT PRIMARY KEY,
    deliveries INTEGER NOT NULL
  )`)
  const upsert = db.prepare(`INSERT INTO docs (id, deliveries) VALUES (?, 1)
    ON CONFLICT (id) DO UPDATE SET deliveries = deliveries + 1`)
  /** Index entries, in one transaction */
  const index = db.transaction(
    /**
     * @param {Entry[]} entries
     * @param {() => void} [beforeCommit]
     */
    (entries, beforeCommit) => {
      for (const { key, index } of entries) {
        upsert.run(`${key.toString('hex')}@${index}`)
      }
      beforeCommit?.()
    },
  )
  /** @returns {number[]} how many times each entry was delivered */
  const deliveries = () =>
    /** @type {Array<{ deliveries: number }>} */ (
      db.prepare('SELECT deliveries FROM docs').all()
    ).map((row) => row.deliveries)
  return { db, stateStore: createSqliteStateStore(db), index, deliveries }
}

test('Index state survives a restart', async () => {
  const cores = await createMultiple(3)
  const expected = await generateFixtures(cores, 500)
  const file = path.join(createTempDir(), 'project.db')

  for (let run = 0; run < 2; run++) {
    const { db, stateStore, index, deliveries } = openDb(file)
    const indexer = new MultiCoreIndexer(cores, {
      batch: async (entries) => index(entries),
      stateStore,
    })
    await indexer.idle()
    await indexer.close()
    assert.equal(deliveries().length, expected.length)
    assert.ok(
      deliveries().every((n) => n === 1),
      `run ${run}: nothing delivered twice`,
    )
    db.close()
  }
})

test('A batch that rolls back is delivered again, and only once', async () => {
  const cores = await createMultiple(3)
  const expected = await generateFixtures(cores, 500)
  const file = path.join(createTempDir(), 'project.db')

  const first = openDb(file)
  let batches = 0
  const indexer1 = new MultiCoreIndexer(cores, {
    batch: async (entries) =>
      first.index(entries, () => {
        // The app dies mid-transaction on the fifth batch
        if (++batches === 5) throw new Error('Killed')
      }),
    stateStore: first.stateStore,
  })
  const [err] = await once(indexer1, 'error')
  assert.equal(err.code, 'BATCH_ERROR', 'test setup: the batch failed')
  await indexer1.close()
  first.db.close()

  const second = openDb(file)
  const indexer2 = new MultiCoreIndexer(cores, {
    batch: async (entries) => second.index(entries),
    stateStore: second.stateStore,
  })
  await indexer2.idle()
  await indexer2.close()
  const deliveries = second.deliveries()
  assert.equal(deliveries.length, expected.length, 'every entry indexed')
  assert.ok(
    deliveries.every((n) => n === 1),
    'none indexed twice',
  )
  second.db.close()
})

test('A batch whose state was not written is delivered again (at-least-once)', async () => {
  const cores = await createMultiple(3)
  const expected = await generateFixtures(cores, 500)
  const file = path.join(createTempDir(), 'project.db')

  const first = openDb(file)
  let writes = 0
  /** @type {Entry[]} */
  let lastBatch = []
  const indexer1 = new MultiCoreIndexer(cores, {
    batch: async (entries) => {
      first.index(entries)
      lastBatch = entries
    },
    stateStore: {
      ...first.stateStore,
      write(rows) {
        // The app dies between committing the batch and writing its state
        if (++writes === 5) throw new Error('Killed')
        first.stateStore.write(rows)
      },
    },
  })
  const [err] = await once(indexer1, 'error')
  assert.equal(err.code, 'STORAGE_ERROR', 'test setup: the write failed')
  await indexer1.close()
  first.db.close()

  const second = openDb(file)
  const indexer2 = new MultiCoreIndexer(cores, {
    batch: async (entries) => second.index(entries),
    stateStore: second.stateStore,
  })
  await indexer2.idle()
  await indexer2.close()
  const deliveries = second.deliveries()
  assert.equal(deliveries.length, expected.length, 'every entry indexed')
  assert.equal(
    deliveries.filter((n) => n === 2).length,
    lastBatch.length,
    'only the batch whose state was lost is delivered twice',
  )
  second.db.close()
})

test('deleteAll() in the same transaction as wiping the index re-indexes', async () => {
  const cores = await createMultiple(2)
  const expected = await generateFixtures(cores, 50)
  const file = path.join(createTempDir(), 'project.db')
  const { db, stateStore, index, deliveries } = openDb(file)

  const indexer1 = new MultiCoreIndexer(cores, {
    batch: async (entries) => index(entries),
    stateStore,
  })
  await indexer1.idle()
  await indexer1.close()

  // What a schema migration would do, instead of passing `reindex: true`
  db.transaction(() => {
    db.exec('DELETE FROM docs')
    stateStore.deleteAll()
  })()

  const indexer2 = new MultiCoreIndexer(cores, {
    batch: async (entries) => index(entries),
    stateStore,
  })
  await indexer2.idle()
  await indexer2.close()
  assert.equal(deliveries().length, expected.length)
  assert.ok(deliveries().every((n) => n === 1))
  db.close()
})

test('reindex and unlink() delete state through the SQLite store', async () => {
  const cores = await createMultiple(2)
  await generateFixtures(cores, 10)
  const db = new Database(':memory:')
  const stateStore = createSqliteStateStore(db, { tableName: 'my_state' })
  const count = () =>
    /** @type {{ n: number }} */ (
      db.prepare('SELECT count(*) AS n FROM my_state').get()
    ).n

  const indexer1 = new MultiCoreIndexer(cores, {
    batch: async () => {},
    stateStore,
  })
  await indexer1.idle()
  await indexer1.close()
  assert.equal(count(), 2, 'one page per core')

  /** @type {Entry[]} */
  const entries = []
  const indexer2 = new MultiCoreIndexer(cores, {
    batch: async (data) => {
      entries.push(...data)
    },
    stateStore,
    reindex: true,
  })
  await indexer2.idle()
  await indexer2.close()
  assert.equal(entries.length, 20, 'reindexed')

  await indexer2.unlink()
  assert.equal(count(), 0)
  db.close()
})

test('createSqliteStateStore rejects table names that are not identifiers', () => {
  const db = new Database(':memory:')
  assert.throws(
    () => createSqliteStateStore(db, { tableName: 'state; DROP TABLE docs' }),
    TypeError,
  )
  db.close()
})
