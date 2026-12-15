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

The indexer does not write index state itself. It hands `batch()` the state
rows that record each batch as indexed, for you to write in the same
transaction as the entries, and reads them back through `opts.stateStore`.
Written that way, every entry is delivered exactly once, even if the process
is killed mid-batch.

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

const db = new Database('./index.db')
db.exec(`
  CREATE TABLE IF NOT EXISTS blocks (key BLOB, idx INTEGER, block BLOB);
  CREATE TABLE IF NOT EXISTS index_state (
    discoveryKey BLOB NOT NULL,
    page INTEGER NOT NULL,
    bits BLOB NOT NULL,
    PRIMARY KEY (discoveryKey, page)
  ) WITHOUT ROWID;
`)
const insertBlock = db.prepare('INSERT INTO blocks VALUES (?, ?, ?)')
const putState = db.prepare(
  'INSERT OR REPLACE INTO index_state VALUES (?, ?, ?)',
)

const stateStore = {
  read: (discoveryKey) =>
    db
      .prepare('SELECT page, bits FROM index_state WHERE discoveryKey = ?')
      .all(discoveryKey),
  delete: (discoveryKey) =>
    db
      .prepare('DELETE FROM index_state WHERE discoveryKey = ?')
      .run(discoveryKey),
}

// The entries and the state that records them as indexed, in one transaction
const write = db.transaction((entries, indexState) => {
  for (const { key, index, block } of entries)
    insertBlock.run(key, index, block)
  for (const { discoveryKey, page, bits } of indexState) {
    putState.run(discoveryKey, page, bits)
  }
})

const cores = [new Hypercore('./core1'), new Hypercore('./core2')]

const indexer = new MultiCoreIndexer(cores, {
  batch: async (entries, indexState) => write(entries, indexState),
  stateStore,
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
Type: `(entries: Array<{ key: Buffer, block: Buffer | string | Json, index: number }>, indexState: Array<{ discoveryKey: Buffer, page: number, bits: Buffer }>) => Promise<void>`

Called with an array of entries as they are read from the hypercores. The next
batch will not be called until `batch()` resolves. Entries will be queued (and
batched) as fast as they can be read, up to `opts.maxBatch`. `block` is the
block of data from the hypercore, `key` is the public key where the `block` is
from, and `index` is the index of the `block` within the hypercore.

`indexState` is the index state that records these entries as indexed: one
row per page of 32,768 blocks that the batch touches, holding the whole page.
Write every row, replacing any stored row with the same `discoveryKey` and
`page`, **before `batch` resolves and in the same transaction as the
entries**. Then an entry is delivered exactly once: if the transaction rolls
back, or the process dies before it commits, neither the entries nor their
state are saved, and they are delivered again on the next start.

If the rows are written in a separate transaction, delivery is at-least-once
and `batch` must be idempotent. If they are not written at all, everything is
indexed again on every start. Do not write them after `batch` resolves: the
next batch's rows replace the same pages, and must not be overwritten by
older ones.

If `batch` rejects, the indexer emits an `'error'` event and closes itself
(see `indexer.on('error', handler)` below). Its entries are not marked as
indexed.

#### opts.stateStore

_Required_\
Type: `{ read(discoveryKey: Buffer): Iterable<{ page: number, bits: Buffer }> | Promise<…>, delete(discoveryKey: Buffer): void | Promise<void> }`

Reads back the index state rows that `batch` wrote. `read` returns every row
stored for a hypercore (none if it has never been indexed), and `delete`
removes them, for `opts.reindex` and `indexer.unlink()`. A row's bits are
32-bit words in the platform's byte order.

#### opts.reindex

_Optional_\
Type: `boolean`

If `true`, the cores, and any new ones that are added, will be reindexed from
scratch: their state is deleted from `opts.stateStore` when they are opened.
A consumer that keeps state in the same database as its index can instead
delete both together.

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

Stop the indexer. A batch in flight finishes first. This does not close the
state store - it is up to the consumer to do that.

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
(`HYPERCORE_ERROR`), or reading or deleting index state fails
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
| `STORAGE_ERROR`      | Error reading or writing index state storage | `opts.stateStore` failed to read or delete index state    |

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
