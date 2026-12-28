import { getDecoder, preferWorker, wasmModuleFor } from './compression/index.js';
import create from './worker/create.js';

const defaultPoolSize = typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency || 2) : 2;

/**
 * @module pool
 */

/**
 * Wrapper for a worker that can submit jobs to the worker and receive responses.
 */
class WorkerWrapper {
  /**
   * @param {Worker} worker the worker to wrap
   */
  constructor(worker) {
    /** @type {Worker} */
    this.worker = worker;
    /** @type {Map<number, any>} */
    const jobs = new Map();
    this.jobs = jobs;
    this.terminated = false;
    /** @type {{ failure: Error|null }} set when the worker dies; later jobs are refused */
    const state = { failure: null };
    this.state = state;
    // The listeners close over the job map, not the wrapper: the finalization
    // registry holds the worker, so a wrapper reachable from it never dies.
    worker.addEventListener('message', (e) => {
      const { jobId, error, ...result } = e.data;
      const job = jobs.get(jobId);
      jobs.delete(jobId);
      if (error) {
        job?.reject(new Error(error));
      } else if (job) {
        job.resolve(result);
      } else {
        result.decoded?.close?.(); // a bitmap nobody waits for
      }
    });
    worker.addEventListener('error', (e) => {
      state.failure = new Error(`Decoder worker failed: ${e.message ?? e}`);
      failJobs(jobs, state.failure);
    });
    this.jobIdCounter = 0;
  }

  /**
   * Get a new job id
   * @returns {Number} the new job id
   */
  newJobId() {
    return this.jobIdCounter++;
  }

  /**
   * Get the number of jobs currently running
   * @returns {Number} the number of jobs currently running
   */
  getJobCount() {
    return this.jobs.size;
  }

  /**
   * Submit a job to the worker
   * @param {Record<string, unknown>} message the message to send to the worker. A "jobId" property will be added to this object.
   * @param {Array<Transferable>} [transferables] an optional array of transferable objects to transfer to the worker.
   * @returns {Promise<{decoded: any}>} a promise that gets resolved/rejected when a message with the same jobId is
   * received from the worker.
   */
  submitJob(message, transferables) {
    if (this.terminated || this.state.failure) {
      return Promise.reject(this.state.failure ?? new Error('Decoder pool destroyed'));
    }
    const jobId = this.newJobId();
    let resolve;
    let reject;

    const promise = new Promise((_resolve, _reject) => {
      resolve = _resolve;
      reject = _reject;
    });

    if (transferables) {
      this.worker.postMessage({ ...message, jobId }, transferables);
    } else {
      this.worker.postMessage({ ...message, jobId });
    }
    this.jobs.set(jobId, { resolve, reject }); // after a postMessage that may throw
    return promise;
  }

  terminate() {
    this.terminated = true;
    this.worker.terminate();
    failJobs(this.jobs, new Error('Decoder pool destroyed'));
  }
}

/**
 * Rejects and clears every pending job (worker terminated or failed).
 * @param {Map<number, any>} jobs
 * @param {Error} error
 */
function failJobs(jobs, error) {
  jobs.forEach((job) => job.reject(error));
  jobs.clear();
}

const finalizationRegistry = new FinalizationRegistry((worker) => {
  worker.terminate();
});

/**
 * Pool for workers to decode chunks of the images.
 */
class Pool {
  /**
   * @constructor
   * @param {Number} [size] The size of the pool. Defaults to the number of CPUs
   *                      available. When this parameter is `null` or 0, then the
   *                      decoding will be done in the main thread.
   * @param {function(): Worker} [createWorker] A function that creates the decoder worker.
   * Defaults to a worker with all decoders that ship with geotiff.js. The `createWorker()`
   * function is expected to return a `Worker` compatible with Web Workers. For code that
   * runs in Node, [web-worker](https://www.npmjs.com/package/web-worker) is a good choice.
   *
   * A worker that uses a custom lzw decoder would look like this `my-custom-worker.js` file:
   * ```js
   * import { addDecoder, getDecoder } from 'geotiff';
   * addDecoder(5, () => import ('./my-custom-lzw').then((m) => m.default));
   * self.addEventListener('message', async (e) => {
   *   const { jobId, compression, decoderParameters, buffer } = e.data;
   *   const decoder = await getDecoder(compression, decoderParameters);
   *   const decoded = await decoder.decode(buffer);
   *   self.postMessage({ decoded, jobId }, [decoded]);
   * });
   * ```
   * The way the above code is built into a worker by the `createWorker()` function
   * depends on the used bundler. For most bundlers, something like this will work:
   * ```js
   * function createWorker() {
   *   return new Worker(new URL('./my-custom-worker.js', import.meta.url));
   * }
   * ```
   */
  constructor(size = defaultPoolSize, createWorker = create) {
    this.workerWrappers = null;
    // The default worker ships without the WASM bytes; the core is compiled and
    // posted on the first pooled decode, so a page that only creates a Pool
    // fetches no WASM. Custom workers get nothing.
    this.postsCore = createWorker === create;
    /** @type {Record<string, Promise<void>>} */
    this.coreSent = {};
    if (size) {
      this.workerWrappers = (async () => {
        const workerWrappers = [];
        for (let i = 0; i < size; i++) {
          const worker = createWorker();
          const wrapper = new WorkerWrapper(worker);
          workerWrappers.push(wrapper);
          finalizationRegistry.register(wrapper, worker, wrapper);
        }
        return workerWrappers;
      })();
    }
  }

  /**
   * A JPEG display job (GeoTIFFImage.readRGBForDisplay): an ImageBitmap, which
   * the caller closes, or RGBA or RGB bytes.
   * @overload
   * @param {number} compression
   * @param {import('./compression/basedecoder.js').BaseDecoderParameters} decoderParameters
   * @param {true} display
   * @returns {{ decode: (buffer: ArrayBufferLike) => Promise<ArrayBufferLike|ImageBitmap> }}
   */
  /**
   * @overload
   * @param {number} compression
   * @param {import('./compression/basedecoder.js').BaseDecoderParameters} decoderParameters
   * @returns {import('./geotiff.js').DecoderWorker}
   */
  /**
   * @param {number} compression
   * @param {import('./compression/basedecoder.js').BaseDecoderParameters} decoderParameters
   * @param {true} [display]
   * @returns {{ decode: (buffer: ArrayBufferLike) => Promise<ArrayBufferLike|ImageBitmap> }}
   */
  bindParameters(compression, decoderParameters, display) {
    return {
      decode: async (buffer) => {
        if (preferWorker(compression) && this.workerWrappers) {
          // select the worker with the lowest jobCount
          const workerWrappers = await this.workerWrappers;
          const name = this.postsCore ? wasmModuleFor(compression) : undefined;
          if (name) {
            this.coreSent[name] ??= import('./wasm/index.js').then((m) => m.getCoreModule(name)).then((wasmModule) => {
              workerWrappers.forEach((w) => w.worker.postMessage({ name, wasmModule }));
            }).catch((error) => {
              delete this.coreSent[name]; // a later read retries
              throw error;
            });
            await this.coreSent[name];
          }
          // Destroyed meanwhile, or every worker has crashed: decode here instead.
          const live = workerWrappers.filter((w) => !w.state.failure);
          if (!this.workerWrappers || !live.length) {
            return (await getDecoder(compression, decoderParameters)).decode(buffer);
          }
          // select the live worker with the lowest jobCount
          const workerWrapper = live.reduce((a, b) => {
            return a.getJobCount() < b.getJobCount() ? a : b;
          });
          const { decoded } = await workerWrapper.submitJob({ compression, decoderParameters, buffer, display }, [buffer]);
          return decoded;
        } else {
          const decoder = await getDecoder(compression, decoderParameters);
          return decoder.decode(buffer);
        }
      },
    };
  }

  async destroy() {
    // Cleared first, so reads in flight decode on the main thread from here on.
    const { workerWrappers } = this;
    this.workerWrappers = null;
    if (workerWrappers) {
      (await workerWrappers).forEach((worker) => {
        finalizationRegistry.unregister(worker);
        worker.terminate();
      });
    }
  }
}

export default Pool;
