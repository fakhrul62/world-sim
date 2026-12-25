// Texture library for the city view.
//  - pbr(name): real photographed CC0 materials from Poly Haven (public/textures/pbr), cached.
//  - smoothNoise() / whiteNoise(): small tileable noise textures for shaders.
// Half-size files are used automatically on the low / medium quality tiers.
import * as THREE from 'three/webgpu';

let tier = 'medium';
const loader = new THREE.TextureLoader();
const cache = new Map();

export function setTextureTier(t) { tier = t; }

/** Names available in public/textures/pbr (see scripts/fetch-textures.mjs). */
export const PBR_NAMES = [
  'asphalt_02', 'asphalt_04', 'aerial_asphalt_01', 'concrete_floor_01', 'dirty_concrete', 'brushed_concrete', 'concrete_pavers',
  'brick_pavement_02', 'painted_plaster_wall', 'grey_plaster_02', 'damaged_plaster', 'plaster_brick_01', 'beige_wall_001',
  'blue_plaster_weathered', 'brick_wall_001', 'concrete_block_wall', 'corrugated_iron_02', 'rusty_corrugated_iron',
  'painted_metal_shutter', 'leafy_grass', 'sparse_grass', 'park_dirt', 'dirt_floor', 'brown_mud_02', 'mud_cracked_dry_03',
  'bark_brown_02', 'rubble', 'concrete_debris', 'gravel_concrete', 'rusty_metal_02', 'metal_plate', 'clay_roof_tiles_02',
  'coast_sand_01', 'forest_leaves_02', 'concrete_tile_facade',
];

function load(url, srgb) {
  let t = cache.get(url);
  if (t) return t;
  t = loader.load(url);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = tier === 'low' ? 4 : tier === 'medium' ? 8 : 16;
  cache.set(url, t);
  return t;
}

/**
 * A photographed material. Textures tile; scale them with the mesh UVs (1 uv unit = one tile,
 * which is roughly 2 m of real surface for these scans).
 * @returns {{ map: THREE.Texture, normalMap: THREE.Texture, armMap: THREE.Texture }}
 *   map = colour (sRGB), normalMap = OpenGL tangent-space normals, armMap = R ambient occlusion, G roughness, B metalness
 */
export function pbr(name, { normal = true, arm = false } = {}) {
  const s = tier === 'low' || tier === 'medium' ? '_512' : '';
  const base = `/textures/pbr/${name}`;
  return {
    map: load(`${base}_diff${s}.jpg`, true),
    normalMap: normal ? load(`${base}_nor${s}.jpg`, false) : null,
    armMap: arm ? load(`${base}_arm${s}.jpg`, false) : null,
  };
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
