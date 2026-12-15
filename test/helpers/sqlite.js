// @ts-check

/**
 * An index state store in a better-sqlite3 database: the shape a consumer
 * such as @comapeo/core would write. `write()` must be called inside the
 * transaction that writes the indexed entries.
 *
 * @param {import('better-sqlite3').Database} db
 */
export function createSqliteStateStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS index_state (
    discoveryKey BLOB NOT NULL,
    page INTEGER NOT NULL,
    bits BLOB NOT NULL,
    PRIMARY KEY (discoveryKey, page)
  ) WITHOUT ROWID`)
  const select = db.prepare(
    'SELECT page, bits FROM index_state WHERE discoveryKey = ?',
  )
  const remove = db.prepare('DELETE FROM index_state WHERE discoveryKey = ?')
  const put = db.prepare(
    'INSERT OR REPLACE INTO index_state (discoveryKey, page, bits) VALUES (?, ?, ?)',
  )
  return {
    /** @param {Buffer} discoveryKey */
    read(discoveryKey) {
      return /** @type {Array<{ page: number, bits: Buffer }>} */ (
        select.all(discoveryKey)
      )
    },
    /** @param {Buffer} discoveryKey */
    delete(discoveryKey) {
      remove.run(discoveryKey)
    },
    /** @param {import('../../lib/types.js').IndexStateRow[]} rows */
    write(rows) {
      for (const { discoveryKey, page, bits } of rows) {
        put.run(discoveryKey, page, bits)
      }
    },
  }
}
