# Performance notes

Measurements behind the choices in this module, so they do not have to be
taken again from scratch. Read this before changing anything for speed, and
add to it when you measure something new.

Everything here was measured on an Apple M2 Pro with Node 24 and Hypercore
11, on an SSD. **Nothing has been measured on a phone**, which is where it
matters most. Treat the ratios as more reliable than the absolute numbers.

## How to measure

```sh
npm run bench
SMALL=500 LARGE=5 LARGE_LEN=20000 npm run bench
MAX_BATCH=1000 npm run bench
```

The benchmark builds cores shaped like a CoMapeo project (by default 90 cores
of 20 blocks and 10 of 5,000, 300 bytes a block), then times a first run and a
restart. Its batch function does no work, so it measures the indexer alone.
Run-to-run variation is a few percent: alternate the two versions you are
comparing, several times each.

## The indexer is not the bottleneck

With a batch function that does nothing, the indexer delivers about 125,000
entries a second, and a restart with everything already indexed takes about
8ms for 100 cores and 20ms for 505. Hundreds of cores cost almost nothing
each.

In an app the time goes on what `batch()` does. The lever the indexer offers
is how often it is called. With a batch function that takes a fixed 5ms
(an assumption, standing in for a database transaction), indexing 51,800
entries took:

| `maxBatch`    | Batches | Time |
| ------------- | ------- | ---- |
| 100 (default) | 519     | 3.3s |
| 500           | 105     | 0.6s |
| 1000          | 54      | 0.4s |

## Read batch size

Blocks are read from a core 32 at a time (`READ_BATCH_SIZE`). The reads are
not coalesced, since each `core.get()` is its own storage read, but issuing
them together lets them overlap. Reading one at a time is about half the
speed.

Larger blocks favour larger read batches; more cores favour smaller ones,
because every core reads independently. Throughput in blocks per second, over
100,000 blocks:

| Block size, cores | 8       | 32      | 64      |
| ----------------- | ------- | ------- | ------- |
| 64B, 1            | 169,300 | 159,400 | 157,400 |
| 64B, 100          | 148,000 | 135,500 | 122,300 |
| 1KB, 1            | 154,200 | 181,300 | 197,900 |
| 1KB, 100          | 125,300 | 128,400 | 126,500 |
| 8KB, 1            | 101,700 | 161,800 | 153,600 |
| 8KB, 100          | 135,300 | 132,600 | 109,300 |

Against the best result in each row, 32 is never below 92%, where 64 falls to
81% and 8 to 63%. Anything from 16 to 64 is reasonable.

## Index state in the consumer's SQLite database

Since index state moved from one file per core to rows the consumer writes in
its own transaction, the benchmark keeps it in a better-sqlite3 database (WAL,
default `synchronous=FULL`), one transaction per batch. Measured in a Linux
container (Node 22), against `main` with file state, alternating three runs:

| Project shape                | File state, first run | SQLite, first run | File state, restart | SQLite, restart |
| ---------------------------- | --------------------- | ----------------- | ------------------- | --------------- |
| 90 small cores + 10 large    | ~840ms                | ~815ms            | ~14ms               | ~6ms            |
| 500 small + 5 of 20,000 each | ~1,930ms              | ~1,590ms          | ~45ms               | ~28ms           |

The state write is a few page upserts per batch, 10 to 40µs in a
micro-benchmark, against about 3ms for a transaction of 100 small documents.
Written in the same transaction as the documents it adds no commit, so on a
phone it adds no fsync; this container's fsync is too cheap to show the
difference, and it has not been measured on a phone.

Reading state when a core opens is one indexed `SELECT`: about 13µs, against
about 75µs to stat and read a file.

## Checked and left alone

- **`core.update({ wait: true })` when a stream opens.** With a connected peer
  lagging by a second each way, already-downloaded blocks were still indexed
  in 3ms.
- **Passing the discovery key with each entry**, to save consumers hashing the
  key. The hash costs about 0.5 microseconds, or 50ms per 100,000 entries.
- **Reading through Hypercore's internal storage batches** to coalesce reads.
  Not tried: it is private API and bypasses decryption and decoding. Worth
  measuring on a phone before ruling out.
