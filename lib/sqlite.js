// @ts-check

/** @typedef {import('./types.js').SqliteDatabase} SqliteDatabase */
/** @typedef {import('./types.js').IndexStateRow} IndexStateRow */
/** @typedef {import('./types.js').IndexStatePage} IndexStatePage */

const DEFAULT_TABLE_NAME = 'multi_core_indexer_state'

/**
 * An index state store in a SQLite database, for `opts.stateStore`. Takes a
 * better-sqlite3 `Database`, or anything with the same `exec`, `prepare` and
 * `transaction` methods, and creates its table if it does not exist.
 *
 * Each `write()` is its own transaction. In WAL mode, transactions on one
 * connection become durable in order, so the state for a batch is never saved
 * without what the batch function wrote before it.
 *
 * @param {SqliteDatabase} db
 * @param {object} [opts]
 * @param {string} [opts.tableName='multi_core_indexer_state']
 */
export function createSqliteStateStore(
  db,
  { tableName = DEFAULT_TABLE_NAME } = {},
) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableName)) {
    throw new TypeError(`Invalid table name: ${tableName}`)
  }
  db.exec(`CREATE TABLE IF NOT EXISTS ${tableName} (
    discoveryKey BLOB NOT NULL,
    page INTEGER NOT NULL,
    bits BLOB NOT NULL,
    PRIMARY KEY (discoveryKey, page)
  ) WITHOUT ROWID`)
  const selectStmt = db.prepare(
    `SELECT page, bits FROM ${tableName} WHERE discoveryKey = ?`,
  )
  const deleteStmt = db.prepare(
    `DELETE FROM ${tableName} WHERE discoveryKey = ?`,
  )
  const deleteAllStmt = db.prepare(`DELETE FROM ${tableName}`)
  const putStmt = db.prepare(
    `INSERT OR REPLACE INTO ${tableName} (discoveryKey, page, bits) VALUES (?, ?, ?)`,
  )
  const writeTx = db.transaction(
    /** @param {IndexStateRow[]} rows */
    (rows) => {
      for (const { discoveryKey, page, bits } of rows) {
        putStmt.run(discoveryKey, page, bits)
      }
    },
  )

  return {
    /**
     * @param {Buffer} discoveryKey
     * @returns {IndexStatePage[]}
     */
    read(discoveryKey) {
      return /** @type {IndexStatePage[]} */ (selectStmt.all(discoveryKey))
    },
    /** @param {IndexStateRow[]} rows */
    write(rows) {
      writeTx(rows)
    },
    /** @param {Buffer} discoveryKey */
    delete(discoveryKey) {
      deleteStmt.run(discoveryKey)
    },
    /**
     * Delete the index state of every core, so that everything is indexed
     * again. Synchronous, so it can run in the same transaction as wiping
     * the tables that were indexed into.
     */
    deleteAll() {
      deleteAllStmt.run()
    },
  }
}
