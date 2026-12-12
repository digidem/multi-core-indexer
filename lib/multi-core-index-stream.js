// @ts-check
import { Readable } from 'streamx'
import { pDefer } from './utils.js'

/** @typedef {import('./types.js').ValueEncoding} ValueEncoding */
/** @typedef {import('./types.js').JSONValue} JSONValue */
/**
 * @template {ValueEncoding} [T='binary']
 * @typedef {import('./types.js').Entry<T>} Entry
 */
/**
 * @template {ValueEncoding} [T='binary']
 * @typedef {import('./core-index-stream.js').CoreIndexStream<T>} CoreIndexStream
 */

/**
 * @template {ValueEncoding} [T='binary']
 * @extends {Readable<import('./types.js').IndexStreamEvents>}
 */
export class MultiCoreIndexStream extends Readable {
  #handleIndexingBound
  #handleDrainedBound
  #handleStreamErrorBound
  #emitDestroyingBound
  /** @type {Map<CoreIndexStream<T>, { handleReadableFn: () => void, closePromise: Promise<unknown> }>} */
  #streams = new Map()
  /** @type {Map<string, CoreIndexStream<T>>} */
  #streamsById = new Map()
  /** @type {Set<CoreIndexStream<T>>} */
  #readable = new Set()
  /** @type {Set<CoreIndexStream<T>>} */
  #unflushed = new Set()
  #pending = pDefer()
  #destroying = false
  #emittedDestroying = false
  // We cache drained state here rather than reading all streams every time
  #drained

  /**
   *
   * @param {CoreIndexStream<T>[]} streams
   * @param {{ highWaterMark?: number }} [opts]
   */
  constructor(streams, opts = {}) {
    super({
      // Treat as object stream, count each object as size `1` so that the
      // `remaining` property can use the stream buffer to calculate how many
      // items are left to index
      highWaterMark: opts.highWaterMark || 16,
      byteLength: () => 1,
    })
    this.#drained = streams.length === 0
    this.#handleIndexingBound = this.#handleIndexing.bind(this)
    this.#handleDrainedBound = this.#handleDrained.bind(this)
    this.#handleStreamErrorBound = this.#handleStreamError.bind(this)
    this.#emitDestroyingBound = this.#emitDestroying.bind(this)
    for (const s of streams) {
      this.addStream(s)
    }
  }

  get remaining() {
    let remaining = 0
    for (const stream of this.#streams.keys()) {
      remaining += stream.remaining
    }
    return remaining
  }

  get drained() {
    return this.#drained
  }

  /**
   *
   * @param {string} streamId hex-encoded core key
   * @param {number} index index of block that has been indexed
   */
  setIndexed(streamId, index) {
    const stream = this.#streamsById.get(streamId)
    /* c8 ignore next: this should always be true */
    if (!stream) return
    stream.setIndexed(index)
    this.#unflushed.add(stream)
  }

  /**
   * Persist index state for every block marked as indexed since the last
   * flush.
   */
  async flush() {
    const streams = [...this.#unflushed]
    this.#unflushed.clear()
    await Promise.all(streams.map((stream) => stream.flush()))
  }

  /**
   * Add a stream to be merged in with the rest
   *
   * @param {CoreIndexStream<T>} stream
   */
  addStream(stream) {
    // A stream added after #destroy's loop has run would never be destroyed,
    // leaking its storage handle and core listeners
    if (this.destroying) throw new Error('Cannot add stream after destroy')
    this.#drained = false
    // Do this so that we can remove this listener when we destroy the stream
    const handleReadableFn = this.#handleReadable.bind(this, stream)
    // Capture the 'close' promise now: if the stream is destroyed by an
    // error before #destroy runs, waiting for 'close' there would hang.
    // (events.once() is not used because it rejects on 'error' events)
    const closePromise = new Promise((res) =>
      stream.once('close', () => res(null)),
    )
    this.#streams.set(stream, { handleReadableFn, closePromise })
    stream.core
      .ready()
      .then(() => {
        const coreKey = stream.core.key
        /* c8 ignore next: this is set after ready */
        if (!coreKey) return
        const id = coreKey.toString('hex')
        // Two streams for one core would deliver every block twice. Compared
        // by key, which is only known once the core is ready, because two
        // sessions of a core are different objects.
        if (this.#streamsById.has(id)) {
          return this.#removeStream(stream, handleReadableFn)
        }
        this.#streamsById.set(id, stream)
      })
      .catch(noop)
    this.#readable.add(stream)
    stream.on('readable', handleReadableFn)
    stream.on('indexing', this.#handleIndexingBound)
    stream.on('drained', this.#handleDrainedBound)
    // Forward source stream errors (e.g. a core that fails to read because it
    // was closed while indexing), otherwise this stream would wait forever
    // for the errored source and the error would be an uncaught exception
    stream.on('error', this.#handleStreamErrorBound)
    // Forward synchronously so consumers learn a source is dying before its
    // teardown completes - its 'error' event only fires afterwards
    stream.on('destroying', this.#emitDestroyingBound)
  }

  /**
   * Unlink all index files. This should only be called after close.
   */
  async unlink() {
    /** @type {Array<Promise<unknown>>} */
    const unlinkPromises = []
    for (const stream of this.#streams.keys()) {
      unlinkPromises.push(stream.unlink())
    }
    await Promise.all(unlinkPromises)
  }

  /** @param {any} cb */
  _open(cb) {
    cb()
  }

  /** @param {any} cb */
  _read(cb) {
    this.#read().then(cb, cb)
  }

  _predestroy() {
    this.#destroying = true
    this.#pending.resolve()
    this.#emitDestroying()
  }

  /** @param {any} cb */
  _destroy(cb) {
    this.#destroy().then(cb, cb)
  }

  async #destroy() {
    const closePromises = []
    for (const [stream, { handleReadableFn, closePromise }] of this.#streams) {
      this.#detach(stream, handleReadableFn)
      closePromises.push(closePromise)
    }
    await Promise.all(closePromises)
  }

  /**
   * Stop listening to a source stream and destroy it
   *
   * @param {CoreIndexStream<T>} stream
   * @param {() => void} handleReadableFn
   */
  #detach(stream, handleReadableFn) {
    stream.off('readable', handleReadableFn)
    stream.off('indexing', this.#handleIndexingBound)
    stream.off('drained', this.#handleDrainedBound)
    stream.off('error', this.#handleStreamErrorBound)
    stream.off('destroying', this.#emitDestroyingBound)
    // Swallow errors from a stream that fails while being destroyed - the
    // error that destroyed this stream (if any) has already been emitted
    stream.on('error', noop)
    stream.destroy()
  }

  /**
   * @param {CoreIndexStream<T>} stream
   * @param {() => void} handleReadableFn
   */
  #removeStream(stream, handleReadableFn) {
    this.#detach(stream, handleReadableFn)
    this.#streams.delete(stream)
    this.#readable.delete(stream)
    // `remaining` and the drained state no longer include this stream
    this.#handleDrained()
  }

  async #read() {
    let didPush = false
    if (!this.#readable.size && !this.#destroying) {
      await (this.#pending = pDefer()).promise
    }
    let readBufferAvailable = true
    for (const stream of this.#readable) {
      let entry
      while ((entry = stream.read())) {
        readBufferAvailable = this.push(entry)
        didPush = true
        if (!readBufferAvailable) break
      }
      if (entry === null) this.#readable.delete(stream)
      if (!readBufferAvailable) break
    }
    if (!didPush && !this.#destroying) {
      // If nothing was pushed, queue up another read
      await this.#read()
    }
  }

  /** @param {CoreIndexStream<T>} stream */
  #handleReadable(stream) {
    this.#readable.add(stream)
    this.#pending.resolve()
  }

  /** @param {Error} err */
  #handleStreamError(err) {
    // Errors from sources already being destroyed
    if (this.#destroying) return
    this.destroy(err)
  }

  // Emitted at most once, from own _predestroy or forwarded from a source
  #emitDestroying() {
    if (this.#emittedDestroying) return
    this.#emittedDestroying = true
    this.emit('destroying')
  }

  // Whenever a source stream emits an indexing event, bubble it up so that the
  // `indexing` event always fires at the start of indexing in the chain of
  // streams (the `drained` event should happen at the end of the chain once
  // everything is read)
  #handleIndexing() {
    if (!this.#drained) return
    this.#drained = false
    this.emit('indexing')
  }

  #handleDrained() {
    let drained = true
    for (const stream of this.#streams.keys()) {
      if (!stream.drained) {
        drained = false
        break
      }
    }
    if (drained === this.#drained && !drained) return
    this.#drained = drained
    this.emit('drained')
  }
}

function noop() {}
