// The ground of a city patch: satellite photo download + the terrain mesh that wears it.
//
// From high up the ground is the photo. Lower down the photo keeps its local colour and gets real surface detail
// chosen by a material class map. At street level the photo is gone: scanned paving, grass and soil take over
// (uStreet), because a photo taken from above only shows smeared roofs, cars and shadows from there.
//
// API for other modules (city.groundSys):
//   classAt(x, z)             -> 'paved' | 'grass' | 'soil' | 'water' at a local position (metres)
//   classWeights(x, z, out?)  -> [paved, vegetation, soil, water] each 0..1
//   classTex                  DataTexture, RGBA = paved / vegetation / bare soil / water weights.
//                             Sample it with the weather uv (u east, v south; see wuvLocal in lib/surface.js).
//   patch                     { tex, cx, cz, size } = the sharp close-up photo (zoom 19) that is loaded around
//                             city.focus when the camera is low, or null while there is none. `tex` covers the
//                             square of `size` metres centred on (cx, cz); image row 0 is north (flipY texture).
//   uPatch, uPatchOn          TSL uniforms: vec3 (cx, cz, size) and 0..1 blend weight of the patch
//   baseZoom                  tile zoom of the base photo (17 or 18)
//
// Texture lookups per ground pixel (this is the most expensive shader of the app, keep it that way):
// low 5, medium 10, high / ultra 15, plus the shadow filter.
import * as THREE from 'three/webgpu';
import {
  texture, uv, vec2, vec3, float, uniform, positionLocal, normalLocal, normalView, positionViewDirection, transformNormalToView,
  dot, mix, smoothstep, pow, max, min, abs, normalize,
} from 'three/tsl';
import { DEG, lonToTile, latToTile, clamp } from '../core/geo.js';
import { DEM_N } from './city.js';
import { weatherSurface } from './lib/surface.js';
import { pbr, smoothNoise } from './lib/textures.js';

const IMG_URL = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
const mppAt = (lat, z) => (156543.03392 * Math.cos(lat * DEG)) / 2 ** z;   // metres per tile pixel
const PATCH_Z = 19;            // sharpest zoom that exists for most of the world
const FETCHES = 12;            // concurrent tile downloads
const TILE_FINE = 19, TILE_COARSE = 67;   // metres per repeat of the detail textures (sized for a 80-400 m high camera)
const TILE_MICRO = 5.3;        // extra repeat for the lowest views (high / ultra only)
const ROT_C = Math.cos(0.6), ROT_S = Math.sin(0.6);   // the coarse layer is turned so the two repeats never line up
const sstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const byte = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

// ---- imagery tiles ---------------------------------------------------------------------------

let _probe = null;
/** Esri answers "Map data not yet available" with a flat light-grey tile (a 2521 byte JPEG) instead of an error. */
function looksEmpty(bmp) {
  if (!_probe) { const c = document.createElement('canvas'); c.width = c.height = 16; _probe = c.getContext('2d', { willReadFrequently: true }); }
  _probe.drawImage(bmp, 0, 0, 16, 16);
  const d = _probe.getImageData(0, 0, 16, 16).data, n = 256;
  let sr = 0, sg = 0, sb = 0, sq = 0, flat = 0;
  for (let i = 0; i < d.length; i += 4) {
    sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; sq += d[i + 1] * d[i + 1];
    if (Math.abs(d[i] - d[i + 1]) < 10 && Math.abs(d[i + 1] - d[i + 2]) < 10) flat++;
  }
  const m = sg / n, sd = Math.sqrt(Math.max(0, sq / n - m * m));
  return m > 185 && m < 228 && Math.abs(sr - sg) / n < 5 && Math.abs(sg - sb) / n < 5 && sd < 16 && flat > n * 0.85;
}

/** One imagery tile as an ImageBitmap, or null when it is missing, a placeholder, too slow or aborted. */
async function fetchTile(z, x, y, outer) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  const stop = () => ctl.abort();
  outer?.addEventListener('abort', stop, { once: true });
  try {
    if (outer?.aborted) return null;
    const r = await fetch(IMG_URL(z, x, y), { signal: ctl.signal });
    if (!r.ok) return null;
    const blob = await r.blob();
    if (blob.size === 2521) return null;
    const bmp = await createImageBitmap(blob);
    if (blob.size < 7000 && looksEmpty(bmp)) { bmp.close(); return null; }
    return bmp;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', stop);
  }
}

/**
 * Paints imagery into a square canvas. (left, top) is the corner of the wanted square in global pixel
 * coordinates of zoom z, `span` its size in those pixels, W the canvas size. A tile that does not exist
 * at z is taken from its parent tile (down to minZoom) and enlarged.
 * @returns {Promise<{ total, drawn, native }>} tiles wanted / painted / painted at the full zoom
 */
async function paintImagery(g, z, left, top, span, W, { signal = null, alive = () => true, onTile = null, minZoom = z - 2, centreFirst = false } = {}) {
  const scale = W / span;
  const tx0 = Math.floor(left / 256), tx1 = Math.floor((left + span) / 256);
  const ty0 = Math.floor(top / 256), ty1 = Math.floor((top + span) / 256);
  const jobs = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) jobs.push([tx, ty]);
  if (centreFirst) {
    const mx = (tx0 + tx1) / 2, my = (ty0 + ty1) / 2;
    jobs.sort((a, b) => Math.hypot(a[0] - mx, a[1] - my) - Math.hypot(b[0] - mx, b[1] - my));
  }
  const parents = new Map();           // four children share one parent download
  const parent = (pz, px, py) => {
    const key = `${pz}/${px}/${py}`;
    let p = parents.get(key);
    if (!p) parents.set(key, (p = fetchTile(pz, px, py, signal)));
    return p;
  };
  const stat = { total: jobs.length, drawn: 0, native: 0 };
  let next = 0;
  const worker = async () => {
    while (next < jobs.length && alive()) {
      const [tx, ty] = jobs[next++];
      const dx = (tx * 256 - left) * scale, dy = (ty * 256 - top) * scale, ds = 256 * scale + 0.6;
      const bmp = await fetchTile(z, tx, ty, signal);
      if (bmp) {
        if (alive()) { g.drawImage(bmp, dx, dy, ds, ds); stat.drawn++; stat.native++; }
        bmp.close();
      } else {
        for (let k = 1; z - k >= minZoom && alive(); k++) {
          const pb = await parent(z - k, tx >> k, ty >> k);
          if (!pb) continue;
          const s = 256 >> k, m = (1 << k) - 1;
          if (alive()) { g.drawImage(pb, (tx & m) * s, (ty & m) * s, s, s, dx, dy, ds, ds); stat.drawn++; }
          break;
        }
      }
      onTile?.(stat);
    }
  };
  await Promise.all(Array.from({ length: Math.min(FETCHES, jobs.length) }, worker));
  for (const p of parents.values()) p.then((b) => b?.close());
  return stat;
}

// ---- detail textures (shared by every city of the session) --------------------------------------
// Two small packs built once from the photographed materials, so one lookup serves every ground class:
//   detail  R paved, G vegetation, B bare soil = brightness of the material relative to its own mean
//           (128 = same as the mean), A = smooth noise that decides where puddles form
//   normal  RG = paved surface tilt (x, z), BA = soil tilt (x, z), 128 = flat

const LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) { const c = i / 255; LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }

/** Brightness of a material photo divided by its own slowly varying mean (so it averages 1 and tiles quietly). */
function lumRatio(px, S) {
  const n = S * S, L = new Float32Array(n), C = 4, bs = S / C, cell = new Float32Array(C * C);
  for (let i = 0; i < n; i++) L[i] = 0.3 * LIN[px[i * 4]] + 0.59 * LIN[px[i * 4 + 1]] + 0.11 * LIN[px[i * 4 + 2]] + 1e-4;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) cell[((y / bs) | 0) * C + ((x / bs) | 0)] += L[y * S + x];
  for (let c = 0; c < cell.length; c++) cell[c] /= bs * bs;
  for (let y = 0; y < S; y++) {
    const fy = (y + 0.5) / bs - 0.5, y0 = Math.floor(fy), ty = fy - y0, ya = ((y0 % C) + C) % C, yb = (ya + 1) % C;
    for (let x = 0; x < S; x++) {
      const fx = (x + 0.5) / bs - 0.5, x0 = Math.floor(fx), tx = fx - x0, xa = ((x0 % C) + C) % C, xb = (xa + 1) % C;
      const lp = (cell[ya * C + xa] * (1 - tx) + cell[ya * C + xb] * tx) * (1 - ty) + (cell[yb * C + xa] * (1 - tx) + cell[yb * C + xb] * tx) * ty;
      L[y * S + x] /= lp;
    }
  }
  return L;
}

/** Standard deviation of a field after averaging it to a 128 x 128 grid (the scale the ground is seen at). */
function blockSD(F, S, mean) {
  const bl = S / 128, m = new Float32Array(128 * 128);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) m[((y / bl) | 0) * 128 + ((x / bl) | 0)] += F[y * S + x];
  let v = 0;
  for (let i = 0; i < m.length; i++) { const d = m[i] / (bl * bl) - mean; v += d * d; }
  return Math.sqrt(v / m.length);
}

/** Writes one detail channel from one or two material photos, with a known amount of contrast. */
function writeDetail(data, ch, S, A, B, target) {
  const one = A || B;
  if (!one) return;
  const n = S * S, F = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) { F[i] = A && B ? 0.5 * (A[i] + B[i]) : one[i]; mean += F[i]; }
  mean /= n;
  const gain = clamp(target / (blockSD(F, S, mean) || 1e-3), 0.5, 3);
  for (let i = 0; i < n; i++) data[i * 4 + ch] = byte(128 + (F[i] - mean) * gain * 127.5);
}

/** Writes the (x, z) tilt of a tangent-space normal map into two channels. Image "up" is north (-z). */
function writeNormal(data, ch, S, px, target) {
  if (!px) return;
  const n = S * S, X = new Float32Array(n), Y = new Float32Array(n);
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { X[i] = px[i * 4] / 127.5 - 1; Y[i] = 1 - px[i * 4 + 1] / 127.5; mx += X[i]; my += Y[i]; }
  mx /= n; my /= n;
  const rms = Math.hypot(blockSD(X, S, mx), blockSD(Y, S, my));
  const gain = clamp(target / (rms || 1e-3), 0.5, 4);
  for (let i = 0; i < n; i++) {
    data[i * 4 + ch] = byte(128 + (X[i] - mx) * gain * 127);
    data[i * 4 + ch + 1] = byte(128 + (Y[i] - my) * gain * 127);
  }
}

/** Tileable two-octave value noise into the alpha channel, spread over 0.35 .. 0.95. */
function hollowNoise(data, S) {
  const field = (cells) => {
    const g = new Float32Array(cells * cells);
    for (let i = 0; i < g.length; i++) g[i] = Math.random();
    const out = new Float32Array(S * S), k = cells / S;
    for (let y = 0; y < S; y++) {
      const fy = y * k, y0 = fy | 0, ty = fy - y0, sy = ty * ty * (3 - 2 * ty), ra = (y0 % cells) * cells, rb = ((y0 + 1) % cells) * cells;
      for (let x = 0; x < S; x++) {
        const fx = x * k, x0 = fx | 0, tx = fx - x0, sx = tx * tx * (3 - 2 * tx), xa = x0 % cells, xb = (x0 + 1) % cells;
        out[y * S + x] = (g[ra + xa] * (1 - sx) + g[ra + xb] * sx) * (1 - sy) + (g[rb + xa] * (1 - sx) + g[rb + xb] * sx) * sy;
      }
    }
    return out;
  };
  const a = field(12), b = field(24);
  let lo = 1, hi = 0;
  for (let i = 0; i < a.length; i++) { const v = (a[i] = a[i] * 0.62 + b[i] * 0.38); if (v < lo) lo = v; if (v > hi) hi = v; }
  for (let i = 0; i < a.length; i++) data[i * 4 + 3] = (0.35 + (0.6 * (a[i] - lo)) / (hi - lo || 1)) * 255;
}

let _packs = null;
function detailPacks(tier) {
  if (_packs) return _packs;
  const big = tier === 'high' || tier === 'ultra';
  const S = big ? 1024 : 512, sfx = big ? '' : '_512';
  const dd = new Uint8Array(S * S * 4).fill(128), nd = new Uint8Array(S * S * 4).fill(128);
  hollowNoise(dd, S);
  const make = (data) => {
    const t = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = tier === 'low' ? 1 : big ? 4 : 2;
    t.needsUpdate = true;
    return t;
  };
  const detail = make(dd), normal = make(nd);

  // the packs start neutral (flat ground) and fill in when the material photos have arrived
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const cg = cv.getContext('2d', { willReadFrequently: true });
  const pixels = (name, kind) => new Promise((res) => {
    const img = new Image();
    img.onload = () => { try { cg.drawImage(img, 0, 0, S, S); res(cg.getImageData(0, 0, S, S).data); } catch { res(null); } };
    img.onerror = () => res(null);
    img.src = `/textures/pbr/${name}_${kind}${sfx}.jpg`;
  });
  const ready = Promise.all([
    pixels('dirty_concrete', 'diff'), pixels('concrete_floor_01', 'diff'),      // paved: stains + aggregate
    pixels('leafy_grass', 'diff'), pixels('sparse_grass', 'diff'),              // vegetation: leaves + tufts
    pixels('park_dirt', 'diff'), pixels('dirt_floor', 'diff'),                  // bare soil
    pixels('dirty_concrete', 'nor'), pixels('park_dirt', 'nor'),
  ]).then((im) => {
    const ratio = (p) => (p ? lumRatio(p, S) : null);
    writeDetail(dd, 0, S, ratio(im[0]), ratio(im[1]), 0.09);
    writeDetail(dd, 1, S, ratio(im[2]), ratio(im[3]), 0.17);
    writeDetail(dd, 2, S, ratio(im[4]), ratio(im[5]), 0.13);
    detail.needsUpdate = true;
    writeNormal(nd, 0, S, im[6], 0.05);
    writeNormal(nd, 2, S, im[7], 0.11);
    normal.needsUpdate = true;
  }).catch((e) => console.warn('ground: detail textures unavailable', e));
  return (_packs = { detail, normal, ready });
}

// ---- the ground --------------------------------------------------------------------------------

const ROAD_W = { motorway: 16, trunk: 14, primary: 13, secondary: 11, tertiary: 10, minor: 8, service: 5, path: 2.5, track: 3.5 };
const CLASS_NAMES = ['paved', 'grass', 'soil', 'water'];

export class Ground {
  constructor(city) {
    this.city = city;
    this.disposed = false;
    this.baseZoom = 17;
    this.baseMpp = 1;                  // metres per pixel of the base photo as stored
    this.classTex = null; this.classData = null; this.classN = 0;
    this.patchTex = null;
    this.uPatch = uniform(new THREE.Vector3(0, 0, 600));   // centre x, centre z, size (m) of the sharp patch
    this.uPatchOn = uniform(0);
    this.uStreet = uniform(0);         // 1 = camera at street level (scanned materials) .. 0 = high up (photo)
    this._patch = null; this._job = null; this._fail = null;
    this._tick = 0; this._lastStart = -1e9; this._fx = 1e9; this._fz = 1e9;
  }

  get patch() { return this._patch; }

  /** Downloads the photo for the whole patch. Must set city.photo, city.photoW, city.photoCanvas, city.photoTex. */
  async loadPhoto(onProgress) {
    const city = this.city, { lat, lon, half } = city, tier = city.app.quality.tier;
    try { detailPacks(tier); } catch (e) { console.warn('ground: detail textures unavailable', e); }
    // zoom 18 when it fits the 4096 px canvas (or nearly: shrunk a little it still beats zoom 17 by far)
    const z = (2 * half) / mppAt(lat, 18) <= 4096 * 1.4 ? 18 : 17;
    const mpp = mppAt(lat, z);
    const span = (2 * half) / mpp;                                   // source pixels across the patch
    const W = Math.min(4096, Math.ceil(span));
    this.baseZoom = z;
    this.baseMpp = (2 * half) / W;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = W;
    const g = canvas.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#39422f';
    g.fillRect(0, 0, W, W);
    const cx = lonToTile(lon, z) * 256, cy = latToTile(lat, z) * 256;
    let done = 0;
    try {
      await paintImagery(g, z, cx - span / 2, cy - span / 2, span, W, { minZoom: z - 2, onTile: (s) => onProgress?.(++done / s.total) });
    } catch (e) { console.warn('ground: imagery download failed', e); }
    city.photoW = W;
    city.photo = g.getImageData(0, 0, W, W).data;
    city.photoCanvas = canvas;
    const t = new THREE.CanvasTexture(canvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = tier === 'low' ? 2 : tier === 'medium' ? 4 : 8;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    city.photoTex = t;
  }

  /** Builds the terrain mesh. Must set city.ground (the mesh). Vertices sit exactly on the DEM samples. */
  build() {
    const city = this.city, { half } = city;
    const G = DEM_N - 1, w = G + 1;
    const pos = [], uvs = [], idx = [];
    for (let j = 0; j <= G; j++) for (let i = 0; i <= G; i++) {
      const x = -half + (2 * half * i) / G, z = -half + (2 * half * j) / G;
      pos.push(x, city.heightAt(x, z), z);
      uvs.push(i / G, 1 - j / G);
    }
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) {
      const a = j * w + i, b = a + 1, c = a + w, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
    // skirt hides any crack against the surrounding map tiles
    const base = pos.length / 3;
    const ring = [];
    for (let i = 0; i <= G; i++) ring.push(i);
    for (let j = 1; j <= G; j++) ring.push(j * w + G);
    for (let i = G - 1; i >= 0; i--) ring.push(G * w + i);
    for (let j = G - 1; j >= 1; j--) ring.push(j * w);
    ring.forEach((v) => { pos.push(pos[v * 3], pos[v * 3 + 1] - 60, pos[v * 3 + 2]); uvs.push(uvs[v * 2], uvs[v * 2 + 1]); });
    for (let k = 0; k < ring.length; k++) {
      const a = ring[k], b = ring[(k + 1) % ring.length], c = base + k, d = base + ((k + 1) % ring.length);
      idx.push(a, b, c, b, d, c);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();

    this._buildClassMap();
    this._makePatch();
    let mat;
    try {
      mat = this._material();
    } catch (e) {
      // never leave the city without a ground: fall back to the plain photo
      console.warn('ground: detail material failed, using the plain photo', e);
      mat = new THREE.MeshLambertNodeMaterial({ side: THREE.DoubleSide });
      mat.colorNode = texture(city.photoTex, uv()).rgb.mul(city.weatherDim(vec2(uv().x, uv().y.oneMinus())));
    }
    city.groundMat = mat;
    city.ground = new THREE.Mesh(geo, mat);
    city.ground.receiveShadow = true;
    city.group.add(city.ground);
  }

  // ---- material classes -------------------------------------------------------------------

  /** Class map over the patch from the photo colour and the map data (row 0 = north, like the weather map). */
  _buildClassMap() {
    const city = this.city, half = city.half, tier = city.app.quality.tier;
    const N = tier === 'high' || tier === 'ultra' ? 1024 : 512;
    const data = new Uint8Array(N * N * 4);
    for (let i = 0; i < data.length; i += 4) data[i] = 255;           // paved until shown otherwise
    try {
      const osm = city.osm || {};
      const c = document.createElement('canvas');
      c.width = c.height = N;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.imageSmoothingQuality = 'high';
      g.drawImage(city.photoCanvas, 0, 0, N, N);
      const ph = g.getImageData(0, 0, N, N).data;                     // photo averaged per class texel

      const k = N / (2 * half), P = (v) => (v + half) * k;
      const ringPath = (r) => { g.moveTo(P(r[0]), P(r[1])); for (let i = 2; i + 1 < r.length; i += 2) g.lineTo(P(r[i]), P(r[i + 1])); g.closePath(); };
      const poly = (p) => { if (!p?.ring || p.ring.length < 6) return; g.beginPath(); ringPath(p.ring); for (const h of p.holes || []) if (h.length >= 6) ringPath(h); g.fill('evenodd'); };
      const line = (pts, wm) => {
        if (!pts || pts.length < 4) return;
        g.lineWidth = Math.max(1.4, wm * k);
        g.beginPath(); g.moveTo(P(pts[0]), P(pts[1]));
        for (let i = 2; i + 1 < pts.length; i += 2) g.lineTo(P(pts[i]), P(pts[i + 1]));
        g.stroke();
      };
      const wipe = () => {
        g.globalCompositeOperation = 'source-over'; g.fillStyle = '#000'; g.fillRect(0, 0, N, N);
        g.globalCompositeOperation = 'lighter'; g.lineCap = g.lineJoin = 'round';     // channels add up independently
      };

      // layer A: R = roads and buildings, G = mapped vegetation, B = water
      wipe();
      g.fillStyle = '#00ff00';
      for (const p of osm.green || []) if (p.cls === 'grass' || p.cls === 'wood' || p.cls === 'wetland' || p.sub === 'park') poly(p);
      g.fillStyle = g.strokeStyle = '#0000ff';
      for (const p of osm.water || []) poly(p);
      for (const ww of osm.waterways || []) if (ww.cls === 'river' || ww.cls === 'canal') line(ww.pts, ww.cls === 'river' ? 10 : 5);
      g.fillStyle = '#ff0000';
      for (const b of osm.buildings || []) poly(b);
      for (const r of osm.roads || []) {
        if (r.brunnel === 'tunnel' || r.cls === 'track' || r.surface === 'unpaved') continue;
        g.strokeStyle = r.cls === 'path' ? '#990000' : '#ff0000';
        line(r.pts, ROAD_W[r.cls] || 6);
      }
      const A = g.getImageData(0, 0, N, N).data;

      // layer B: R = mapped bare ground (sand, rock, fields, dirt tracks)
      wipe();
      for (const p of osm.green || []) {
        const s = p.cls === 'sand' ? '#ff0000' : p.cls === 'rock' ? '#990000' : p.cls === 'farmland' ? '#700000' : null;
        if (s) { g.fillStyle = s; poly(p); }
      }
      g.strokeStyle = '#cc0000';
      for (const r of osm.roads || []) if (r.brunnel !== 'tunnel' && (r.cls === 'track' || r.surface === 'unpaved')) line(r.pts, ROAD_W[r.cls] || 4);
      const B = g.getImageData(0, 0, N, N).data;

      for (let i = 0; i < N * N; i++) {
        const o = i * 4, r = ph[o] / 255, gr = ph[o + 1] / 255, b = ph[o + 2] / 255;
        const lum = 0.3 * r + 0.59 * gr + 0.11 * b, mx = Math.max(r, gr, b), mn = Math.min(r, gr, b), sat = (mx - mn) / (mx + 0.02);
        const hard = A[o] / 255, gp = A[o + 1] / 255, wp = A[o + 2] / 255, sp = B[o] / 255;
        const greyish = (1 - sstep(0.08, 0.2, sat)) * sstep(0.3, 0.5, lum);       // bright and colourless: a path or a plaza
        let v = sstep(0.05, 0.28, ((gr - r) * 1.2 + (gr - b) * 0.8) / (lum + 0.05));        // green in the photo
        let s = sstep(0.16, 0.42, (r - b) / (lum + 0.05)) * (1 - v) * (1 - 0.5 * gp);       // warm brown in the photo
        v += (1 - v) * gp * 0.7 * (1 - greyish);
        s += (1 - s) * sp * 0.7 * (1 - greyish);
        // mapped roads and footprints are paved whatever colour the photo shows there (roofs, parked cars)
        v *= 1 - 0.7 * hard; s *= 1 - 0.9 * hard;
        s = Math.min(s, 1 - v);
        v *= 1 - wp; s *= 1 - wp;
        data[o] = Math.max(0, 1 - v - s - wp) * 255; data[o + 1] = v * 255; data[o + 2] = s * 255; data[o + 3] = wp * 255;
      }
    } catch (e) { console.warn('ground: class map failed, treating everything as paved', e); }
    const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
    tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    tex.needsUpdate = true;
    this.classTex = tex; this.classData = data; this.classN = N;
  }

  _classIndex(x, z) {
    const N = this.classN, h = this.city.half;
    const i = clamp(Math.floor(((x + h) / (2 * h)) * N), 0, N - 1), j = clamp(Math.floor(((z + h) / (2 * h)) * N), 0, N - 1);
    return (j * N + i) * 4;
  }

  /** Dominant ground material at a local position: 'paved' | 'grass' | 'soil' | 'water'. */
  classAt(x, z) {
    const d = this.classData;
    if (!d) return 'paved';
    const o = this._classIndex(x, z);
    let best = 0;
    for (let c = 1; c < 4; c++) if (d[o + c] > d[o + best]) best = c;
    return CLASS_NAMES[best];
  }

  /** Weights [paved, vegetation, soil, water], each 0..1, at a local position. */
  classWeights(x, z, out = [1, 0, 0, 0]) {
    const d = this.classData;
    if (!d) { out[0] = 1; out[1] = out[2] = out[3] = 0; return out; }
    const o = this._classIndex(x, z);
    for (let c = 0; c < 4; c++) out[c] = d[o + c] / 255;
    return out;
  }

  // ---- sharp close-up photo ------------------------------------------------------------------

  _makePatch() {
    const city = this.city, tier = city.app.quality.tier;
    const P = tier === 'low' ? 1024 : 2048;
    const c = document.createElement('canvas');
    c.width = c.height = P;
    const g = c.getContext('2d');
    g.fillStyle = '#39422f';
    g.fillRect(0, 0, P, P);
    // native zoom-19 resolution where possible; never smaller than a useful view (high latitudes)
    this.patchPx = P;
    this.patchSize = Math.min(Math.max(P * mppAt(city.lat, PATCH_Z), P === 1024 ? 300 : 420), 2 * city.half);
    this.patchMove = Math.min(150, this.patchSize * 0.25);        // re-centre after the view moved this far
    this.patchCtx = g;
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = tier === 'low' ? 2 : tier === 'medium' ? 4 : 8;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    this.patchTex = t;
  }

  _loadPatch(cx, cz) {
    const city = this.city, P = this.patchPx, size = this.patchSize, g = this.patchCtx;
    const job = (this._job = { cx, cz, ctl: new AbortController() });
    this._lastStart = performance.now();
    const alive = () => this._job === job && !this.disposed;
    const settle = (fail) => { if (this._job === job) this._job = null; if (fail && !this.disposed) this._fail = fail; };
    try {
      // start from the base photo, so a tile that fails to arrive just stays as soft as it was
      const kb = city.photoW / (2 * city.half);
      g.drawImage(city.photoCanvas, (cx - size / 2 + city.half) * kb, (cz - size / 2 + city.half) * kb, size * kb, size * kb, 0, 0, P, P);
    } catch { /* the canvas keeps whatever it had */ }
    const mpp = mppAt(city.lat, PATCH_Z), span = size / mpp;
    const left = lonToTile(city.lon, PATCH_Z) * 256 + cx / mpp - span / 2;
    const top = latToTile(city.lat, PATCH_Z) * 256 + cz / mpp - span / 2;
    // zoom 18 is only worth falling back to when the base photo is coarser than that
    const coarseBase = this.baseMpp > mpp * 2.4;
    paintImagery(g, PATCH_Z, left, top, span, P, { signal: job.ctl.signal, alive, minZoom: coarseBase ? PATCH_Z - 1 : PATCH_Z, centreFirst: true }).then((st) => {
      if (!alive()) return;
      if (st.native < st.total * 0.3 && !(coarseBase && st.drawn >= st.total * 0.5)) {
        // nothing sharper exists here (or the network is down): leave this spot alone for a while
        settle({ cx, cz, until: performance.now() + (st.drawn ? 180000 : 20000) });
        return;
      }
      settle(null);
      // the GPU copy is replaced in one go, together with the uniforms that say where it lies
      this.patchTex.needsUpdate = true;
      this.uPatch.value.set(cx, cz, size);
      this._patch = { tex: this.patchTex, cx, cz, size };
    }).catch(() => settle({ cx, cz, until: performance.now() + 20000 }));
  }

  // ---- material ------------------------------------------------------------------------------

  _material() {
    const city = this.city, tier = city.app.quality.tier;
    const low = tier === 'low', big = tier === 'high' || tier === 'ultra';
    const packs = detailPacks(tier);

    const xz = positionLocal.xz, guv = uv();
    const wuv = vec2(guv.x, guv.y.oneMinus());                       // weather / class map uv: v runs south
    const dist = positionLocal.sub(city.uCam).length();
    const near = smoothstep(250.0, 600.0, dist).oneMinus();          // 1 close .. 0 far

    // photo, with the sharp patch laid over it where that is loaded (soft edge)
    const base = texture(city.photoTex, guv).rgb;
    const puv = xz.sub(this.uPatch.xy).div(this.uPatch.z).add(0.5);
    const rim = max(abs(puv.x.sub(0.5)), abs(puv.y.sub(0.5)));
    const sharp = texture(this.patchTex, vec2(puv.x, puv.y.oneMinus())).rgb;
    // seen from high up the patch must vanish: it can come from another flight than the base photo
    const sharpW = smoothstep(0.4, 0.5, rim).oneMinus().mul(smoothstep(900.0, 1500.0, dist).oneMinus()).mul(this.uPatchOn);
    const photo = mix(base, sharp, sharpW);

    // material weights: the coarse class map, corrected per pixel by the colour actually seen
    const cls = texture(this.classTex, wuv);
    const lum = dot(photo, vec3(0.3, 0.59, 0.11));
    const cmax = max(photo.r, max(photo.g, photo.b)), cmin = min(photo.r, min(photo.g, photo.b));
    const sat = cmax.sub(cmin).div(cmax.add(0.02));
    const green = smoothstep(0.06, 0.26, photo.g.sub(max(photo.r, photo.b)).div(lum.add(0.02)));
    const grey = smoothstep(0.2, 0.42, sat).oneMinus().mul(smoothstep(0.05, 0.14, lum));
    const water = cls.a;
    const veg = cls.g.mul(grey.mul(0.8).oneMinus()).add(green.mul(cls.g.oneMinus())).mul(water.oneMinus()).clamp(0.0, 1.0);
    const soil = min(cls.b.mul(green.oneMinus()).mul(grey.mul(0.6).oneMinus()), veg.add(water).oneMinus()).max(0.0);
    const paved = veg.add(soil).add(water).oneMinus().clamp(0.0, 1.0);
    // at street level only the class map counts; noise frays its soft edges into tufts and bare patches
    const street = this.uStreet.mul(smoothstep(500.0, 950.0, dist).oneMinus());
    const fray = texture(smoothNoise(), xz.div(11.0));
    const cw = max(vec3(cls.r, cls.g, cls.b).add(vec3(0.0, fray.g.sub(0.5), fray.r.sub(0.5)).mul(vec3(cls.r, cls.g, cls.b).mul(vec3(cls.r, cls.g, cls.b).oneMinus()).mul(4.0)).mul(0.7)), 0.0);
    const cs = cw.mul(cw).mul(cw), sharpen = cs.div(cs.x.add(cs.y).add(cs.z).add(1e-4)).mul(water.oneMinus());
    const wts = mix(vec3(paved, veg, soil), sharpen, street);

    // surface detail: brightness of real materials relative to their mean, so the photo keeps its colour
    const uv1 = xz.div(low ? 26.0 : TILE_FINE);
    const d1 = texture(packs.detail, uv1);
    let dev = dot(d1.rgb.sub(0.502), wts).mul(2.0);
    let hollow = d1.a;
    let uv2 = null;
    if (!low) {
      uv2 = vec2(xz.x.mul(ROT_C).sub(xz.y.mul(ROT_S)), xz.x.mul(ROT_S).add(xz.y.mul(ROT_C))).div(TILE_COARSE);
      const d2 = texture(packs.detail, uv2);
      dev = dev.add(dot(d2.rgb.sub(0.502), wts).mul(1.6));
      hollow = d1.a.add(d2.a).mul(0.5);
    }
    if (big) {
      const d0 = texture(packs.detail, vec2(xz.y, xz.x.mul(-1.0)).div(TILE_MICRO));
      dev = dev.add(dot(d0.rgb.sub(0.502), wts).mul(smoothstep(70.0, 220.0, dist).oneMinus().mul(1.6)));
      // street-walk ultra-fine sand / gravel / grass grain (0..45 m)
      const dUltra = texture(packs.detail, xz.div(1.35));
      dev = dev.add(dot(dUltra.rgb.sub(0.502), wts).mul(smoothstep(8.0, 48.0, dist).oneMinus().mul(1.9)));
    }
    // the photo's baked shadows fight the real ones up close: lift what is darker than its material should be
    const floorL = dot(wts, vec3(0.075, 0.035, 0.06));
    const lift = floorL.div(lum.add(0.004)).clamp(1.0, 2.0);
    const flat = mix(photo.mul(mix(float(1.0), lift, near.mul(0.8))), this._streetAlbedo(xz, wts, fray, water, low), street);
    // bright grains lean warm, dark ones cool, as sunlit and shaded bits of a real surface do
    // (the stacked repeats are limited so a dark leaf on a dark stain never punches a black hole)
    const albedo = flat.mul(vec3(1.12, 1.0, 0.8).mul(dev.clamp(-0.6, 0.9).mul(near).mul(low ? 1.0 : street.mul(0.65).oneMinus())).add(1.0)).max(0.0);

    // weather. Soil soaks up the most water and turns to dark mud.
    const wetDark = dot(wts, vec3(0.3, 0.2, 0.55)).add(water.mul(0.1));
    const pools = dot(wts, vec3(1.0, 0.12, 0.6));
    // the shared puddles cost three more lookups, too much for this full-screen shader on small GPUs
    const s = weatherSurface(city, albedo, { wuv, puddles: big ? pools : 0, wetDark, gloss: 0.04 });
    let color = s.color, spec = s.specular, shin = s.shininess;
    if (!big) {
      const puddle = smoothstep(-0.05, 0.1, s.wet.mul(0.46).sub(hollow.sub(0.22))).mul(pools);
      const fres = pow(dot(normalView, positionViewDirection).clamp(0.0, 1.0).oneMinus(), 3.0).mul(0.75).add(0.1);
      color = mix(color, color.mul(0.42).add(city.uSky.mul(fres)), puddle);
      spec = spec.add(puddle.mul(0.6));
      shin = mix(shin, float(260.0), puddle);
    }
    spec = spec.add(wts.z.mul(s.wet).mul(0.22)).add(water.mul(0.3));
    shin = mix(shin, float(110.0), water);

    const mat = new THREE.MeshPhongNodeMaterial({ side: THREE.DoubleSide });
    mat.colorNode = color;
    mat.specularNode = spec;
    mat.shininessNode = shin;

    // relief of paving and soil from the packed normal maps (uses only the raw class map, not the weather)
    if (!low) {
      const w2 = vec2(cls.r, cls.b.add(cls.g.mul(0.7)));
      const n1 = texture(packs.normal, uv1);
      let tilt = n1.rg.sub(0.502).mul(w2.x).add(n1.ba.sub(0.502).mul(w2.y));
      if (big) {
        const n2 = texture(packs.normal, uv2);
        const t2 = n2.rg.sub(0.502).mul(w2.x).add(n2.ba.sub(0.502).mul(w2.y));
        // back from the turned texture frame to (x, z)
        tilt = tilt.add(vec2(t2.x.mul(ROT_C).add(t2.y.mul(ROT_S)), t2.y.mul(ROT_C).sub(t2.x.mul(ROT_S))));
        // close-up sand/gravel/pavement micro-relief for street walking
        const n3 = texture(packs.normal, xz.div(1.35));
        const t3 = n3.rg.sub(0.502).mul(w2.x).add(n3.ba.sub(0.502).mul(w2.y));
        tilt = tilt.add(t3.mul(smoothstep(8.0, 48.0, dist).oneMinus().mul(1.25)));
      }
      tilt = tilt.mul(near.mul(2.8));
      mat.normalNode = transformNormalToView(normalize(vec3(normalLocal.x.add(tilt.x), normalLocal.y, normalLocal.z.add(tilt.y))));
    }
    return mat;
  }

  /** Colour of the scanned street-level materials: paving, grass, bare soil, and plain water where the map has some. */
  _streetAlbedo(xz, wts, fray, water, low) {
    const colour = [vec3(0.34, 0.325, 0.3), vec3(0.105, 0.155, 0.045), vec3(0.27, 0.2, 0.125)];       // means, linear
    let c = colour[0].mul(wts.x).add(colour[1].mul(wts.y)).add(colour[2].mul(wts.z));
    if (!low) {
      // scan / its own mean x the colour above, so the three sit together whatever light they were taken in
      const scan = (name, m, mean, k) => mix(vec3(1.0), texture(pbr(name, { normal: false }).map, xz.div(m)).rgb.div(vec3(...mean)).min(2.4), k);
      c = colour[0].mul(scan('concrete_floor_01', 3.4, [0.184, 0.15, 0.101], 0.85)).mul(wts.x)
        .add(colour[1].mul(scan('sparse_grass', 2.7, [0.079, 0.048, 0.0125], vec3(0.75, 0.9, 0.35))).mul(wts.y))
        .add(colour[2].mul(scan('park_dirt', 3.1, [0.192, 0.129, 0.046], 0.8)).mul(wts.z));
    }
    // large soft patches keep the repeat from showing
    return mix(c.mul(fray.g.sub(0.5).mul(0.55).add(1.0)), vec3(0.05, 0.085, 0.085), water);
  }

  // ---- per frame -----------------------------------------------------------------------------

  /** Keeps the sharp patch under the view when the camera is low. Never blocks: all work is async. */
  update(dt) {
    if (this.disposed || !this.patchTex) return;
    const city = this.city;
    this.uStreet.value = 1 - sstep(110, 380, city.camAlt);
    if (this._patch && this.uPatchOn.value < 1) this.uPatchOn.value = Math.min(1, this.uPatchOn.value + dt * 1.5);
    this._tick += dt;
    if (this._tick < 0.4) return;
    this._tick = 0;
    const lim = Math.max(0, city.half - this.patchSize / 2);
    const fx = clamp(city.focus.x, -lim, lim), fz = clamp(city.focus.z, -lim, lim);
    const moved = Math.hypot(fx - this._fx, fz - this._fz);
    this._fx = fx; this._fz = fz;
    const job = this._job;
    if (job) {
      // the view has left the area being fetched: drop it, the next quiet moment starts a new one
      if (Math.hypot(fx - job.cx, fz - job.cz) > this.patchSize * 0.4) { job.ctl.abort(); this._job = null; }
      return;
    }
    if (city.camAlt > 700 || moved > 30) return;                  // too high, or still flying
    const now = performance.now();
    if (now - this._lastStart < 1500) return;
    const p = this._patch, f = this._fail;
    if (p && Math.hypot(fx - p.cx, fz - p.cz) < this.patchMove) return;
    if (f && now < f.until && Math.hypot(fx - f.cx, fz - f.cz) < 300) return;
    this._loadPatch(fx, fz);
  }

  dispose() {
    this.disposed = true;
    this._job?.ctl.abort();
    this._job = null; this._patch = null;
    this.patchTex?.dispose();
    this.classTex?.dispose();
  }
}
