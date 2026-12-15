# multi-core-indexer

[![Test](https://github.com/digidem/multi-core-indexer/actions/workflows/test.yml/badge.svg)](https://github.com/digidem/multi-core-indexer/actions/workflows/test.yml)
[![codecov](https://codecov.io/gh/digidem/multi-core-indexer/graph/badge.svg)](https://codecov.io/gh/digidem/multi-core-indexer)
[![Npm package version](https://img.shields.io/npm/v/multi-core-indexer)](https://npmjs.com/package/multi-core-indexer)

Index one or more [hypercores](https://github.com/holepunchto/hypercore)

You can use this module to index one or more hypercores. The `batch()` function
will be called with every downloaded entry in the hypercore(s), and will be
called as new entries are downloaded or appended. The index state is persisted,
so indexing will continue where it left off between restarts.

This module is useful if you want to create an index of items in multiple
[Hypercores](https://github.com/holepunchto/hypercore). There is no
guarantee of ordering, so the indexer needs to be able to index unordered data.
Sparse hypercores are supported, and undownloaded entries in the hypercore will
be indexed when they are downloaded.

Index state is kept in a store you pass in. The module ships one for SQLite,
so the state can live in the same database as your index.

Hypercores are treated as append-only: if a hypercore is truncated, blocks
appended in place of the removed ones are not indexed.

## Table of Contents

- [Install](#install)
- [Usage](#usage)
- [API](#api)
- [Errors](#errors)
- [Maintainers](#maintainers)
- [Contributing](#contributing)
- [License](#license)

## Install

```bash
npm install multi-core-indexer
```

Requires Node 24 or later and Hypercore 11, which is a peer dependency.

This is an [ES module](https://nodejs.org/api/esm.html). CommonJS consumers can
`require()` it, but get the module namespace, so the indexer is at
`require('multi-core-indexer').default`.

## Usage

```js
import Hypercore from 'hypercore'
import Database from 'better-sqlite3'
import MultiCoreIndexer from 'multi-core-indexer'
import { createSqliteStateStore } from 'multi-core-indexer/sqlite.js'

const db = new Database('./index.db')
db.pragma('journal_mode = WAL')
db.exec('CREATE TABLE IF NOT EXISTS blocks (key BLOB, idx INTEGER, block BLOB)')
const insertBlock = db.prepare('INSERT INTO blocks VALUES (?, ?, ?)')

const batch = db.transaction((entries) => {
  for (const { key, index, block } of entries) {
    insertBlock.run(key, index, block)
  }
})

const cores = [new Hypercore('./core1'), new Hypercore('./core2')]

const indexer = new MultiCoreIndexer(cores, {
  batch: async (entries) => batch(entries),
  stateStore: createSqliteStateStore(db),
})

await indexer.idle()
```

## API

### const indexer = new MultiCoreIndexer(cores, opts)

### cores

_Required_\
Type: `Array<Hypercore>`

An array of [Hypercores](https://github.com/holepunchto/hypercore)
to index. All Hypercores must share the same value encoding (`binary`, `utf-8`
or `json`).

### opts

_Required_\
Type: `object`

#### opts.batch

_Required_\
Type: `(entries: Array<{ key: Buffer, block: Buffer | string | Json, index: number }>) => Promise<void>`

Called with an array of entries as they are read from the hypercores. The next
batch will not be called until `batch()` resolves, and its index state has been
written. Entries will be queued (and batched) as fast as they can be read, up
to `opts.maxBatch`. `block` is the block of data from the hypercore, `key` is
the public key where the `block` is from, and `index` is the index of the
`block` within the hypercore.

**Note:** Delivery to `batch` is at-least-once: entries in a batch that
finished, but whose index state was not written (because the process was
killed in between, or the write failed), are delivered again on the next
start. `batch` must therefore be idempotent. If `batch` rejects, the indexer
emits an `'error'` event and closes itself (see `indexer.on('error', handler)`
below), and its entries are not marked as indexed.

#### opts.stateStore

_Required_\
Type: `{ read(discoveryKey: Buffer): Iterable<{ page: number, bits: Buffer }> | Promise<…>, write(rows: Array<{ discoveryKey: Buffer, page: number, bits: Buffer }>): void | Promise<void>, delete(discoveryKey: Buffer): void | Promise<void> }`

Where the index state of each hypercore (a bitfield of the blocks that have
been indexed) is kept, in pages of 32,768 blocks. `read` returns every page
saved for a hypercore, none if it has never been indexed. `write` saves pages,
replacing any saved page with the same `discoveryKey` and `page`. `delete`
removes every page of a hypercore, for `opts.reindex` and `indexer.unlink()`.
A page's bits are 1024 32-bit words in the platform's byte order: 4096 bytes.

The indexer calls `write` with the pages that changed after each call to
`batch` resolves, so the state survives the process being killed. The write
follows the `idle` event rather than preceding it, and is awaited before the
next batch.

#### createSqliteStateStore(db, opts)

```js
import { createSqliteStateStore } from 'multi-core-indexer/sqlite.js'
```

A state store in a SQLite database: a
[better-sqlite3](https://github.com/WiseLibs/better-sqlite3) `Database`, or
anything with the same `exec`, `prepare` and `transaction` methods. It creates
its table if it does not exist, named `opts.tableName` (default
`multi_core_indexer_state`). Each `write` is its own transaction; in WAL mode,
transactions on one connection become durable in order, so a batch's state is
never saved without what `batch` wrote before it.

It also has `deleteAll()`, which is synchronous, so that wiping your index and
its state can be one transaction:

```js
db.transaction(() => {
  db.exec('DELETE FROM blocks')
  stateStore.deleteAll()
})()
```

#### opts.reindex

_Optional_\
Type: `boolean`

If `true`, the cores, and any new ones that are added, will be reindexed from
scratch: their state is deleted from `opts.stateStore` when they are opened.
To wipe an index and its state together, use `deleteAll()` on the SQLite store
instead.

#### opts.maxBatch

_Optional_\
Type: `number`

The maximum number of entries passed to each call to `batch`. Defaults to `100`.

### indexer.state

Type: `IndexState: { current: 'idle' | 'indexing' | 'closing' | 'closed', remaining: number, entriesPerSecond: number }`

A getter that returns the current `IndexState`, the same as the value emitted by the `index-state` event. This getter is useful for checking the state of the indexer before it has emitted any events.

### indexer.addCore(core)

#### core

_Required_\
Type: `Hypercore`

Add a hypercore to the indexer. Must have the same value encoding as other
hypercores already in the indexer. Adding a hypercore that is already in
the indexer does nothing. Add only one session of each hypercore: a second
session is a different object, and every block would be delivered twice.

Throws an error with code `INDEXER_CLOSED` if called after the indexer is
closed or has errored.

### indexer.idle()

Resolves when indexing state is `'idle'`.

Resolves if the indexer is cleanly closed before this resolves, and rejects
with the pipeline error if the indexer errors first. Rejects with an error
with code `INDEXER_CLOSED` if called after the indexer is closed or has
errored.

### indexer.close()

Stop the indexer. A batch in flight finishes first, and its index state is
written. This does not close the state store - it is up to the consumer to do
that.

No-op if called more than once: returns the same promise as the first call.
Also safe to call (and resolves) after the indexer has closed itself due to an
error.

### indexer.unlink()

Delete the index state of every hypercore from `opts.stateStore`.

This should only be called after `close()` has resolved, and rejects with an
error with code `INDEXER_NOT_CLOSED` if not.

### indexer.on('index-state', onState)

#### onState

_Required_\
Type: `(indexState: { current: 'idle' | 'indexing', remaining: number, entriesPerSecond: number }) => void`

Event listener for the current indexing state. `entriesPerSecond` is the current
average number of entries being processed per second. This is calculated as a
moving average with a decay factor of 5, weighted by the number of entries in
each batch. It is `0` until the first batch has been indexed, which means the
rate is not known yet. `remaining` is the number of entries remaining to index.
To estimate time remaining in seconds, use `remaining / entriesPerSecond` once
`entriesPerSecond` is greater than `0`. The average is chosen to recover quickly
from pauses, so the estimate can be too short when the time per entry varies a
lot between batches.

### indexer.on('indexing', handler)

#### handler

_Required_\
Type: `() => void`

Event listener for when the indexer re-starts indexing (e.g. when unindexed
blocks become available, either through an append or a download).

### indexer.on('idle', handler)

#### handler

_Required_\
Type: `() => void`

Event listener for when the indexer has completed indexing of available data.
**Note**: During sync this can be emitted before sync is complete because the
indexer has caught up with currently downloaded data, and the indexer will start
indexing again as new data is downloaded.

### indexer.on('error', handler)

#### handler

_Required_\
Type: `(err: Error) => void`

Emitted when the batch function rejects (`BATCH_ERROR`), a core read fails
(`HYPERCORE_ERROR`), or reading, writing or deleting index state fails
(`STORAGE_ERROR`) — see [Errors](#errors); the underlying error is available
as `err.cause`. Errors are not recoverable within the instance: the indexer
closes itself (pending `idle()` promises reject, `close()` still resolves),
and indexing can be resumed by creating a new indexer with the same state
store.
An exception thrown by one of your own event listeners (e.g. `'index-state'`)
will also surface here, unwrapped and without a `code`. As with any Node
`EventEmitter`, if no `'error'` listener is attached the error is thrown as
an uncaught exception.

## Errors

Every error created by this module is a subclass of `Error` with a stable,
machine-readable `code` property (created with
[custom-error-creator](https://github.com/digidem/custom-error-creator)).
Match on `error.code` rather than on the message, which may change between
versions. The error classes are also exported from
`multi-core-indexer/errors.js` for `instanceof` checks:

```js
import { BatchError } from 'multi-core-indexer/errors.js'

indexer.on('error', (err) => {
  if (err instanceof BatchError) {
    // err.cause is the error the batch function threw
  }
})
```

| Code                 | Message                                      | When                                                      |
| -------------------- | -------------------------------------------- | --------------------------------------------------------- |
| `INDEXER_CLOSED`     | Cannot {action} after closing                | `addCore()` or `idle()` called after the indexer closed   |
| `INDEXER_NOT_CLOSED` | Cannot unlink until fully closed             | `unlink()` called before `close()` has fully resolved     |
| `BATCH_ERROR`        | The batch function threw or rejected         | Your `batch` function threw or rejected                   |
| `HYPERCORE_ERROR`    | Error reading from a hypercore               | A hypercore failed to become ready or a block read failed |
| `STORAGE_ERROR`      | Error reading or writing index state storage | `opts.stateStore` failed to read, write or delete         |

`BATCH_ERROR`, `HYPERCORE_ERROR` and `STORAGE_ERROR` identify the source of an
error delivered via the `'error'` event (or, for `STORAGE_ERROR`, rejecting
`unlink()`): the underlying error is available unchanged as `error.cause`.

## Maintainers

[@digidem](https://github.com/digidem)

## Contributing

PRs accepted.

Small note: If editing the README, please conform to the
[standard-readme](https://github.com/RichardLitt/standard-readme) specification.

## License

MIT © 2022 Digital Democracy
