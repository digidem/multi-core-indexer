# Architecture

How the indexer is put together, and what its state on disk looks like. Read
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
two bitfields: the persisted one, and an in-memory one for entries that have
been pushed but not yet confirmed.

**`MultiCoreIndexStream`** (`lib/multi-core-index-stream.js`) merges the
per-core streams. It keeps the set of sources that have something to read and
drains each in turn, so entries from one core stay in order but cores are
interleaved. Its high-water mark is `maxBatch`.

**The writable** in `index.js` receives whatever has accumulated, up to
`maxBatch` entries, through `writev`, and calls the consumer's `batch()`. The
next batch does not start until this one has finished.

## What happens to one batch

1. `batch(entries)` is called and awaited.
2. Each entry is marked as indexed in its core's bitfield, in memory.
3. The new state is emitted (`index-state`, and `idle` if nothing remains).
4. The bitfields touched by this batch are written to storage, and awaited.

The order of 2 to 4 is deliberate. Marking before `batch()` resolves would lose
blocks if the process died mid-batch. Emitting before the write keeps `idle` in
the same tick as `batch()` resolving, which `@comapeo/core` relies on. Awaiting
the write before the next batch means a storage failure stops the pipeline
rather than going unnoticed.

`close()` lets a batch that is in flight finish these steps before it closes
storage.

Delivery is therefore at-least-once: entries in a batch that had not finished,
or whose state write had not completed, are delivered again on the next start.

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

## On-disk state

One file per core, created through the `storage` option. This is a format that
installed apps depend on: changing it makes every device re-index.

- **Name:** `<aa>/<bb>/<discovery key as 64 hex characters>`, where `aa` and
  `bb` are the first two bytes of the same hex string.
- **Contents:** a bitfield, one bit per block index, set when the block has
  been delivered. It is stored as 32-bit words in the platform's byte order,
  in pages of 1024 words: 4096 bytes covering 32,768 blocks. Page `n` is
  written at byte offset `n * 4096`, and only pages that changed are written.
- **Reading:** the whole file is read once when the stream opens. A missing
  file, or one shorter than 4 bytes, means nothing has been indexed.

`reindex: true` unlinks the file before opening it. `unlink()` removes the
files for every core in the indexer.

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
