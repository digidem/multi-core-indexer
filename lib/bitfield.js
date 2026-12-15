// @ts-check
// Credit to https://github.com/hypercore-protocol/hypercore-next/blob/4c720f3abcf61f9bbd5bda585ef5940c6c4212b1/lib/bitfield.js

import BigSparseArray from 'big-sparse-array'

/** Bits in one page: 1024 32-bit words, 4096 bytes */
const PAGE_BITS = 32768
const PAGE_WORDS = 1024
const PAGE_BYTES = 4096

class FixedBitfield {
  /**
   * @param {number} index
   * @param {Uint32Array} bitfield
   */
  constructor(index, bitfield) {
    this.dirty = false
    this.index = index
    this.bitfield = bitfield
  }

  /** @param {number} index */
  get(index) {
    const j = index & 31
    const i = (index - j) / 32

    return (this.bitfield[i] & (1 << j)) !== 0
  }

  /** @param {number} index
   * @param {boolean} val */
  set(index, val) {
    const j = index & 31
    const i = (index - j) / 32
    const v = this.bitfield[i]

    if (val === ((v & (1 << j)) !== 0)) return false
    this.bitfield[i] = val ? v | (1 << j) : v & ~(1 << j)
    return true
  }
}

/**
 * The set of block indexes of one core that have been indexed, in pages of
 * 32,768 bits. Pages changed since the last `takeChanged()` are tracked so
 * that only those are written to the state store.
 */
export default class Bitfield {
  /**
   * @param {Iterable<import('./types.js').IndexStatePage>} [pages] pages
   * previously returned by `takeChanged()`
   */
  constructor(pages = []) {
    /** @type {BigSparseArray<FixedBitfield>} */
    this.pages = new BigSparseArray()
    /** @type {FixedBitfield[]} */
    this.changed = []
    for (const { page, bits } of pages) {
      const words = new Uint32Array(PAGE_WORDS)
      // Copy rather than view: the stored buffer may not be 4-byte aligned
      new Uint8Array(words.buffer).set(bits.subarray(0, PAGE_BYTES))
      this.pages.set(page, new FixedBitfield(page, words))
    }
  }

  /**
   * @param {number} index
   */
  get(index) {
    const j = index & (PAGE_BITS - 1)
    const i = (index - j) / PAGE_BITS
    const p = this.pages.get(i)

    return p ? p.get(j) : false
  }

  /**
   * @param {number} index
   * @param {boolean} val
   */
  set(index, val) {
    const j = index & (PAGE_BITS - 1)
    const i = (index - j) / PAGE_BITS

    let p = this.pages.get(i)

    if (!p) {
      if (!val) return
      p = this.pages.set(i, new FixedBitfield(i, new Uint32Array(PAGE_WORDS)))
    }

    if (!p.set(j, val) || p.dirty) return
    p.dirty = true
    this.changed.push(p)
  }

  /**
   * Copies of the pages changed since the last call, to be written to the
   * state store. Each is a whole page, so writing one replaces whatever was
   * stored for it before.
   *
   * @returns {import('./types.js').IndexStatePage[]}
   */
  takeChanged() {
    const changed = this.changed
    this.changed = []
    return changed.map((p) => {
      p.dirty = false
      return { page: p.index, bits: Buffer.from(p.bitfield.slice().buffer) }
    })
  }
}
