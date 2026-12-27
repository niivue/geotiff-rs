/** @import BaseDecoder, {BaseDecoderParameters} from "./basedecoder.js" */

/**
 * @typedef {Object} RegistryEntry
 * @property {function():Promise<typeof BaseDecoder>} importFn
 * @property {function(import("../imagefiledirectory.js").ImageFileDirectory):Promise<BaseDecoderParameters>} decoderParameterFn
 * @property {boolean} preferWorker
 * @property {'core'} [wasmModule] WASM module a built-in decoder needs
 */

/** @type {Map<number | undefined, RegistryEntry>} */
const registry = new Map();
let registryVersion = 0;

/** @returns {number} */
export function getRegistryVersion() {
  return registryVersion;
}

/**
 * WASM module a built-in decoder needs in a Pool worker, or undefined (JS
 * codecs, custom decoders registered with addDecoder).
 * @param {number|undefined} compression
 * @returns {'core'|undefined}
 */
export function wasmModuleFor(compression) {
  return registry.get(compression)?.wasmModule;
}

/**
 * Default decoder parameter retrieval function
 * @param {import("../imagefiledirectory.js").ImageFileDirectory} fileDirectory
 * @returns {Promise<BaseDecoderParameters>}
 */
async function defaultDecoderParameterFn(fileDirectory) {
  const isTiled = !fileDirectory.hasTag('StripOffsets');
  return /** @type {BaseDecoderParameters} */ ({
    tileWidth: isTiled
      ? await fileDirectory.loadValue('TileWidth')
      : await fileDirectory.loadValue('ImageWidth'),
    // Strips: RowsPerStrip may be 2**32-1; no strip holds more rows than the image.
    tileHeight: isTiled
      ? await fileDirectory.loadValue('TileLength')
      : Math.min(
        Number(await fileDirectory.loadValue('RowsPerStrip') || Infinity),
        Number(await fileDirectory.loadValue('ImageLength')),
      ),
    planarConfiguration: await fileDirectory.loadValue('PlanarConfiguration'),
    bitsPerSample: await fileDirectory.loadValue('BitsPerSample'),
    predictor: await fileDirectory.loadValue('Predictor') || 1,
  });
}

/**
 * Register a decoder for a specific compression method or a range of compressions
 * @param {(number|undefined|(number|undefined)[])} cases ids of the compression methods to register for
 * @param {function():Promise<typeof BaseDecoder>} importFn the function to import the decoder
 * @param {function(import("../imagefiledirectory.js").ImageFileDirectory):Promise<BaseDecoderParameters>} decoderParameterFn
 * @param {boolean} preferWorker_ Whether to prefer running the decoder in a worker
 */
export function addDecoder(cases, importFn, decoderParameterFn = defaultDecoderParameterFn, preferWorker_ = true) {
  if (!Array.isArray(cases)) {
    cases = [cases]; // eslint-disable-line no-param-reassign
  }
  cases.forEach((c) => {
    registry.set(c, { importFn, decoderParameterFn, preferWorker: preferWorker_ });
  });
  registryVersion++;
}

/**
 * Get the required decoder parameters for a specific compression method
 * @param {number|undefined} compression
 * @param {import('../imagefiledirectory.js').ImageFileDirectory} fileDirectory
 */
export async function getDecoderParameters(compression, fileDirectory) {
  if (!registry.has(compression)) {
    throw new Error(`Unknown compression method identifier: ${compression}`);
  }
  const { decoderParameterFn } = /** @type {RegistryEntry} */ (registry.get(compression));
  return decoderParameterFn(fileDirectory);
}

/**
 * Get a decoder for a specific compression and parameters
 * @param {number} compression the compression method identifier
 * @param {BaseDecoderParameters} decoderParameters the parameters for the decoder
 * @returns {Promise<import('./basedecoder.js').default>}
 */
export async function getDecoder(compression, decoderParameters) {
  if (!registry.has(compression)) {
    throw new Error(`Unknown compression method identifier: ${compression}`);
  }
  const { importFn } = /** @type {RegistryEntry} */ (registry.get(compression));
  const Decoder = await importFn();
  return new Decoder(decoderParameters);
}

/**
 * Whether to prefer running the decoder in a worker
 * @param {number|undefined} compression the compression method identifier
 * @returns {boolean}
 */
export function preferWorker(compression) {
  if (!registry.has(compression)) {
    throw new Error(`Unknown compression method identifier: ${compression}`);
  }
  return /** @type {RegistryEntry} */ (registry.get(compression)).preferWorker;
}

const defaultDecoderDefinitions = [
  // No compression
  {
    cases: [undefined, 1],
    importFn: () => import('./raw.js').then((m) => m.default),
    preferWorker: false,
  },
  // LZW
  {
    cases: 5,
    importFn: () => import('./wasmcodec.js').then((m) => m.LzwDecoder),
    wasmModule: 'core',
  },
  // Old-style JPEG
  {
    cases: 6,
    importFn: () => {
      throw new Error('old style JPEG compression is not supported.');
    },
  },
  // JPEG
  {
    cases: 7,
    importFn: () => import('./jpegwasm.js').then((m) => m.default),
    wasmModule: 'core',
    /**
     * @param {import("../imagefiledirectory.js").ImageFileDirectory} fileDirectory
     */
    decoderParameterFn: async (fileDirectory) => {
      return {
        ...await defaultDecoderParameterFn(fileDirectory),
        JPEGTables: await fileDirectory.loadValue('JPEGTables'),
        photometricInterpretation: fileDirectory.getValue('PhotometricInterpretation'),
      };
    },
  },
  // Deflate / Adobe Deflate
  {
    cases: [8, 32946],
    importFn: () => import('./wasmcodec.js').then((m) => m.DeflateDecoder),
    wasmModule: 'core',
  },
  // PackBits
  {
    cases: 32773,
    importFn: () => import('./wasmcodec.js').then((m) => m.PackbitsDecoder),
    wasmModule: 'core',
  },
  // LERC
  {
    cases: 34887,
    importFn: () => import('./lerc.js')
      .then(async (m) => {
        await m.zstd.init();
        return m;
      })
      .then((m) => m.default),
    /**
     * @param {import("../imagefiledirectory.js").ImageFileDirectory} fileDirectory
     */
    decoderParameterFn: async (fileDirectory) => {
      return {
        ...await defaultDecoderParameterFn(fileDirectory),
        LercParameters: await fileDirectory.loadValue('LercParameters'),
      };
    },
  },
  // zstd
  {
    cases: 50000,
    importFn: () => import('./zstd.js')
      .then(async (m) => {
        await m.zstd.init();
        return m;
      })
      .then((m) => m.default),
  },
  // WebP Images
  {
    cases: 50001,
    importFn: () => import('./webimage.js').then((m) => m.default),
    /**
     * @param {import("../imagefiledirectory.js").ImageFileDirectory} fileDirectory
     */
    decoderParameterFn: async (fileDirectory) => {
      return {
        ...await defaultDecoderParameterFn(fileDirectory),
        samplesPerPixel: Number(await fileDirectory.loadValue('SamplesPerPixel')) || 4,
      };
    },
    preferWorker: false,
  },
];

// Add default decoders to registry (end-user may override with other implementations)
for (const decoderDefinition of defaultDecoderDefinitions) {
  const { cases, importFn, decoderParameterFn, preferWorker: preferWorker_, wasmModule } = decoderDefinition;
  addDecoder(cases, importFn, decoderParameterFn, preferWorker_);
  // Built-ins only: addDecoder keeps upstream's signature, so overrides carry none.
  for (const c of Array.isArray(cases) ? cases : [cases]) {
    /** @type {RegistryEntry} */ (registry.get(c)).wasmModule = /** @type {'core'|undefined} */ (wasmModule);
  }
}

// JPEG 2000: Aperio YCbCr (33003), Aperio RGB/MCT (33005), JPEG2000 (34712).
// No built-in codec: hosts register one (README "JPEG 2000"). Thrown in both
// callbacks so pooled reads reject before fetching tile data.
for (const code of [33003, 33005, 34712]) {
  const missing = () => {
    throw new Error(`JPEG 2000 (TIFF compression ${code}) has no built-in decoder; `
      + `register one with addDecoder(${code}, importFn, decoderParameterFn, false)`);
  };
  addDecoder(code, missing, missing, false);
}
