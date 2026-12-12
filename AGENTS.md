# multi-core-indexer

Calls a `batch()` function with every locally available block of one or more
Hypercores, and remembers which blocks it has delivered. The main consumer is
`@comapeo/core`, where it feeds the SQLite indexes on phones, so throughput and
restart cost matter more than anything else here.

## Commands

```sh
npm test            # types, lint, unused (knip), unit tests
npm run coverage    # unit tests with lcov + text coverage (kept at 100%)
npm run check:pkg   # publint + attw on the packed tarball
npm run format      # prettier
```

Run one test file with `node --test test/multi-core-indexer.test.js`, and one
test with `--test-name-pattern`.

## Layout

`index.js` is the public `MultiCoreIndexer`; the streams it pipes together and
the bitfield that persists index state are in `lib/`. Types are emitted to
`types/` on pack; `lib/types.ts` holds the shared ones. Hypercore and
random-access-\* types come from `@digidem/types` through `paths` in
`tsconfig.json`.

- Before changing anything in `lib/`, read [docs/architecture.md](docs/architecture.md):
  the pipeline, what happens to one batch, state and events, the on-disk format.
- Before changing anything for speed, read [docs/performance.md](docs/performance.md):
  what has been measured and how, and what was checked and left alone. Add new
  measurements there.

## Invariants

- Delivery is at-least-once. A block is marked indexed only after `batch()`
  resolves for it, and that state is flushed to storage before the next batch.
  Keep both orderings: marking early loses blocks, flushing late re-indexes
  them after the app is killed.
- Emit state before awaiting that flush. `@comapeo/core` relies on `'idle'`
  firing in the same tick as `batch()` resolving for the last entries.
- Only read blocks that are already local: every `core.get()` passes
  `wait: false`, so indexing never triggers a download.
- `remaining` must be exact and never negative at every event; consumers show
  it as progress and `idle()` depends on it.
- An error is terminal for the instance: emit `'error'` once, reject pending
  `idle()`, and let `close()` still resolve.
- The storage name for a core (`getStorageName`) is an on-disk format. Changing
  it makes every installed app re-index.

## Conventions

- JavaScript with JSDoc types, ESM, `#private` fields. Prettier without
  semicolons, single quotes.
- Errors come from `custom-error-creator` in `lib/errors.js`, each with a stable
  `code` listed in the README. Add new ones there and to the README table.
- Test through `MultiCoreIndexer` and wait with `indexer.idle()`. The stream
  classes are internal; give them a unit test only for behaviour that cannot be
  reached from the public API.
- Conventional Commits, with `!` for breaking changes. PR titles become the
  release notes, so they follow the same format.

## Releasing

Run the Release workflow by hand and pick the bump. It opens a release PR, and
merging that publishes to npm and notifies `comapeo-core-react-native`.
