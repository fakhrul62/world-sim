// Texture library for the city view. Nothing here is a picture: every texture is worked out in code.
//  - pbr(name): surface materials (plaster, brick, asphalt, soil …) from the recipes in scans.js, cached.
//  - smoothNoise() / whiteNoise(): small tileable noise textures for shaders.
// Half-size textures are used automatically on the low / medium quality tiers.
import * as THREE from 'three/webgpu';
import { RECIPES } from './scans.js';

let tier = 'medium';
const cache = new Map();

export function setTextureTier(t) { tier = t; }

/** Names pbr() knows. */
export const PBR_NAMES = Object.keys(RECIPES);

// ---- the workshop: a few workers make the materials in the order they are asked for ------------
let pool = null;
const queue = [], waiting = new Map();
function order(name, size) {
  let job = waiting.get(name);
  if (job) return job.promise;
  job = {};
  job.promise = new Promise((done) => { job.done = done; });
  waiting.set(name, job);
  queue.push({ name, size });
  pool ??= Array.from({ length: Math.min(3, Math.max(1, (navigator.hardwareConcurrency || 4) - 2)) }, () => {
    const w = new Worker(new URL('./scanWorker.js', import.meta.url), { type: 'module' });
    w.onmessage = ({ data }) => { waiting.get(data.name).done(data); next(w); };
    w.onerror = (e) => { console.error('surface material failed', e.message); next(w); };
    w.idle = true;
    return w;
  });
  for (const w of pool) if (w.idle && queue.length) next(w);
  return job.promise;
}
function next(w) { const job = queue.shift(); w.idle = !job; if (job) w.postMessage(job); }
const sizeNow = () => (tier === 'low' || tier === 'medium' ? 512 : 1024);

/** The bytes of a finished material: { diff, nor, arm } as RGBA, size x size, first row at v = 0. */
export const scanPixels = (name) => order(name, sizeNow());

const byte = (v) => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));
function blank(name, kind) {
  const key = name + kind;
  let t = cache.get(key);
  if (t) return t;
  // a flat patch of the right average colour stands in until the workshop has delivered
  const S = sizeNow(), flat = kind === 'diff' ? [...RECIPES[name].mean.map(byte), 255] : kind === 'nor' ? [128, 128, 255, 255] : [235, 225, 0, 255];
  const px = new Uint8Array(S * S * 4);
  new Uint32Array(px.buffer).fill(new Uint32Array(Uint8Array.from(flat).buffer)[0]);
  t = new THREE.DataTexture(px, S, S, THREE.RGBAFormat);
  if (kind === 'diff') t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = tier === 'low' ? 4 : tier === 'medium' ? 8 : 16;
  t.needsUpdate = true;
  cache.set(key, t);
  order(name, S).then((out) => { t.image.data = out[kind]; t.needsUpdate = true; });
  return t;
}

/**
 * A surface material. Textures tile; scale them with the mesh UVs (1 uv unit = one tile,
 * which is roughly 2 m of real surface).
 * @returns {{ map: THREE.Texture, normalMap: THREE.Texture, armMap: THREE.Texture }}
 *   map = colour (sRGB), normalMap = OpenGL tangent-space normals, armMap = R ambient occlusion, G roughness, B metalness
 */
export function pbr(name, { normal = true, arm = false } = {}) {
  return { map: blank(name, 'diff'), normalMap: normal ? blank(name, 'nor') : null, armMap: arm ? blank(name, 'arm') : null };
}

let _smooth = null, _white = null;

/** 256px tileable value noise. R = large soft blobs, G = medium detail, B = fine grain. */
export function smoothNoise() {
  if (_smooth) return _smooth;
  const S = 256, data = new Uint8Array(S * S * 4);
  const layer = (cells) => {
    const g = new Float32Array(cells * cells);
    for (let i = 0; i < g.length; i++) g[i] = Math.random();
    const out = new Float32Array(S * S);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const fx = (x / S) * cells, fy = (y / S) * cells;
      const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
      const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
      const a = g[(y0 % cells) * cells + (x0 % cells)], b = g[(y0 % cells) * cells + ((x0 + 1) % cells)];
      const c = g[((y0 + 1) % cells) * cells + (x0 % cells)], d = g[((y0 + 1) % cells) * cells + ((x0 + 1) % cells)];
      out[y * S + x] = (a * (1 - sx) + b * sx) * (1 - sy) + (c * (1 - sx) + d * sx) * sy;
    }
    return out;
  };
  const fbm = (base) => { const a = layer(base), b = layer(base * 2), c = layer(base * 4); return a.map((v, i) => v * 0.57 + b[i] * 0.29 + c[i] * 0.14); };
  const r = fbm(4), g = fbm(12), b = fbm(40);
  for (let i = 0; i < S * S; i++) { data[i * 4] = r[i] * 255; data[i * 4 + 1] = g[i] * 255; data[i * 4 + 2] = b[i] * 255; data[i * 4 + 3] = 255; }
  _smooth = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  _smooth.wrapS = _smooth.wrapT = THREE.RepeatWrapping;
  _smooth.magFilter = THREE.LinearFilter; _smooth.minFilter = THREE.LinearMipmapLinearFilter;
  _smooth.generateMipmaps = true;
  _smooth.needsUpdate = true;
  return _smooth;
}

/** 128px uncorrelated noise (all channels independent). */
export function whiteNoise() {
  if (_white) return _white;
  const S = 128, data = new Uint8Array(S * S * 4);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 255;
  _white = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  _white.wrapS = _white.wrapT = THREE.RepeatWrapping;
  _white.magFilter = THREE.LinearFilter; _white.minFilter = THREE.LinearMipmapLinearFilter;
  _white.generateMipmaps = true;
  _white.needsUpdate = true;
  return _white;
}

/** Canvas helper: returns a repeating sRGB CanvasTexture drawn by `draw(ctx, size)`. */
export function canvasTexture(size, draw, { srgb = true, repeat = true } = {}) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  draw(c.getContext('2d'), size);
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}
