# Architecture

How the indexer is put together, and what its index state looks like. Read
this before changing anything in `lib/`.

## The pipeline

```
Hypercore ─▶ CoreIndexStream ─┐
Hypercore ─▶ CoreIndexStream ─┼─▶ MultiCoreIndexStream ─▶ Writable ─▶ batch()
Hypercore ─▶ CoreIndexStream ─┘
```

All three stages are [streamx](https://github.com/mafintosh/streamx) streams,
piped together by `MultiCoreIndexer` in `index.js`. Each counts an entry as
size 1, so high-water marks are numbers of entries.

**`CoreIndexStream`** (`lib/core-index-stream.js`), one per core. It walks the
core from index 0 to its length, then stays open and wakes on the core's
`append` and `download` events. It reads up to 32 blocks at a time with
`core.get(index, { wait: false })`, so it only ever returns blocks that are
already on disk and never triggers a download. A block that is missing comes
back as `null` and is skipped; it is picked up later through its `download`
event. Blocks already delivered, or already in flight, are skipped by checking
two bitfields: the indexed one, loaded from the state store when the stream
opens, and an in-memory one for entries that have been pushed but not yet
confirmed.

**`MultiCoreIndexStream`** (`lib/multi-core-index-stream.js`) merges the
per-core streams. It keeps the set of sources that have something to read and
drains each in turn, so entries from one core stay in order but cores are
interleaved. Its high-water mark is `maxBatch`.

**The writable** in `index.js` receives whatever has accumulated, up to
`maxBatch` entries, through `writev`, and calls the consumer's `batch()`. The
next batch does not start until this one has finished.

## What happens to one batch

1. The rows of index state that would record the batch as indexed are
   computed: a copy of each bitfield page the batch touches, with its bits
   set. Nothing in memory changes yet.
2. `batch(entries, indexState)` is called and awaited. The consumer writes the
   rows in the same transaction as the entries.
3. Each entry is marked as indexed in its core's bitfield, in memory.
4. The new state is emitted (`index-state`, and `idle` if nothing remains).

The indexer never writes index state. Keeping it in the consumer's
transaction is what makes delivery exactly-once: the entries and the record
that they were indexed commit or roll back together. If `batch()` rejects,
step 3 does not happen, and the rows from step 1 are discarded.

Each row is a whole page, not a change, so the last row written for a page is
the complete state of that page. That only holds if rows are written in
order: the next batch does not start until `batch()` resolves, so rows written
before it resolves cannot be overtaken.

Emitting state straight after marking keeps `idle` in the same tick as
`batch()` resolving, which `@comapeo/core` relies on.

`close()` lets a batch that is in flight finish these steps before it closes.

A consumer that writes the rows in a separate transaction gets at-least-once
delivery instead: a batch whose entries were saved but whose rows were not is
delivered again on the next start.

## State and events

`remaining` is the sum over cores of blocks not yet walked, plus downloaded
blocks waiting to be read, plus entries read but not yet confirmed by
`batch()`. It includes blocks that turn out to be missing until the stream has
walked past them.

A core stream is `drained` when it has nothing left to read. The merged stream
is drained when every source is. The indexer is `idle` when the merged stream
is drained and `remaining` is 0, and `indexing` otherwise.

An error anywhere destroys the pipeline. The indexer emits `error` once,
rejects pending `idle()` promises, and closes itself. Errors are wrapped so
that `code` says where they came from: `BATCH_ERROR`, `HYPERCORE_ERROR` or
`STORAGE_ERROR`.

A core that is closed while being indexed is not an error. Its stream stops,
and its unindexed blocks are picked up by a later indexer.

## Index state

Kept by the consumer, one row per page of one core. This is a format that
installed apps depend on: changing it makes every device re-index.

- **Key:** the core's discovery key, and the page number.
- **Page:** 32,768 bits, one per block index, set when the block has been
  delivered. Page `n` covers blocks `n * 32768` to `n * 32768 + 32767`. It is
  stored as 1024 32-bit words in the platform's byte order: 4096 bytes. Only
  pages with a bit set exist.
- **Reading:** every row for a core is read through `stateStore.read()` when
  its stream opens. No rows means nothing has been indexed. A row shorter than
  4096 bytes is read as if padded with zeros.

`reindex: true` calls `stateStore.delete()` for a core before reading it.
`unlink()` calls it for every core in the indexer.

## Things that are not supported

- **Truncated cores.** Blocks appended in place of truncated ones have indexes
  that are already marked as delivered, so they are never indexed.
- **Removing a core** from a running indexer.
- **Two sessions of one core.** A Hypercore instance that is added twice is
  ignored the second time, but another session of the same core is a different
  object and gets its own stream, so every block is delivered twice. Comparing
  by key instead was tried and dropped: the key is only known once the core is
  ready, by which point the duplicate stream has started opening the shared
  state file, and the stream that is kept stops when its own session closes.
