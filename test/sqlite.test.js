// @ts-check
// The indexer with a consumer that keeps index state in SQLite, in the same
// transaction as the indexed entries, as @comapeo/core would.
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import path from 'node:path'
import Database from 'better-sqlite3'
import MultiCoreIndexer from '../index.js'
import {
  closeCreatedCores,
  createMultiple,
  createTempDir,
  generateFixtures,
} from './helpers/index.js'
import { createSqliteStateStore } from './helpers/sqlite.js'

/** @typedef {import('../lib/types.js').Entry<'binary'>} Entry */
/** @typedef {import('../lib/types.js').IndexStateRow} IndexStateRow */

test.afterEach(() => closeCreatedCores())

/** @param {string} file */
function openDb(file) {
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.exec(`CREATE TABLE IF NOT EXISTS docs (
    id TEXT PRIMARY KEY,
    deliveries INTEGER NOT NULL
  )`)
  const stateStore = createSqliteStateStore(db)
  const upsert = db.prepare(`INSERT INTO docs (id, deliveries) VALUES (?, 1)
    ON CONFLICT (id) DO UPDATE SET deliveries = deliveries + 1`)
  /**
   * @param {Entry[]} entries
   * @param {IndexStateRow[]} indexState
   * @param {() => void} [beforeCommit]
   */
  const write = db.transaction((entries, indexState, beforeCommit) => {
    for (const { key, index } of entries) {
      upsert.run(`${key.toString('hex')}@${index}`)
    }
    stateStore.write(indexState)
    beforeCommit?.()
  })
  const deliveries = () =>
    /** @type {Array<{ deliveries: number }>} */ (
      db.prepare('SELECT deliveries FROM docs').all()
    ).map((row) => row.deliveries)
  return { db, stateStore, write, deliveries }
}

test('Entries are delivered exactly once across a failed batch and a restart', async () => {
  const cores = await createMultiple(3)
  const expected = await generateFixtures(cores, 500)
  const file = path.join(createTempDir(), 'project.db')

  const first = openDb(file)
  let batches = 0
  const indexer1 = new MultiCoreIndexer(cores, {
    batch: async (entries, indexState) => {
      first.write(entries, indexState, () => {
        // The app dies mid-transaction on the fifth batch: SQLite rolls back
        // both the entries and their index state
        if (++batches === 5) throw new Error('Killed')
      })
    },
    stateStore: first.stateStore,
  })
  const [err] = await once(indexer1, 'error')
  assert.equal(err.code, 'BATCH_ERROR', 'test setup: the batch failed')
  await indexer1.close()
  const committed = first.deliveries().length
  assert.ok(
    committed > 0 && committed < expected.length,
    'test setup: some batches committed, and not all',
  )
  first.db.close()

  const second = openDb(file)
  const indexer2 = new MultiCoreIndexer(cores, {
    batch: async (entries, indexState) => second.write(entries, indexState),
    stateStore: second.stateStore,
  })
  await indexer2.idle()
  await indexer2.close()

  const deliveries = second.deliveries()
  assert.equal(deliveries.length, expected.length, 'every entry indexed')
  assert.ok(
    deliveries.every((n) => n === 1),
    'and no entry was delivered twice',
  )
  second.db.close()
})

test('Deleting the indexed tables and their state re-indexes', async () => {
  const cores = await createMultiple(2)
  const expected = await generateFixtures(cores, 50)
  const file = path.join(createTempDir(), 'project.db')
  const { db, stateStore, write, deliveries } = openDb(file)

  const indexer1 = new MultiCoreIndexer(cores, {
    batch: async (entries, indexState) => write(entries, indexState),
    stateStore,
  })
  await indexer1.idle()
  await indexer1.close()

  // What a schema migration would do, instead of passing `reindex: true`
  db.exec('DELETE FROM docs; DELETE FROM index_state')

  const indexer2 = new MultiCoreIndexer(cores, {
    batch: async (entries, indexState) => write(entries, indexState),
    stateStore,
  })
  await indexer2.idle()
  await indexer2.close()
  assert.equal(deliveries().length, expected.length)
  assert.ok(deliveries().every((n) => n === 1))
  db.close()
})
