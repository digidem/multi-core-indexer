// @ts-check
const { Readable } = require('streamx')
const Bitfield = require('./bitfield')
const { pDefer } = require('./utils')
const { promisify } = require('node:util')

/** @typedef {import('./types').ValueEncoding} ValueEncoding */
/** @typedef {import('./types').JSONValue} JSONValue */

// How many blocks to read from each core concurrently
const READ_BATCH_SIZE = 32

/**
 * @template {ValueEncoding} [T='binary']
 * @typedef {import('./types').Entry<T>} Entry
 */
/**
 * Create a ReadableStream for a Hypercore that will:
 *
 * 1. Only index downloaded blocks (it will not request blocks from peers)
 * 2. Remain open (e.g. live) awaiting new data
 * 3. Index any new blocks as they are downloaded
 * 4. Index any new blocks as they are appended
 * 5. Store index state and continue indexing from the previous state
 *
 * @template {ValueEncoding} [T='binary']
 * @extends {Readable<Entry<T>, Entry<T>, Entry<T>, true, false, import('./types').IndexStreamEvents<Entry<T>>>}
 */
class CoreIndexStream extends Readable {
  #handleAppendBound
  #handleDownloadBound
  /** @type {Bitfield | undefined} */
  #indexedBitfield
  /** @type {Bitfield | undefined} */
  #inProgressBitfield
  #inProgress = 0
  #core
  /** @type {import('random-access-storage') | undefined} */
  #storage
  #createStorage
  #index = 0
  /** @type {Set<number>} */
  #downloaded = new Set()
  #pending = pDefer()
  #readBufferAvailable = true
  #destroying = false
  #drained = false

  /**
   * @param {import('hypercore')<T, any>} core
   * @param {(name: string) => import('random-access-storage')} createStorage
   * @param {boolean} reindex
   */
  constructor(core, createStorage, reindex) {
    super({
      // Treat as object stream, count each object as size `1` so that the
      // `remaining` property can use the stream buffer to calculate how many
      // items are left to index
      highWaterMark: 16,
      byteLength: () => 1,
    })
    this.#core = core
    this.#handleAppendBound = this.#handleAppend.bind(this)
    this.#handleDownloadBound = this.#handleDownload.bind(this)
    this.#createStorage = async () => {
      await this.#core.ready()

      const { discoveryKey } = this.#core
      /* c8 ignore next: just to keep TS happy - after core.ready() this is set */
      if (!discoveryKey) throw new Error('Missing discovery key')
      const storageName = getStorageName(discoveryKey)

      if (reindex) await unlinkStorage(createStorage(storageName))

      return createStorage(storageName)
    }
  }

  get remaining() {
    return (
      this.#core.length - this.#index + this.#downloaded.size + this.#inProgress
    )
  }

  get drained() {
    return this.#drained
  }

  get core() {
    return this.#core
  }

  /** @param {any} cb */
  _open(cb) {
    this.#open().then(cb, cb)
  }

  /** @param {any} cb */
  _read(cb) {
    this.#read().then(cb, cb)
  }

  _predestroy() {
    this.#destroying = true
    this.#pending.resolve()
  }

  /** @param {any} cb */
  _destroy(cb) {
    this.#destroy().then(cb, cb)
  }

  /**
   * Set a block as indexed, removes it from "inProgress"
   *
   * @param {number} index
   */
  setIndexed(index) {
    this.#inProgress--
    this.#indexedBitfield?.set(index, true)
    this.#inProgressBitfield?.set(index, false)
  }

  async unlink() {
    this.#storage ??= await this.#createStorage()
    await unlinkStorage(this.#storage)
  }

  async #destroy() {
    this.#core.removeListener('append', this.#handleAppendBound)
    this.#core.removeListener('download', this.#handleDownloadBound)
    await this.#indexedBitfield?.flush()
    if (this.#storage) await closeStorage(this.#storage)
  }

  async #open() {
    await this.#core.ready()
    await this.#core.update({ wait: true })
    this.#storage ??= await this.#createStorage()
    this.#indexedBitfield = await Bitfield.open(this.#storage)
    this.#inProgressBitfield = await new Bitfield()
    this.#core.on('append', this.#handleAppendBound)
    this.#core.on('download', this.#handleDownloadBound)
  }

  async #read() {
    if (this.#index >= this.#core.length && this.#downloaded.size === 0) {
      this.#drained = true
      this.emit('drained')
      // If nothing is left to index, wait for new data
      await (this.#pending = pDefer()).promise
    }
    this.#drained = false
    this.emit('indexing')
    let didPush = false
    this.#readBufferAvailable = true
    while (this.#readBufferAvailable && this.#index < this.#core.length) {
      // Collect a batch of unprocessed indexes to read concurrently. Awaiting
      // each block in turn is the main indexing bottleneck: every read is a
      // round-trip to the core's storage, so in series the whole index waits
      // out that latency once per block.
      /** @type {number[]} */
      const indexes = []
      while (
        indexes.length < READ_BATCH_SIZE &&
        this.#index < this.#core.length
      ) {
        // Increment before the (async) push: newer streamx emits 'data'
        // synchronously from push(), and `remaining` must not count a pushed
        // entry via both `#index` and `#inProgress` when listeners run
        const index = this.#index++
        const isProcessed =
          this.#indexedBitfield?.get(index) ||
          this.#inProgressBitfield?.get(index)
        if (!isProcessed) indexes.push(index)
      }
      didPush = (await this.#pushEntries(indexes)) || didPush
    }
    // Still space in the read buffer? Process any downloaded blocks
    while (this.#readBufferAvailable && this.#downloaded.size > 0) {
      /** @type {number[]} */
      const indexes = []
      for (const index of this.#downloaded) {
        this.#downloaded.delete(index)
        const isProcessed =
          this.#indexedBitfield?.get(index) ||
          this.#inProgressBitfield?.get(index)
        if (!isProcessed) indexes.push(index)
        if (indexes.length >= READ_BATCH_SIZE) break
      }
      didPush = (await this.#pushEntries(indexes)) || didPush
    }
    if (!didPush && !this.#destroying) {
      // If nothing was pushed, queue up another read
      await this.#read()
    }
    await this.#indexedBitfield?.flush()
  }

  /**
   * Read the given indexes concurrently and push their entries (in order) to
   * the read buffer. Returns true if at least one entry was pushed, false if
   * all were skipped.
   *
   * @param {number[]} indexes
   * @returns {Promise<boolean>}
   */
  async #pushEntries(indexes) {
    if (indexes.length === 0) return false
    // Count these blocks as in-progress before the async reads, so that
    // `remaining` stays accurate while the reads are in flight
    this.#inProgress += indexes.length
    /** @type {Array<Entry<T>['block'] | null>} */
    let blocks
    try {
      blocks = await Promise.all(
        indexes.map((index) => this.#core.get(index, { wait: false }))
      )
    } catch (err) {
      // Reads rejected because the core was closed while they were in flight:
      // skip these blocks, they are indexed the next time the core is opened.
      // The intersection type adds properties missing from the hypercore types.
      const core =
        /** @type {import('hypercore')<T, any> & { closing?: Promise<void> | null, closed?: boolean }} */ (
          this.#core
        )
      if (core.closing || core.closed) {
        this.#inProgress -= indexes.length
        return false
      }
      throw err
    }
    /* c8 ignore next: this should always be set at this point */
    if (!this.#core.key) throw new Error('Missing core key')
    let didPush = false
    for (let i = 0; i < indexes.length; i++) {
      const block = blocks[i]
      if (block === null) {
        this.#inProgress--
        continue
      }
      const index = indexes[i]
      this.#inProgressBitfield?.set(index, true)
      const entry = { key: this.#core.key, block, index }
      this.#readBufferAvailable = this.push(entry)
      didPush = true
    }
    return didPush
  }

  async #handleAppend() {
    this.#pending.resolve()
  }

  /**
   * @param {number} index
   */
  async #handleDownload(index) {
    this.#downloaded.add(index)
    this.#pending.resolve()
  }
}

exports.CoreIndexStream = CoreIndexStream

/** @param {Buffer} discoveryKey */
function getStorageName(discoveryKey) {
  const id = discoveryKey.toString('hex')
  return [id.slice(0, 2), id.slice(2, 4), id].join('/')
}

/** @param {import('random-access-storage')} storage*/
function closeStorage(storage) {
  return promisify(storage.close.bind(storage))()
}

/** @param {import('random-access-storage')} storage */
function unlinkStorage(storage) {
  return promisify(storage.unlink.bind(storage))()
}
