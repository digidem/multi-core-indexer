// @ts-check
// Time to index a set of cores shaped like a CoMapeo project: many small
// cores and a few large ones, on disk. Reports a first run (nothing indexed),
// and a restart (everything already indexed). Index state is kept in SQLite,
// written in one transaction per batch as a consumer would.
//
//   node benchmarks/multi-core-indexer.js
//   SMALL=500 LARGE=5 LARGE_LEN=20000 node benchmarks/multi-core-indexer.js
import Hypercore from 'hypercore'
import Database from 'better-sqlite3'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import MultiCoreIndexer from '../index.js'
import { createTempDir } from '../test/helpers/index.js'
import { createSqliteStateStore } from '../test/helpers/sqlite.js'

const SMALL = Number(process.env.SMALL ?? 90)
const SMALL_LEN = Number(process.env.SMALL_LEN ?? 20)
const LARGE = Number(process.env.LARGE ?? 10)
const LARGE_LEN = Number(process.env.LARGE_LEN ?? 5000)
const BLOCK_BYTES = Number(process.env.BLOCK_BYTES ?? 300)
const MAX_BATCH = Number(process.env.MAX_BATCH ?? 100)
const APPEND_CHUNK = 1000

/** @type {Hypercore[]} */
const cores = []
let total = 0
for (let i = 0; i < SMALL + LARGE; i++) {
  const core = new Hypercore(createTempDir())
  await core.ready()
  const length = i < SMALL ? SMALL_LEN : LARGE_LEN
  for (let start = 0; start < length; start += APPEND_CHUNK) {
    const count = Math.min(APPEND_CHUNK, length - start)
    await core.append(
      Array.from({ length: count }, (_, j) =>
        Buffer.alloc(BLOCK_BYTES, (start + j) % 251),
      ),
    )
  }
  total += length
  cores.push(core)
}

const db = new Database(path.join(createTempDir(), 'state.db'))
db.pragma('journal_mode = WAL')
const stateStore = createSqliteStateStore(db)
const writeState = db.transaction(stateStore.write)

/** @param {string} label */
async function run(label) {
  let entries = 0
  let batches = 0
  const start = performance.now()
  const indexer = new MultiCoreIndexer(cores, {
    stateStore,
    maxBatch: MAX_BATCH,
    batch: async (data, indexState) => {
      writeState(indexState)
      entries += data.length
      batches++
      // Yield like a real batch function would, without adding fixed latency
      await new Promise((resolve) => setImmediate(resolve))
    },
  })
  await indexer.idle()
  const ms = performance.now() - start
  await indexer.close()
  const rate = entries ? Math.round((entries / ms) * 1000) : 0
  console.log(
    `${label}: ${ms.toFixed(0)}ms, ${entries} entries in ${batches} batches (${rate}/s)`,
  )
}

console.log(`${cores.length} cores, ${total} blocks of ${BLOCK_BYTES} bytes`)
await run('first run')
await run('restart')
await Promise.all(cores.map((core) => core.close()))
db.close()
