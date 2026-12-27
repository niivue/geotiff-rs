import QuickLRU from 'quick-lru';
import { AbortError, AggregateError, zip } from '../utils.js';
import { BaseSource } from './basesource.js';

class Block {
  /**
   *
   * @param {number} offset
   * @param {number} length
   * @param {ArrayBuffer} data
   */
  constructor(offset, length, data) {
    this.offset = offset;
    this.length = length;
    this.data = data;
  }

  /**
   * @returns {number} the top byte border
   */
  get top() {
    return this.offset + this.length;
  }
}

class BlockGroup {
  /**
   *
   * @param {number} offset
   * @param {number} length
   * @param {number[]} blockIds
   */
  constructor(offset, length, blockIds) {
    this.offset = offset;
    this.length = length;
    this.blockIds = blockIds;
  }
}

export class BlockedSource extends BaseSource {
  /**
   *
   * @param {BaseSource} source The underlying source that shall be blocked and cached
   * @param {Object} options
   * @param {number} [options.blockSize=65536] Block size.
   * @param {number} [options.cacheSize=100] The number of blocks to cache.
   * @param {number} [options.maxGap=0] Maximum byte gap between blocks to merge into one range request.
   */
  constructor(source, { blockSize = 65536, cacheSize = 100, maxGap = 0 } = {}) {
    super();
    this.source = source;
    this.blockSize = blockSize;
    this.maxGap = maxGap;

    /** @type {Map<number, number>} active fetch refcounts per blockId */
    this.pinnedBlockCounts = new Map();

    this.blockCache = new QuickLRU({
      maxSize: cacheSize,
      onEviction: (blockId, block) => {
        if (this.pinnedBlockCounts.has(blockId)) {
          this.evictedBlocks.set(blockId, block);
        }
      },
    });

    /** @type {Map<number, Block>} */
    this.evictedBlocks = new Map();

    // mapping blockId -> Block instance
    this.blockRequests = new Map();

    // set of blockIds missing for the current requests
    this.blockIdsToFetch = new Set();

    this.abortedBlockIds = new Set();
  }

  get fileSize() {
    return this.source.fileSize;
  }

  /**
   * @param {import("./basesource.js").Slice[]} slices
   * @param {AbortSignal} [signal]
   * @return {Promise<ArrayBuffer[]>}
   */
  async fetch(slices, signal) {
    const blockRequests = [];
    const missingBlockIds = [];
    const allBlockIds = [];
    /** @type {Set<number>} */
    const needed = new Set();

    for (const { offset, length, exact } of slices) {
      let top = offset + length;

      const { fileSize } = this;
      if (fileSize !== null) {
        top = Math.min(top, fileSize);
      }

      const firstBlockOffset = Math.floor(offset / this.blockSize) * this.blockSize;

      for (let current = firstBlockOffset; current < top; current += this.blockSize) {
        const blockId = Math.floor(current / this.blockSize);
        const cached = this.blockCache.peek(blockId);
        const short = cached && cached.length < this.blockSize && cached.top < top;
        // An exact read can retry a block cut short by a failed EOF confirmation.
        if (short && !exact && fileSize === null) {
          ({ top } = cached);
        }
        if ((!cached || (exact && short)) && !this.blockRequests.has(blockId)) {
          this.blockIdsToFetch.add(blockId);
          missingBlockIds.push(blockId);
        }
        if (this.blockRequests.has(blockId)) {
          blockRequests.push(this.blockRequests.get(blockId));
        }
        allBlockIds.push(blockId);
        needed.add(blockId);
      }
    }

    // Pin only the blocks this fetch needs so onEviction is O(1) and releases on exit.
    for (const blockId of needed) {
      this.pinnedBlockCounts.set(blockId, (this.pinnedBlockCounts.get(blockId) || 0) + 1);
    }
    try {
      // Fast path: every block is already cached (skip the macrotask coalescing timer).
      if (missingBlockIds.length === 0 && blockRequests.length === 0) {
        if (signal && signal.aborted) {
          throw new AbortError('Request was aborted');
        }
        const requiredBlocks = new Map();
        for (const blockId of needed) {
          // QuickLRU promotion during get() can evict another hit into evictedBlocks.
          requiredBlocks.set(blockId, this.blockCache.get(blockId) || this.evictedBlocks.get(blockId));
        }
        return this.readSliceData(slices, requiredBlocks);
      }

      const missingRequests = [];
      if (missingBlockIds.length > 0) {
        // Coalesce concurrent fetches queued in the same microtask turn without a timer delay.
        await Promise.resolve();
        this.fetchBlocks(signal);

        // Gather all of the new requests that this fetch call is contributing to `fetch`.
        for (const blockId of missingBlockIds) {
          // The requested missing block could already be in the cache
          // instead of having its request still be outstanding.
          if (this.blockRequests.has(blockId)) {
            missingRequests.push(this.blockRequests.get(blockId));
          }
        }
      }

      // Actually await all pending requests that are needed for this `fetch`.
      await Promise.allSettled(blockRequests);
      await Promise.allSettled(missingRequests);

      // Retry blocks dropped by another read's abort: join a retry already under
      // way, else start one. A read with a signal also retries a failure, once.
      const isLost = (/** @type {number} */ id) => this.abortedBlockIds.has(id)
        || (!this.blockCache.has(id) && !this.evictedBlocks.has(id));
      let lost = allBlockIds.filter(isLost);
      let retryFailed = Boolean(signal);
      while (lost.length > 0 && !signal?.aborted
        && (retryFailed || lost.some((id) => this.abortedBlockIds.has(id)))) {
        retryFailed = false;
        lost.filter((id) => !this.blockRequests.has(id)).forEach((id) => this.blockIdsToFetch.add(id));
        this.fetchBlocks();
        await Promise.allSettled(lost.map((id) => this.blockRequests.get(id)));
        lost = allBlockIds.filter(isLost);
      }

      // throw an  abort error
      if (signal && signal.aborted) {
        throw new AbortError('Request was aborted');
      }

      const blocks = allBlockIds.map((id) => this.blockCache.get(id) || this.evictedBlocks.get(id));
      const failedBlocks = blocks.filter((i) => !i);
      if (failedBlocks.length) {
        throw new AggregateError(failedBlocks, 'Request failed');
      }

      // create a final Map, with all required blocks for this request to satisfy
      const requiredBlocks = new Map(zip(allBlockIds, blocks));

      // TODO: satisfy each slice
      return this.readSliceData(slices, requiredBlocks);
    } finally {
      for (const blockId of needed) {
        const count = (this.pinnedBlockCounts.get(blockId) || 1) - 1;
        if (count === 0) {
          this.pinnedBlockCounts.delete(blockId);
          this.evictedBlocks.delete(blockId);
          this.abortedBlockIds.delete(blockId);
        } else {
          this.pinnedBlockCounts.set(blockId, count);
        }
      }
    }
  }

  /**
   * @param {AbortSignal} [signal]
   */
  fetchBlocks(signal) {
    // check if we still need to
    if (this.blockIdsToFetch.size > 0) {
      const groups = this.groupBlocks(this.blockIdsToFetch);

      // start requesting slices of data
      const groupRequests = groups.map(async (group) => ({ ...group, ...(await this.source.fetchSlice(group, signal)) }));

      for (let groupIndex = 0; groupIndex < groups.length; ++groupIndex) {
        const group = groups[groupIndex];

        for (const blockId of group.blockIds) {
          // make an async IIFE for each block
          const request = (async () => {
            try {
              // Only this block's group: a slow or failed range must not hold or fail the others.
              const response = await groupRequests[groupIndex];
              const blockOffset = blockId * this.blockSize;
              const o = blockOffset - response.offset;
              const t = Math.min(o + this.blockSize, response.data.byteLength);
              const data = response.data.slice(o, t);
              const block = new Block(
                blockOffset,
                data.byteLength,
                /** @type {ArrayBuffer} */ (data),
              );
              this.blockCache.set(blockId, block);
              this.abortedBlockIds.delete(blockId);
            } catch (err) {
              if (signal?.aborted) { // fetch rejects with the abort reason, whatever its type
                this.blockCache.delete(blockId);
                this.abortedBlockIds.add(blockId);
              } else {
                this.abortedBlockIds.delete(blockId);
                throw err;
              }
            } finally {
              this.blockRequests.delete(blockId);
            }
          })();
          // A fast failure can settle before a concurrent fetch() collects it; that fetch
          // reports the missing block, so this rejection must not go unhandled (fatal in Node).
          request.catch(() => {});
          this.blockRequests.set(blockId, request);
        }
      }
      this.blockIdsToFetch.clear();
    }
  }

  /**
   *
   * @param {Set<number>} blockIds
   * @returns {BlockGroup[]}
   */
  groupBlocks(blockIds) {
    const sortedBlockIds = Array.from(blockIds).sort((a, b) => a - b);
    if (sortedBlockIds.length === 0) {
      return [];
    }
    /** @type {number[]} */
    let current = [];
    let lastBlockId = null;
    const groups = [];

    const maxGapBlocks = this.maxGap > 0 ? Math.floor(this.maxGap / this.blockSize) : 0;
    for (const blockId of sortedBlockIds) {
      if (lastBlockId === null || blockId - lastBlockId - 1 <= maxGapBlocks) {
        current.push(blockId);
        lastBlockId = blockId;
      } else {
        groups.push(new BlockGroup(
          current[0] * this.blockSize,
          (current[current.length - 1] - current[0] + 1) * this.blockSize,
          current,
        ));
        current = [blockId];
        lastBlockId = blockId;
      }
    }

    groups.push(new BlockGroup(
      current[0] * this.blockSize,
      (current[current.length - 1] - current[0] + 1) * this.blockSize,
      current,
    ));

    return groups;
  }

  /**
   * @param {import("./basesource.js").Slice[]} slices
   * @param {Map<number, Block>} blocks
   * @returns {ArrayBuffer[]}
   */
  readSliceData(slices, blocks) {
    return slices.map((slice) => {
      const top = Math.min(slice.offset + slice.length, this.fileSize ?? Infinity);
      const sliceData = new ArrayBuffer(slice.length);
      const view = new Uint8Array(sliceData);
      let cursor = slice.offset;
      for (let id = Math.floor(cursor / this.blockSize); cursor < top; ++id) {
        const block = blocks.get(id);
        if (!block || cursor < block.offset || cursor >= block.top) {
          break;
        }
        const end = Math.min(top, block.top);
        view.set(new Uint8Array(block.data, cursor - block.offset, end - cursor), cursor - slice.offset);
        cursor = end;
      }
      if (cursor < top) {
        if (slice.exact) {
          throw new Error(`Incomplete read: bytes ${slice.offset}-${top - 1}`);
        }
        return sliceData.slice(0, cursor - slice.offset);
      }
      return sliceData;
    });
  }
}
