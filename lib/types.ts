import { ReadableEvents } from 'streamx'

export type IndexStateCurrent = 'idle' | 'indexing' | 'closing' | 'closed'

export interface IndexStreamEvents extends ReadableEvents {
  drained: []
  indexing: []
  /**
   * Emitted synchronously when the stream (or, for MultiCoreIndexStream, any
   * of its source streams) starts destroying. Unlike 'error' and 'close',
   * which only fire after teardown completes, this fires the moment
   * destruction is initiated.
   */
  destroying: []
}

export interface IndexState {
  current: IndexStateCurrent
  remaining: number
  entriesPerSecond: number
}

export interface IndexEvents {
  'index-state': (state: IndexState) => void
  indexing: () => void
  idle: () => void
  error: (err: Error) => void
}

export type ValueEncoding = 'binary' | 'utf-8' | 'json'

export interface Entry<T extends ValueEncoding = 'binary'> {
  index: number
  key: Buffer
  block: T extends 'binary' ? Buffer : T extends 'utf-8' ? string : JSONValue
}

export type JSONValue =
  | null
  | string
  | number
  | boolean
  | { [x: string]: JSONValue }
  | Array<JSONValue>

/** One page of a core's index state: 32,768 bits in 4096 bytes. */
export interface IndexStatePage {
  /** Page number: the page covers blocks `page * 32768` to `page * 32768 + 32767` */
  page: number
  /** Bit `n` set when block `page * 32768 + n` has been indexed */
  bits: Buffer
}

/** A page of index state for one core, as written to the state store */
export interface IndexStateRow extends IndexStatePage {
  discoveryKey: Buffer
}

/**
 * Where index state is kept. The indexer reads a core's pages when it starts
 * indexing it, and writes the pages that changed after each batch.
 */
export interface IndexStateStore {
  /** Every page saved for this core, in any order. None if never indexed. */
  read(
    discoveryKey: Buffer,
  ): Iterable<IndexStatePage> | Promise<Iterable<IndexStatePage>>
  /**
   * Save these pages, replacing any saved page with the same discovery key
   * and page number. Called after each batch, and awaited before the next.
   */
  write(rows: IndexStateRow[]): void | Promise<void>
  /** Remove every page saved for this core. */
  delete(discoveryKey: Buffer): void | Promise<void>
}

/** The parts of a better-sqlite3 `Database` that the SQLite state store uses */
export interface SqliteDatabase {
  exec(source: string): unknown
  prepare(source: string): SqliteStatement
  transaction<F extends (...args: never[]) => unknown>(fn: F): F
}

interface SqliteStatement {
  run(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}
