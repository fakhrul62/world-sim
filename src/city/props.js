// Street furniture: lamp posts with light pools, utility poles and their wires, live traffic
// signals, bus shelters and the small things that stand in front of shops (carts, tea stalls,
// bins, benches …). Only what is near the view centre is drawn. Storms knock poles over and
// blow the light things away; blackouts switch lamps and signals off.
//
// Draw calls: lamps, lamp pools, poles, power lines, cable bundles, signals, signal glow,
// shelters and ONE baked mesh for every small prop (9 in total).
import * as THREE from 'three/webgpu';
import {
  attribute, instancedBufferAttribute, positionLocal, uv, vec3, vec4, uniform, mix, max, sin, hash, instanceIndex,
  smoothstep, length, dot, cross, normalLocal, varying,
} from 'three/tsl';
import { ChunkedInstances } from './lib/chunked.js';
import { weatherDim, wuvLocal } from './lib/surface.js';
import { Roads } from './roads.js';

const TIER = { low: 0.55, medium: 1, high: 1.5, ultra: 2 };
const HIDE_ABOVE = 800;

// What a street looks like depends on where it is. poles = [lowest, highest] road rank that
// carries overhead lines (null: cables are underground), tangle = share of spans that also
// carry telecom bundles, life = how busy the footpaths are with vendors and clutter.
const REGION = {
  sasia: { poles: [0, 4], tangle: 0.92, heavy: true, wood: false, xfmr: 6, mast: false, life: 0.42, planter: 0.05, cool: 0.25 },
  seasia: { poles: [0, 3], tangle: 0.85, heavy: true, wood: false, xfmr: 5, mast: false, life: 0.3, planter: 0.08, cool: 0.35 },
  japan: { poles: [0, 2], tangle: 0.75, heavy: false, wood: false, xfmr: 3, mast: true, life: 0.05, planter: 0.12, cool: 0.7 },
  namerica: { poles: [1, 2], tangle: 0.6, heavy: false, wood: true, xfmr: 5, mast: true, life: 0.09, planter: 0.22, cool: 0.55 },
  lamerica: { poles: [1, 3], tangle: 0.7, heavy: false, wood: false, xfmr: 5, mast: true, life: 0.22, planter: 0.1, cool: 0.4 },
  africa: { poles: [1, 2], tangle: 0.35, heavy: false, wood: true, xfmr: 7, mast: false, life: 0.26, planter: 0.04, cool: 0.4 },
  oceania: { poles: [1, 2], tangle: 0.4, heavy: false, wood: true, xfmr: 5, mast: true, life: 0.07, planter: 0.2, cool: 0.6 },
  europe: { poles: null, tangle: 0, heavy: false, wood: false, xfmr: 0, mast: false, life: 0.1, planter: 0.3, cool: 0.6 },
  other: { poles: null, tangle: 0, heavy: false, wood: false, xfmr: 0, mast: false, life: 0.12, planter: 0.15, cool: 0.5 },
};

function regionOf(city) {
  let c = null;
  try { c = city.app?.borders?.countryAt?.(city.lat, city.lon) ?? null; } catch (e) { c = null; }
  const iso = c?.iso3 ?? '', cont = c?.continent ?? '', lat = city.lat, lon = city.lon;
  let name;
  if (['BGD', 'IND', 'PAK', 'LKA', 'NPL', 'BTN'].includes(iso)) name = 'sasia';
  else if (['THA', 'VNM', 'IDN', 'PHL', 'MYS', 'KHM', 'LAO', 'MMR', 'TLS'].includes(iso)) name = 'seasia';
  else if (['JPN', 'KOR', 'TWN'].includes(iso)) name = 'japan';
  else if (iso === 'USA' || iso === 'CAN') name = 'namerica';
  else if (cont === 'North America' || cont === 'South America') name = 'lamerica';
  else if (cont === 'Europe') name = 'europe';
  else if (cont === 'Africa') name = 'africa';
  else if (cont === 'Oceania') name = 'oceania';
  else if (c) name = 'other';
  // no country under the point (coast, river mouth): guess from the position
  else name = lon > 60 && lon < 98 && lat > 5 && lat < 37 ? 'sasia' : lon > 92 && lon < 150 && lat > -11 && lat < 25 ? 'seasia'
    : lon < -30 ? (lat > 25 ? 'namerica' : 'lamerica') : 'other';
  return { name, iso };
}

function mulberry(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quadIndex(quads, Type = null) {
  const idx = Type ? new Type(quads * 6) : new Array(quads * 6);
  for (let q = 0; q < quads; q++) { const a = q * 4, o = q * 6; idx[o] = a; idx[o + 1] = a + 1; idx[o + 2] = a + 2; idx[o + 3] = a + 1; idx[o + 4] = a + 3; idx[o + 5] = a + 2; }
  return idx;
}

// ---- low-poly modelling: everything is a list of flat quads (a triangle repeats its last corner),
// so every mesh shares one index pattern and small props can be baked into a single buffer ----------

class Quads {
  constructor() { this.p = []; this.n = []; this.c = []; this.e = []; this.ex = 0; this.ey = 0; this.ez = 0; }

  /** Per-vertex extra for the quads that follow (lamp glow, signal lamp mask, "takes the tint" flag). */
  extra(x = 0, y = 0, z = 0) { this.ex = x; this.ey = y; this.ez = z; return this; }

  /** Corners in strip order: triangles (a, b, c) and (b, d, c); the front is where they run counter-clockwise. */
  quad(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, col) {
    let nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    let ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    let nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const L = Math.hypot(nx, ny, nz) || 1;
    nx /= L; ny /= L; nz /= L;
    this.p.push(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz);
    for (let k = 0; k < 4; k++) { this.n.push(nx, ny, nz); this.c.push(col[0], col[1], col[2]); this.e.push(this.ex, this.ey, this.ez); }
    return this;
  }

  /** Axis-aligned box; faces: x X (−x / +x), z Z, y (bottom) Y (top). */
  box(x0, y0, z0, x1, y1, z1, col, faces = 'xXzZY') {
    for (const f of faces) {
      if (f === 'X') this.quad(x1, y0, z1, x1, y0, z0, x1, y1, z1, x1, y1, z0, col);
      else if (f === 'x') this.quad(x0, y0, z0, x0, y0, z1, x0, y1, z0, x0, y1, z1, col);
      else if (f === 'Z') this.quad(x0, y0, z1, x1, y0, z1, x0, y1, z1, x1, y1, z1, col);
      else if (f === 'z') this.quad(x1, y0, z0, x0, y0, z0, x1, y1, z0, x0, y1, z0, col);
      else if (f === 'Y') this.quad(x0, y1, z1, x1, y1, z1, x0, y1, z0, x1, y1, z0, col);
      else if (f === 'y') this.quad(x0, y0, z0, x1, y0, z0, x0, y0, z1, x1, y0, z1, col);
    }
    return this;
  }

  /** Upright tapered prism with n sides around (cx, cz). */
  tube(r0, r1, y0, y1, n, col, cx = 0, cz = 0, cap = false, turn = 0) {
    for (let k = 0; k < n; k++) {
      const a0 = turn + (k / n) * Math.PI * 2, a1 = turn + ((k + 1) / n) * Math.PI * 2;
      const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      this.quad(cx + r0 * c1, y0, cz + r0 * s1, cx + r0 * c0, y0, cz + r0 * s0, cx + r1 * c1, y1, cz + r1 * s1, cx + r1 * c0, y1, cz + r1 * s0, col);
      if (cap) this.quad(cx, y1, cz, cx + r1 * c1, y1, cz + r1 * s1, cx + r1 * c0, y1, cz + r1 * s0, cx + r1 * c0, y1, cz + r1 * s0, col);
    }
    return this;
  }

  cone(r, y0, y1, n, col, cx = 0, cz = 0) {
    for (let k = 0; k < n; k++) {
      const a0 = (k / n) * Math.PI * 2, a1 = ((k + 1) / n) * Math.PI * 2;
      this.quad(cx + r * Math.cos(a1), y0, cz + r * Math.sin(a1), cx + r * Math.cos(a0), y0, cz + r * Math.sin(a0), cx, y1, cz, cx, y1, cz, col);
    }
    return this;
  }

  /** Flat ring in the x–y plane (a coil of spare cable hanging on a pole). */
  ring(cx, cy, z, r0, r1, n, col) {
    for (let k = 0; k < n; k++) {
      const a0 = (k / n) * Math.PI * 2, a1 = ((k + 1) / n) * Math.PI * 2;
      const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      this.quad(cx + r0 * c0, cy + r0 * s0, z, cx + r1 * c0, cy + r1 * s0, z, cx + r0 * c1, cy + r0 * s1, z, cx + r1 * c1, cy + r1 * s1, z, col);
    }
    return this;
  }

  get count() { return this.p.length / 3; }

  geometry(extraName = null, extraSize = 1) {
    const g = new THREE.BufferGeometry(), nv = this.count;
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    if (extraName) {
      const a = new Float32Array(nv * extraSize);
      for (let i = 0; i < nv; i++) for (let k = 0; k < extraSize; k++) a[i * extraSize + k] = this.e[i * 3 + k];
      g.setAttribute(extraName, new THREE.BufferAttribute(a, extraSize));
    }
    g.setIndex(quadIndex(nv / 4));
    return g;
  }

  /** Raw arrays for baking into the small-prop buffer; f = 1 where the item's tint applies. */
  template() {
    const nv = this.count, f = new Uint8Array(nv);
    for (let i = 0; i < nv; i++) f[i] = this.e[i * 3] > 0 ? 1 : 0;
    return { nv, p: Float32Array.from(this.p), n: Float32Array.from(this.n), c: Float32Array.from(this.c), f };
  }
}

// ---- instanced models (origin = foot of the pole) ----------------------------------------------

/** 8 m lamp post; the arm reaches out along +z. glow = how much a face shines at night. */
function lampGeometry() {
  const q = new Quads(), G = [0.5, 0.52, 0.53], D = [0.3, 0.31, 0.32];
  q.tube(0.18, 0.16, 0, 0.7, 5, D);
  q.tube(0.11, 0.07, 0.7, 8, 5, G);
  q.box(-0.045, 7.84, -0.05, 0.045, 7.94, 1.8, G, 'xXyY');
  q.extra(0.3).box(-0.24, 7.8, 1.6, 0.24, 7.95, 2.55, [0.62, 0.63, 0.62], 'xXzZY');
  q.extra(1).box(-0.2, 7.79, 1.66, 0.2, 7.8, 2.5, [0.95, 0.92, 0.8], 'y');
  return q.geometry('glow', 1);
}

/** 9 m utility pole; the cross-arm lies along x, the lines run along z. */
function poleGeometry(wood, heavy) {
  const q = new Quads();
  const C = wood ? [0.3, 0.22, 0.15] : [0.58, 0.57, 0.54], A = wood ? [0.34, 0.26, 0.18] : [0.4, 0.41, 0.42];
  q.tube(0.16, 0.1, 0, 9, 5, C);
  q.box(-1.0, 8.36, -0.06, 1.0, 8.47, 0.06, A, 'xXzZYy');
  for (const x of [-0.85, 0, 0.85]) q.box(x - 0.05, 8.47, -0.05, x + 0.05, 8.66, 0.05, [0.75, 0.73, 0.68], 'xXzZ');
  q.box(-0.5, 7.16, -0.05, 0.5, 7.25, 0.05, A, 'zZYy');
  if (heavy) q.box(-0.17, 5.25, -0.24, 0.17, 5.95, -0.1, [0.2, 0.2, 0.22], 'xXzY');      // junction box of the cable operators
  return q.geometry();
}

/** Where the signal head sits; side = +1 right-hand traffic (pole on the driver's right, head towards the road). */
function signalDims(side, mast) {
  const ax = -side;
  return mast ? { ax, hx: ax * 3.5, y0: 4.82, poleTop: 6.4 } : { ax, hx: ax * 0.42, y0: 3.2, poleTop: 3.5 };
}

/** Signal facing +z (towards the waiting driver). lamp = one-hot mask (red, amber, green). */
function signalGeometry(side, mast) {
  const q = new Quads(), P = [0.2, 0.22, 0.21], { ax, hx, y0, poleTop } = signalDims(side, mast);
  q.tube(0.11, 0.08, 0, poleTop, 5, P);
  if (mast) q.box(Math.min(0, ax * 3.9), 6.18, -0.06, Math.max(0, ax * 3.9), 6.3, 0.06, P, 'zZYy');
  else q.box(Math.min(0, hx), 3.3, -0.04, Math.max(0, hx), 3.4, 0.04, P, 'zZYy');
  q.box(hx - 0.25, y0, -0.16, hx + 0.25, y0 + 1.36, 0.16, [0.06, 0.06, 0.06], 'xXzZYy');
  const dark = [[0.22, 0.03, 0.03], [0.22, 0.15, 0.02], [0.03, 0.2, 0.08]];
  for (let k = 0; k < 3; k++) {
    const yc = y0 + 1.1 - k * 0.42;
    q.extra(k === 0 ? 1 : 0, k === 1 ? 1 : 0, k === 2 ? 1 : 0).box(hx - 0.17, yc - 0.17, 0.16, hx + 0.17, yc + 0.17, 0.172, dark[k], 'Z');
  }
  return q.geometry('lamp', 3);
}

/** Soft halos for the lit lamp: one facing the driver, one facing the sky so the phase reads from above. */
function signalGlowGeometry(side, mast) {
  const pos = [], uvs = [], lamp = [], { hx, y0 } = signalDims(side, mast);
  const quad = (k, ...v) => { pos.push(...v); uvs.push(0, 0, 1, 0, 0, 1, 1, 1); for (let i = 0; i < 4; i++) lamp.push(k === 0 ? 1 : 0, k === 1 ? 1 : 0, k === 2 ? 1 : 0); };
  for (let k = 0; k < 3; k++) {
    const yc = y0 + 1.1 - k * 0.42, r = 0.5, R = 0.85, yt = y0 + 1.42;
    quad(k, hx - r, yc - r, 0.23, hx + r, yc - r, 0.23, hx - r, yc + r, 0.23, hx + r, yc + r, 0.23);
    quad(k, hx - R, yt, R, hx + R, yt, R, hx - R, yt, -R, hx + R, yt, -R);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setAttribute('lamp', new THREE.Float32BufferAttribute(lamp, 3));
  g.setIndex(quadIndex(pos.length / 12));
  return g;
}

/** Bus shelter, open towards +z (the road). */
function shelterGeometry(roof) {
  const q = new Quads(), M = [0.3, 0.32, 0.33];
  q.box(-2.1, 2.45, -0.9, 2.1, 2.56, 0.75, roof, 'xXzZYy');
  q.box(-2.0, 0.45, -0.86, 2.0, 2.3, -0.82, [0.5, 0.6, 0.64], 'zZ');
  q.box(2.0, 0.3, -0.82, 2.05, 2.3, 0.35, [0.85, 0.84, 0.8], 'xX');
  for (const x of [-2.0, 2.0]) q.box(x - 0.04, 0, 0.6, x + 0.04, 2.45, 0.68, M, 'xXzZ');
  for (const x of [-2.0, 0, 2.0]) q.box(x - 0.04, 0, -0.9, x + 0.04, 2.45, -0.84, M, 'xX');
  q.box(-1.4, 0.42, -0.72, 1.4, 0.5, -0.32, [0.36, 0.26, 0.17], 'xXzZY');
  q.box(-1.3, 0, -0.6, -1.24, 0.42, -0.4, M, 'xX').box(1.24, 0, -0.6, 1.3, 0.42, -0.4, M, 'xX');
  q.box(-2.63, 0, 0.5, -2.57, 2.9, 0.56, M, 'xXzZ');
  q.box(-2.85, 2.45, 0.5, -2.35, 2.95, 0.53, [0.1, 0.3, 0.7], 'zZ');
  return q.geometry();
}

/** One span of lines between two poles: z runs 0..1 along the span, x across it, y from the pole foot.
 *  lines: [x, height, sag, half-width, skew]. Only centre lines are stored: the shader turns every ribbon towards
 *  the camera (normal = span direction, wside = which edge) and keeps it at least one pixel wide. */
function wireGeometry(lines, segs) {
  const pos = [], dir = [], side = [], uvs = [];
  for (const [x, y, sag, hw, skew = 1] of lines) {
    for (let s = 0; s < segs; s++) {
      for (const t of [s / segs, (s + 1) / segs]) {
        const u = Math.pow(t, skew), w = 4 * u * (1 - u);
        for (const sd of [-1, 1]) { pos.push(x, y - sag * w, t); dir.push(0, 0, 1); side.push(sd); uvs.push(hw, w); }
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(dir, 3));
  g.setAttribute('wside', new THREE.Float32BufferAttribute(side, 1));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(quadIndex(pos.length / 12));
  return g;
}

const POWER_LINES = [[-0.85, 8.64, 0.5, 0.016], [0, 8.64, 0.42, 0.016], [0.85, 8.64, 0.55, 0.016], [-0.42, 7.27, 0.5, 0.018], [0.42, 7.27, 0.62, 0.018]];
const CABLES = {
  // the famous tangles: thick drooping bundles at different heights, one hanging almost loose
  heavy: [[-0.12, 6.55, 0.7, 0.04], [0.1, 6.3, 1.0, 0.05], [-0.05, 6.05, 0.8, 0.035, 1.25], [0.16, 5.8, 1.35, 0.045, 0.8], [-0.18, 5.6, 1.1, 0.03], [0.02, 5.75, 2.3, 0.03, 1.6]],
  neat: [[-0.1, 6.6, 0.4, 0.03], [0.1, 6.2, 0.45, 0.03], [0, 5.8, 0.5, 0.035]],
  light: [[0, 6.5, 0.6, 0.03], [0.08, 6.0, 0.75, 0.035]],
};

// ---- small props (baked): front = +z, origin on the ground. extra(1) parts take the item's tint ----

const TEMPLATES = {
  bench(q) {
    const M = [0.16, 0.17, 0.18];
    q.extra(1).box(-0.8, 0.4, -0.2, 0.8, 0.46, 0.22, [1, 1, 1], 'xXzZY').box(-0.8, 0.5, -0.26, 0.8, 0.86, -0.21, [0.92, 0.92, 0.92], 'zZY');
    q.extra(0).box(-0.7, 0, -0.2, -0.64, 0.4, 0.2, M, 'xX').box(0.64, 0, -0.2, 0.7, 0.4, 0.2, M, 'xX');
  },
  bin(q) { q.extra(1).tube(0.24, 0.3, 0, 0.95, 5, [1, 1, 1], 0, 0, true); },
  // hand-pushed vendor cart with a tarpaulin roof
  cart(q) {
    const W = [0.42, 0.31, 0.2], K = [0.07, 0.07, 0.07];
    q.box(-0.6, 0.72, -0.95, 0.6, 0.86, 0.95, W, 'xXzZYy');
    q.extra(1).box(-0.52, 0.86, -0.85, 0.52, 1.08, 0.85, [1, 1, 1], 'xXzZY');
    q.extra(0).box(-0.68, 0.02, -0.42, -0.62, 0.82, 0.42, K, 'xX').box(0.62, 0.02, -0.42, 0.68, 0.82, 0.42, K, 'xX');
    q.box(-0.5, 0.86, -1.45, -0.44, 0.92, -0.95, W, 'xXY').box(0.44, 0.86, -1.45, 0.5, 0.92, -0.95, W, 'xXY');
    for (const [x, z] of [[-0.56, -0.9], [0.56, -0.9], [-0.56, 0.9], [0.56, 0.9]]) q.box(x - 0.025, 0.86, z - 0.025, x + 0.025, 1.85, z + 0.025, W, x < 0 ? 'x' : 'X');
    q.box(-0.68, 1.85, -1.02, 0.68, 1.9, 1.02, [0.16, 0.36, 0.7], 'Yy');
  },
  // roadside tea stall: counter with jars and a kettle, plastic stools in front
  teastall(q) {
    const W = [0.4, 0.3, 0.2];
    q.box(-0.7, 0.7, -0.32, 0.7, 0.76, 0.32, W, 'xXzZY');
    q.box(-0.66, 0, -0.3, -0.62, 0.7, 0.3, W, 'xX').box(0.62, 0, -0.3, 0.66, 0.7, 0.3, W, 'xX');
    q.extra(1).box(-0.55, 0.76, -0.2, 0.1, 1.0, 0.2, [1, 1, 1], 'xXzZY');
    q.extra(0).box(0.25, 0.76, -0.12, 0.5, 1.02, 0.12, [0.55, 0.56, 0.58], 'xXzZY');
    for (const x of [-0.4, 0.35]) q.box(x - 0.16, 0, 0.55, x + 0.16, 0.42, 0.87, [0.5, 0.13, 0.11], 'xXzZY');
  },
  cafe(q) {
    const M = [0.2, 0.2, 0.21];
    q.box(-0.4, 0.7, -0.4, 0.4, 0.74, 0.4, [0.8, 0.8, 0.78], 'xXzZY').box(-0.03, 0, -0.03, 0.03, 0.7, 0.03, M, 'xZ');
    for (const s of [-1, 1]) {
      q.extra(1).box(s * 0.75 - 0.2, 0.42, -0.2, s * 0.75 + 0.2, 0.46, 0.2, [1, 1, 1], 'xXzZY');
      q.box(s * 0.95 - 0.02, 0.46, -0.2, s * 0.95 + 0.02, 0.86, 0.2, [0.9, 0.9, 0.9], 'xX');
      q.extra(0).box(s * 0.75 - 0.18, 0, -0.18, s * 0.75 + 0.18, 0.42, 0.18, M, 'zZ');
    }
  },
  parasol(q) {
    q.box(-0.02, 0, -0.02, 0.02, 2.3, 0.02, [0.5, 0.5, 0.5], 'xZ');
    q.extra(1).cone(1.25, 1.95, 2.45, 8, [1, 1, 1]);
  },
  crates(q) {
    q.extra(1).box(-0.3, 0, -0.2, 0.3, 0.32, 0.2, [1, 1, 1]).box(-0.28, 0.32, -0.2, 0.32, 0.64, 0.2, [0.85, 0.85, 0.85]);
    q.extra(0).box(0.38, 0, -0.25, 0.98, 0.34, 0.2, [0.45, 0.34, 0.2]);
  },
  // flat-bed cycle van, parked
  van(q) {
    const K = [0.07, 0.07, 0.07], F = [0.2, 0.2, 0.22];
    q.extra(1).box(-0.55, 0.55, -1.2, 0.55, 0.66, 0.45, [1, 1, 1], 'xXzZYy');
    q.extra(0).box(-0.62, 0, -0.75, -0.57, 0.7, -0.05, K, 'xX').box(0.57, 0, -0.75, 0.62, 0.7, -0.05, K, 'xX');
    q.box(-0.025, 0, 0.95, 0.025, 0.7, 1.65, K, 'xX').box(-0.04, 0.42, 0.45, 0.04, 0.5, 1.3, F, 'xXY');
    q.box(-0.14, 0.78, 0.5, 0.14, 0.9, 0.85, [0.12, 0.1, 0.1], 'xXzZY').box(-0.25, 1.0, 1.2, 0.25, 1.05, 1.26, F, 'zZY');
  },
  planter(q) {
    q.extra(1).tube(0.42, 0.55, 0, 0.55, 4, [1, 1, 1], 0, 0, false, Math.PI / 4);
    q.extra(0).box(-0.38, 0.5, -0.38, 0.38, 0.52, 0.38, [0.2, 0.15, 0.1], 'Y').cone(0.5, 0.5, 1.25, 5, [0.16, 0.36, 0.14]);
  },
  sand(q) { q.cone(1.5, 0, 0.75, 7, [0.66, 0.57, 0.4]); },
  bricks(q) { q.box(-0.9, 0, -0.45, 0.9, 0.75, 0.45, [0.5, 0.22, 0.15]).box(-0.5, 0.75, -0.4, 0.4, 1.1, 0.4, [0.46, 0.2, 0.14]); },
  // bamboo scaffolding leaning against a wall at z = 0 (scaled in y to the building)
  bamboo(q) {
    const C = [0.62, 0.55, 0.32], zAt = (y) => 0.75 - (0.67 / 9) * y;
    for (const x of [-3, -1.5, 0, 1.5, 3]) q.quad(x - 0.05, 0, 0.75, x + 0.05, 0, 0.75, x - 0.05, 9, 0.08, x + 0.05, 9, 0.08, C);
    for (const y of [1.5, 3.3, 5.1, 6.9, 8.7]) q.quad(-3.2, y - 0.045, zAt(y - 0.045) + 0.02, 3.2, y - 0.045, zAt(y - 0.045) + 0.02, -3.2, y + 0.045, zAt(y + 0.045) + 0.02, 3.2, y + 0.045, zAt(y + 0.045) + 0.02, C);
  },
  bollard(q) { q.box(-0.08, 0, -0.08, 0.08, 0.9, 0.08, [0.15, 0.15, 0.16], 'xXzZY').box(-0.085, 0.68, -0.085, 0.085, 0.76, 0.085, [0.8, 0.8, 0.78], 'xXzZ'); },
  bikerack(q) {
    const M = [0.45, 0.46, 0.47];
    for (const x of [-0.8, 0, 0.8]) q.box(x, 0, -0.38, x + 0.02, 0.8, -0.33, M, 'X').box(x, 0, 0.33, x + 0.02, 0.8, 0.38, M, 'X').box(x, 0.75, -0.38, x + 0.02, 0.8, 0.38, M, 'X');
  },
  postbox(q) {
    q.extra(1).box(-0.24, 0, -0.22, 0.24, 1.15, 0.22, [1, 1, 1], 'xXzZY');
    q.extra(0).box(-0.15, 0.85, 0.22, 0.15, 0.9, 0.226, [0.04, 0.04, 0.04], 'Z');
  },
  hydrant(q) { q.extra(1).tube(0.13, 0.11, 0, 0.62, 5, [1, 1, 1], 0, 0, true).box(-0.22, 0.36, -0.05, 0.22, 0.47, 0.05, [0.9, 0.9, 0.9], 'xXzZY'); },
  newsbox(q) {
    q.extra(1).box(-0.24, 0.2, -0.2, 0.24, 1.05, 0.2, [1, 1, 1], 'xXzZY');
    q.extra(0).box(-0.2, 0, -0.16, 0.2, 0.2, 0.16, [0.1, 0.1, 0.1], 'xXzZ').box(-0.18, 0.55, 0.2, 0.18, 0.95, 0.206, [0.72, 0.76, 0.78], 'Z');
  },
  // transformer drum bolted to a utility pole
  xfmr(q) {
    const G = [0.42, 0.45, 0.46];
    q.tube(0.3, 0.3, 5.5, 6.5, 6, G, 0, 0.47, true);
    q.box(-0.06, 6.5, 0.36, 0.06, 6.72, 0.48, [0.7, 0.68, 0.62], 'xXzZ').box(-0.3, 5.9, 0.1, 0.3, 6.0, 0.2, G, 'xXY');
  },
  // spare cable coiled on a pole, loose ends hanging down
  coil(q) {
    const K = [0.05, 0.05, 0.055];
    q.ring(0.06, 5.9, 0.18, 0.29, 0.37, 8, K).ring(-0.08, 5.5, -0.18, 0.22, 0.29, 8, K);
    q.quad(0.2, 3.7, 0.19, 0.25, 3.7, 0.19, 0.16, 5.6, 0.18, 0.21, 5.6, 0.18, K).quad(-0.24, 4.3, -0.19, -0.2, 4.3, -0.19, -0.2, 5.3, -0.18, -0.16, 5.3, -0.18, K);
  },
};

const TINT = {
  bench: [[0.4, 0.28, 0.17], [0.15, 0.28, 0.18], [0.3, 0.3, 0.31]],
  bin: [[0.12, 0.3, 0.16], [0.2, 0.21, 0.22], [0.1, 0.22, 0.42], [0.5, 0.36, 0.08]],
  cart: [[0.85, 0.45, 0.1], [0.4, 0.6, 0.16], [0.8, 0.68, 0.15], [0.7, 0.18, 0.12], [0.55, 0.36, 0.2], [0.8, 0.78, 0.7]],
  teastall: [[0.8, 0.6, 0.2], [0.7, 0.25, 0.15], [0.3, 0.5, 0.6], [0.75, 0.75, 0.7]],
  cafe: [[0.2, 0.2, 0.22], [0.5, 0.33, 0.2], [0.75, 0.75, 0.72], [0.55, 0.12, 0.1]],
  parasol: [[0.75, 0.12, 0.1], [0.12, 0.3, 0.7], [0.85, 0.7, 0.12], [0.85, 0.85, 0.82], [0.1, 0.45, 0.25], [0.8, 0.4, 0.1]],
  crates: [[0.7, 0.14, 0.1], [0.12, 0.3, 0.65], [0.8, 0.65, 0.1], [0.15, 0.5, 0.25]],
  van: [[0.17, 0.38, 0.7], [0.18, 0.5, 0.3], [0.5, 0.2, 0.14], [0.6, 0.55, 0.45]],
  planter: [[0.6, 0.33, 0.2], [0.55, 0.55, 0.53], [0.4, 0.4, 0.4]],
  hydrant: [[0.75, 0.1, 0.08], [0.85, 0.68, 0.1]],
  newsbox: [[0.1, 0.25, 0.65], [0.7, 0.12, 0.1], [0.85, 0.7, 0.1], [0.15, 0.45, 0.2], [0.85, 0.85, 0.85]],
};
const POSTBOX = { GBR: [0.7, 0.06, 0.05], IRL: [0.1, 0.4, 0.15], USA: [0.1, 0.2, 0.5], DEU: [0.9, 0.72, 0.08], FRA: [0.9, 0.72, 0.08], ESP: [0.9, 0.72, 0.08], SWE: [0.9, 0.72, 0.08], NLD: [0.8, 0.35, 0.05], CHN: [0.1, 0.35, 0.18] };

// wind speed (m/s) that carries a small prop away; things that are not listed stay put
const BLOW = { parasol: 20, cart: 22, crates: 24, cafe: 24, bamboo: 26, bin: 27, teastall: 30, newsbox: 33, van: 36, bench: 50, bikerack: 60 };
const ALONG = { cart: 1, van: 1 };      // parked along the kerb instead of facing the road

const SHOP = new Set(['shop', 'grocery', 'clothing_store', 'alcohol_shop', 'bakery', 'butcher', 'marketplace', 'mall', 'supermarket', 'convenience', 'department_store', 'hardware', 'furniture', 'jewelry', 'shoes', 'books', 'pharmacy', 'bank', 'post', 'lodging', 'cinema', 'laundry', 'hairdresser', 'music', 'art_gallery']);
const FOOD = new Set(['restaurant', 'fast_food', 'cafe', 'bar', 'beer', 'pub', 'ice_cream', 'food_court']);

// ---- every small prop in one mesh -------------------------------------------------------------------
// Items are baked (transformed on the CPU) into per-cell arrays the first time their cell comes
// near, and the cells around the view centre are copied into one vertex buffer. One draw call
// for any mix of prop types; hiding an item rewrites only its own few vertices.

class Batch {
  constructor(city, { maxVerts, maxItems, radius, hideAbove, cell = 64 }) {
    this.city = city; this.cell = cell; this.radius = radius; this.hideAbove = hideAbove;
    this.maxVerts = maxVerts = Math.floor(maxVerts / 4) * 4;
    this.maxItems = maxItems;
    this.cellCap = Math.floor(maxVerts / 16) * 4;
    this.grid = new Map(); this.items = []; this.live = []; this.tpl = {};
    this.P = new Float32Array(maxVerts * 3); this.N = new Float32Array(maxVerts * 3); this.C = new Float32Array(maxVerts * 3);
    const g = new THREE.BufferGeometry();
    this.aP = new THREE.BufferAttribute(this.P, 3);
    this.aN = new THREE.BufferAttribute(this.N, 3);
    this.aC = new THREE.BufferAttribute(this.C, 3);
    g.setAttribute('position', this.aP); g.setAttribute('normal', this.aN); g.setAttribute('color', this.aC);
    g.setIndex(new THREE.BufferAttribute(quadIndex(maxVerts / 4, Uint32Array), 1));
    g.setDrawRange(0, 0);
    // thin parts (scaffolding, racks, parasols) are single sheets, so both sides are drawn
    const m = new THREE.MeshLambertNodeMaterial({ side: THREE.DoubleSide });
    m.colorNode = attribute('color', 'vec3').mul(weatherDim(city, wuvLocal(city), 0.22));
    this.mesh = new THREE.Mesh(g, m);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    city.group.add(this.mesh);
    this.nv = 0; this.drawn = 0; this.dirty = true; this._key = ''; this._full = false; this._ranges = [];
  }

  template(kind) {
    let t = this.tpl[kind];
    if (t === undefined) {
      const make = TEMPLATES[kind];
      if (make) { const q = new Quads(); make(q); t = q.template(); } else t = null;
      this.tpl[kind] = t;
    }
    return t;
  }

  add(kind, x, y, z, rot = 0, sx = 1, sy = sx, sz = sx, tint = null, data = null) {
    const t = this.template(kind);
    if (!t) return null;
    const k = Math.floor(x / this.cell) * 8192 + Math.floor(z / this.cell);
    let c = this.grid.get(k);
    if (!c) this.grid.set(k, c = { items: [], nv: 0, P: null, N: null, C: null, off: -1 });
    if (c.nv + t.nv > this.cellCap) return null;
    const it = { kind, t, x, y, z, rot, sx, sy, sz, tint, data, hidden: false, cell: c, vo: c.nv };
    c.nv += t.nv; c.items.push(it); c.P = null;
    this.items.push(it);
    this.dirty = true;
    return it;
  }

  _bake(it, P, N, C, o) {
    const t = it.t, n = t.nv, p = t.p, nn = t.n, cc = t.c, fl = t.f;
    const cs = Math.cos(it.rot), sn = Math.sin(it.rot), sx = it.sx, sy = it.sy, sz = it.sz, hid = it.hidden;
    const tint = it.tint, tr = tint ? tint[0] : 1, tg = tint ? tint[1] : 1, tb = tint ? tint[2] : 1;
    const uni = sx === sy && sy === sz;
    for (let i = 0, j = o * 3; i < n; i++, j += 3) {
      const i3 = i * 3;
      if (hid) { P[j] = 0; P[j + 1] = 0; P[j + 2] = 0; }        // collapsed to a point: draws nothing
      else {
        const lx = p[i3] * sx, lz = p[i3 + 2] * sz;
        P[j] = it.x + lx * cs + lz * sn; P[j + 1] = it.y + p[i3 + 1] * sy; P[j + 2] = it.z - lx * sn + lz * cs;
      }
      let nx = nn[i3], ny = nn[i3 + 1], nz = nn[i3 + 2];
      if (!uni) { nx /= sx; ny /= sy; nz /= sz; const L = Math.hypot(nx, ny, nz) || 1; nx /= L; ny /= L; nz /= L; }
      N[j] = nx * cs + nz * sn; N[j + 1] = ny; N[j + 2] = -nx * sn + nz * cs;
      if (fl[i]) { C[j] = cc[i3] * tr; C[j + 1] = cc[i3 + 1] * tg; C[j + 2] = cc[i3 + 2] * tb; }
      else { C[j] = cc[i3]; C[j + 1] = cc[i3 + 1]; C[j + 2] = cc[i3 + 2]; }
    }
  }

  _bakeCell(c) {
    c.P = new Float32Array(c.nv * 3); c.N = new Float32Array(c.nv * 3); c.C = new Float32Array(c.nv * 3);
    for (const it of c.items) this._bake(it, c.P, c.N, c.C, it.vo);
  }

  setHidden(it, hidden) {
    if (it.hidden === hidden) return;
    it.hidden = hidden;
    const c = it.cell;
    if (!c.P) return;
    this._bake(it, c.P, c.N, c.C, it.vo);
    if (c.off < 0) return;
    const a = it.vo * 3, n = it.t.nv * 3, at = (c.off + it.vo) * 3;
    this.P.set(c.P.subarray(a, a + n), at);
    this._ranges.push(at, n);
  }

  /** Calls fn(item) for every visible item within r metres. */
  near(x, z, r, fn) {
    const cs = this.cell;
    for (let gx = Math.floor((x - r) / cs); gx <= Math.floor((x + r) / cs); gx++) for (let gz = Math.floor((z - r) / cs); gz <= Math.floor((z + r) / cs); gz++) {
      const c = this.grid.get(gx * 8192 + gz);
      if (c) for (const it of c.items) if (!it.hidden && Math.hypot(it.x - x, it.z - z) <= r) fn(it);
    }
  }

  update() {
    const city = this.city, f = city.focus;
    if (!f) return;
    const r = (city.camAlt ?? 0) > this.hideAbove ? 0 : Math.min(this.radius, Math.max(90, (city.viewDist ?? 300) * 1.25 + 60));
    const cs = this.cell, cx = Math.floor(f.x / cs), cz = Math.floor(f.z / cs), rq = Math.round(r / (cs * 0.5));
    const key = cx + ',' + cz + ',' + rq;
    if (key !== this._key || this.dirty) {
      this._key = key; this.dirty = false;
      for (const c of this.live) c.off = -1;
      this.live.length = 0;
      let nv = 0, items = 0;
      const R = Math.ceil(r / cs);
      // nearest cells first, so they are the ones kept when the budget runs out
      outer: for (let ring = 0; ring <= R && r > 0; ring++) {
        for (let dz = -ring; dz <= ring; dz++) for (let dx = -ring; dx <= ring; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
          const c = this.grid.get((cx + dx) * 8192 + (cz + dz));
          if (!c || !c.nv) continue;
          if (nv + c.nv > this.maxVerts || items + c.items.length > this.maxItems) break outer;
          if (!c.P) this._bakeCell(c);
          this.P.set(c.P, nv * 3); this.N.set(c.N, nv * 3); this.C.set(c.C, nv * 3);
          c.off = nv; nv += c.nv; items += c.items.length;
          this.live.push(c);
        }
      }
      this.nv = nv; this.drawn = items;
      this.mesh.geometry.setDrawRange(0, (nv / 4) * 6);
      this.mesh.visible = nv > 0;
      this._full = nv > 0;
      this._ranges.length = 0;
    }
    if (this._full) {
      this._full = false;
      for (const a of [this.aP, this.aN, this.aC]) { a.clearUpdateRanges(); a.addUpdateRange(0, this.nv * 3); a.needsUpdate = true; }
    } else if (this._ranges.length) {
      const a = this.aP, rg = this._ranges;
      a.clearUpdateRanges();
      for (let i = 0; i < rg.length; i += 2) a.addUpdateRange(rg[i], rg[i + 1]);
      a.needsUpdate = true;
    }
    this._ranges.length = 0;
  }

  dispose() {
    this.city.group.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.grid.clear(); this.items.length = 0; this.live.length = 0;
  }
}

// ---------------------------------------------------------------------------------------------------

const UP = new THREE.Vector3(0, 1, 0), XAXIS = new THREE.Vector3(1, 0, 0);
const _qa = new THREE.Quaternion(), _qb = new THREE.Quaternion(), _ax = new THREE.Vector3();

export class Props {
  constructor(city) {
    this.city = city;
    this.stats = { lamps: 0, poles: 0, signals: 0, small: 0, down: 0, blown: 0, shelters: 0, drawn: 0 };
    const tier = city.app?.quality?.tier ?? 'medium';
    const k = this.k = TIER[tier] ?? 1;
    this.radius = tier === 'low' ? 180 : tier === 'medium' ? 230 : tier === 'high' ? 280 : 330;
    const reg = regionOf(city);
    this.region = reg.name; this.iso = reg.iso;
    this.cfg = REGION[reg.name];
    this.side = city.roads?.side === -1 ? -1 : 1;
    this.rnd = mulberry(Math.round((city.lat ?? 0) * 7919) ^ Math.round((city.lon ?? 0) * 104729) ^ 0x51ed);
    this.falling = [];                 // things on their way down
    this.windList = [];                // everything the wind can take: { set, it } (set = null for small props)
    this.sites = new Map();            // building id -> scaffolding standing against it
    this._wi = 0; this._sfxT = -1e9; this._sigT = 0; this._statT = 0;
    this._tmp = []; this._w = { x: 0, z: 0 };
    this.uPix = uniform(0.0005);       // half a drawn pixel in radians: thinner wires are widened and faded instead
    this.uWireA = uniform(1);

    this._build(tier, k);
    try { this._place(k); } catch (e) { console.error('props: placement failed', e); }

    city.on('treeFell', (d) => this._treeFell(d));
    city.on('power', (d) => this._buildingPower(d));
    city.on('collapse', (d) => { const s = d?.building && this.sites.get(d.building.id); if (s) for (const it of s) this._blow(it, true); });
    city.on('reset', () => this.restore());
  }

  // ---- GPU objects -------------------------------------------------------------------------------

  _build(tier, k) {
    const city = this.city, cfg = this.cfg, R = this.radius, shadows = tier !== 'low';
    const chunk = (geometry, material, maxN, opts = {}) => new ChunkedInstances(city, { geometry, material, cell: 64, radius: R, max: maxN, hideAbove: HIDE_ABOVE, colors: false, ...opts });
    const stateAttr = (n) => new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
    const WARM = vec3(1.0, 0.74, 0.42), COOL = vec3(0.86, 0.93, 1.0);

    // lamp posts: state = (lit, random 0..1, colour 0 sodium .. 1 LED)
    const maxL = Math.round(700 * k);
    const lampState = stateAttr(maxL);
    // each lamp comes on at its own moment at dusk
    const lampOn = (s) => s.x.mul(smoothstep(s.y.mul(0.2).add(0.16), s.y.mul(0.2).add(0.3), city.uNight));
    const lm = new THREE.MeshLambertNodeMaterial({ vertexColors: true });
    const ls = instancedBufferAttribute(lampState, 'vec3');
    lm.emissiveNode = mix(WARM, COOL, ls.z).mul(attribute('glow', 'float')).mul(lampOn(ls)).mul(1.8);
    this.lamps = { chunk: chunk(lampGeometry(), lm, maxL, { castShadow: shadows }), state: lampState, dirty: true, write: () => this._writeLamps() };

    // the pool of light under each lamp shares the lamp's instance matrices
    const pg = new THREE.PlaneGeometry(14, 14);
    pg.rotateX(-Math.PI / 2);
    pg.translate(0, 0.4, 2.1);
    const pm = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
    const ps = instancedBufferAttribute(lampState, 'vec3');
    const fall = length(uv().sub(0.5)).mul(2.0).oneMinus().clamp(0.0, 1.0);
    pm.colorNode = vec4(mix(WARM, COOL, ps.z).mul(fall.mul(fall)).mul(lampOn(ps)).mul(0.42), 1.0);
    this.pools = new THREE.InstancedMesh(pg, pm, maxL);
    this.pools.instanceMatrix = this.lamps.chunk.mesh.instanceMatrix;
    this.pools.count = 0;
    this.pools.frustumCulled = false;
    this.pools.renderOrder = 4;
    this.pools.visible = false;
    city.group.add(this.pools);

    // utility poles and what hangs between them
    const maxP = Math.round(500 * k);
    this.poles = { chunk: chunk(poleGeometry(cfg.wood, cfg.heavy), new THREE.MeshLambertNodeMaterial({ vertexColors: true }), maxP, { castShadow: shadows }), state: null, dirty: false };
    const wm = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true });
    const hw0 = uv().x, slack = uv().y;
    // the wind pushes the slack middle of every span sideways, in gusts
    const push = city.uWind.y.mul(0.012).mul(sin(city.uTime.mul(1.7).add(hash(instanceIndex).mul(6.283))).mul(0.35).add(0.85)).mul(slack);
    const toCam = city.uCam.sub(positionLocal);
    const wide = toCam.length().mul(this.uPix).max(0.012);        // half-width (m) of one pixel at this vertex
    const across = cross(normalLocal, toCam);
    wm.positionNode = positionLocal.add(across.div(max(across.length(), 1e-4)).mul(attribute('wside', 'float')).mul(max(wide, hw0))).add(vec3(push, push.mul(0.35), 0.0));
    wm.colorNode = vec4(vec3(0.035, 0.035, 0.04).mul(city.uDay.mul(0.85).add(0.15)), 1.0);
    wm.opacityNode = varying(hw0.div(max(hw0, wide))).mul(this.uWireA);
    const maxW = Math.round(560 * k);
    this.wires = { chunk: chunk(wireGeometry(POWER_LINES, 4), wm, maxW), state: null, dirty: false };
    this.cables = { chunk: chunk(wireGeometry(CABLES[cfg.heavy ? 'heavy' : this.region === 'japan' ? 'neat' : 'light'], cfg.heavy ? 5 : 4), wm, maxW), state: null, dirty: false };
    this.wires.chunk.mesh.renderOrder = 3; this.cables.chunk.mesh.renderOrder = 3;

    // traffic signals: state = brightness of (red, amber, green)
    const maxS = Math.round(150 * k);
    const sigState = stateAttr(maxS);
    const lampRGB = (m) => vec3(1.0, 0.1, 0.06).mul(m.x).add(vec3(1.0, 0.62, 0.05).mul(m.y)).add(vec3(0.1, 1.0, 0.45).mul(m.z));
    const sm = new THREE.MeshLambertNodeMaterial({ vertexColors: true });
    const mask = attribute('lamp', 'vec3');
    sm.emissiveNode = lampRGB(mask).mul(dot(mask, instancedBufferAttribute(sigState, 'vec3'))).mul(city.uNight.mul(0.5).add(1.0));
    this.signals = { chunk: chunk(signalGeometry(this.side, cfg.mast), sm, maxS), state: sigState, dirty: true, write: () => this._writeSignals(true) };
    const gm = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
    const gmask = attribute('lamp', 'vec3');
    const gfall = length(uv().sub(0.5)).mul(2.0).oneMinus().clamp(0.0, 1.0);
    gm.colorNode = vec4(lampRGB(gmask).mul(dot(gmask, instancedBufferAttribute(sigState, 'vec3'))).mul(gfall.mul(gfall)).mul(city.uNight.mul(0.5).add(0.4)), 1.0);
    this.glow = new THREE.InstancedMesh(signalGlowGeometry(this.side, cfg.mast), gm, maxS);
    this.glow.instanceMatrix = this.signals.chunk.mesh.instanceMatrix;
    this.glow.count = 0;
    this.glow.frustumCulled = false;
    this.glow.renderOrder = 5;
    this.glow.visible = false;
    city.group.add(this.glow);

    const roof = cfg.heavy ? [0.2, 0.4, 0.27] : this.region === 'lamerica' || this.region === 'africa' ? [0.5, 0.3, 0.12] : [0.24, 0.26, 0.28];
    this.shelters = { chunk: chunk(shelterGeometry(roof), new THREE.MeshLambertNodeMaterial({ vertexColors: true }), Math.max(24, Math.round(48 * k)), { castShadow: shadows }), state: null, dirty: false };

    this.batch = new Batch(city, { maxVerts: Math.round(96000 * k), maxItems: Math.round(1500 * k), radius: R, hideAbove: HIDE_ABOVE });
    this.sets = [this.lamps, this.poles, this.wires, this.cables, this.signals, this.shelters];
  }

  // ---- placement ---------------------------------------------------------------------------------

  _place(k) {
    const city = this.city, roads = city.roads, B = city.buildings, rnd = this.rnd, cfg = this.cfg, side = this.side, stats = this.stats;
    if (!roads?.segs?.length) return;
    const P = { x: 0, z: 0, dx: 1, dz: 0 };
    const H = (x, z) => city.heightAt(x, z);
    const kerb = (seg) => (Number.isFinite(seg.walk?.off) ? seg.walk.off - 0.6 : seg.width / 2 + 0.6);
    // free ground: inside the patch, not in a building, not on any carriageway
    const clear = (x, z, pad = 0.25) => {
      if (!city.inside(x, z, 3) || B?.at?.(x, z)) return false;
      const h = roads.nearest(x, z, 12);
      return !(h && h.dist < h.seg.width / 2 + pad);
    };
    const occ = new Set();
    const okey = (x, z) => Math.round(x / 1.5) * 16384 + Math.round(z / 1.5);
    const pick = (list) => list[Math.min(list.length - 1, (rnd() * list.length) | 0)];
    const polesOn = (seg) => !!cfg.poles && seg.car && seg.rank >= cfg.poles[0] && seg.rank <= cfg.poles[1]
      && seg.len >= (seg.rank === 0 ? 50 : 26) && !seg.brunnel;

    // ---- street lights -----------------------------------------------------------------------
    const lamps = this.lamps.chunk;
    const addLamp = (x, z, ax, az, tall, cool, host = null) => {
      const s = tall ? 1.22 : 1;
      const it = lamps.add(x, H(x, z) - 0.1, z, Math.atan2(ax, az), s, s, s, null,
        { kind: 'lamp', off: 0, down: false, str: 55 * (0.88 + rnd() * 0.5), seed: rnd(), cool, host, spans: null, att: null, lamp: null });
      stats.lamps++;
      occ.add(okey(x, z));
      if (!host) this.windList.push({ set: this.lamps, it });
      return it;
    };
    for (const seg of roads.segs) {
      if (!seg.car || seg.rank < 1 || seg.len < 24 || seg.brunnel === 'tunnel') continue;
      if (seg.rank === 1 && polesOn(seg)) continue;            // there the lamps ride on the utility poles
      const off = kerb(seg), wide = !seg.oneway && seg.width >= 9;
      const sp = wide ? 34 : seg.rank >= 2 ? 38 : 43;
      const n = Math.floor((seg.len - 18) / sp) + 1, s0 = (seg.len - (n - 1) * sp) / 2;
      const one = seg.oneway ? side * seg.oneway : 1;           // one-way: the kerb side, not the median
      for (let i = 0; i < n; i++) {
        roads.pointOnSeg(seg, s0 + i * sp, P);
        const sg = wide ? (((i + seg.id) & 1) ? 1 : -1) : one;
        const x = P.x - P.dz * off * sg, z = P.z + P.dx * off * sg;
        if (!clear(x, z)) continue;
        addLamp(x, z, P.dz * sg, -P.dx * sg, seg.rank >= 3, rnd() < (seg.rank >= 3 ? Math.min(1, cfg.cool + 0.4) : cfg.cool) ? 1 : 0);
      }
    }

    // ---- utility poles, lines and cable bundles ---------------------------------------------
    const poles = this.poles.chunk, allPoles = [], ends = new Map();
    const span = (a, b) => {
      const dx = b.x - a.x, dz = b.z - a.z, dy = b.y - a.y, L = Math.hypot(dx, dz);
      if (L < 6 || L > 56) return false;
      const yaw = Math.atan2(dx, dz);
      const mk = (set) => {
        const it = set.chunk.add(a.x, a.y, a.z, yaw, 1, 1, Math.hypot(L, dy), null, null);
        // on a slope the span is pitched so that it still ends on the far pole
        if (Math.abs(dy) > 0.08) it.quat = new THREE.Quaternion().setFromAxisAngle(UP, yaw).multiply(_qb.setFromAxisAngle(XAXIS, -Math.atan2(dy, L)));
        const ref = { set, it };
        a.data.spans.push(ref); b.data.spans.push(ref);
      };
      mk(this.wires);
      if (rnd() < cfg.tangle) mk(this.cables);
      return true;
    };
    if (cfg.poles) {
      for (const seg of roads.segs) {
        if (!polesOn(seg)) continue;
        const n = Math.max(1, Math.round(seg.len / 32)), sp = seg.len / n;
        const off = kerb(seg) + (seg.rank >= 2 ? 0.5 : 0.1);
        const sg = seg.oneway ? side * seg.oneway : -1;         // opposite the lamp posts
        let prev = null, first = null;
        for (let i = 0; i < n; i++) {
          roads.pointOnSeg(seg, sp * (i + 0.5), P);
          const x = P.x - P.dz * off * sg, z = P.z + P.dx * off * sg;
          if (!clear(x, z, 0.2) || occ.has(okey(x, z))) continue;
          const it = poles.add(x, H(x, z) - 0.2, z, Math.atan2(P.dx, P.dz), 1, 1, 1, null,
            { kind: 'pole', off: 0, down: false, str: 40 * (0.88 + rnd() * 0.5), spans: [], att: [], lamp: null, links: 0 });
          stats.poles++;
          occ.add(okey(x, z));
          allPoles.push(it);
          this.windList.push({ set: this.poles, it });
          if (seg.rank === 1) it.data.lamp = addLamp(x, z, P.dz * sg, -P.dx * sg, false, rnd() < cfg.cool ? 1 : 0, it);
          if (prev) span(prev, it);
          prev = it; first ??= it;
        }
        // remember the end poles so the lines can carry on across the junction
        if (first && seg.a !== seg.b) {
          for (const [node, it] of [[seg.a, first], [seg.b, prev]]) {
            if (Math.hypot(it.x - node.x, it.z - node.z) > 40) continue;
            let l = ends.get(node);
            if (!l) ends.set(node, l = []);
            l.push(it);
          }
        }
      }
      for (const list of ends.values()) {
        if (list.length < 2) continue;
        const pairs = [];
        for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
          if (list[i] === list[j]) continue;
          pairs.push([Math.hypot(list[i].x - list[j].x, list[i].z - list[j].z), list[i], list[j]]);
        }
        pairs.sort((p, q) => p[0] - q[0]);
        const lim = cfg.heavy ? 2 : 1;
        for (const [d, a, b] of pairs) {
          if (d > 50 || a.data.links >= lim || b.data.links >= lim) continue;
          if (span(a, b)) { a.data.links++; b.data.links++; }
        }
      }
    }

    // ---- traffic signals: one head per approach, on the driver's side before the junction ----
    const signals = this.signals.chunk;
    for (const node of roads.signals || []) {
      const sig = node.signal;
      if (!sig?.phaseOf) continue;
      let rj = 3;
      for (const s of node.segs || []) rj = Math.max(rj, s.width / 2);
      for (const e of node.in || []) {
        if (!e.pts || !e.cum || !(e.len > 4)) continue;
        Roads.pointOn(e.pts, e.cum, Math.max(0, e.len - 6), P);
        const back = Math.min(rj + 1.5, e.len * 0.45), lat = e.seg.width / 2 + 0.7;
        const x = node.x - P.dx * back - P.dz * lat * side, z = node.z - P.dz * back + P.dx * lat * side;
        if (!city.inside(x, z, 2)) continue;
        const s = e.seg.width >= 9 ? 1.25 : 1.08;
        const it = signals.add(x, H(x, z) - 0.1, z, Math.atan2(-P.dx, -P.dz), s, s, s, null,
          { kind: 'signal', node, phase: sig.phaseOf.get(e.id), off: 0, down: false, str: 45 * (0.9 + rnd() * 0.45), was: undefined, spans: null, att: null, lamp: null });
        stats.signals++;
        occ.add(okey(x, z));
        this.windList.push({ set: this.signals, it });
      }
    }

    // ---- bus shelters ----------------------------------------------------------------------------
    const shelters = this.shelters.chunk;
    const addShelter = (seg, s, sg) => {
      for (const ds of [0, 7, -7, 14, -14]) {
        const sv = Math.min(seg.len - 5, Math.max(5, s + ds));
        roads.pointOnSeg(seg, sv, P);
        const off = kerb(seg) + 1.5;
        const x = P.x - P.dz * off * sg, z = P.z + P.dx * off * sg;
        // the back wall must not stand inside a house either
        if (!clear(x, z, 1.0) || B?.at?.(x - P.dz * 1.0 * sg, z + P.dx * 1.0 * sg)) continue;
        this._tmp.length = 0;
        if (shelters.near(x, z, 14, this._tmp).length) return false;
        const it = shelters.add(x, H(x, z), z, Math.atan2(P.dz * sg, -P.dx * sg), 1, 1, 1, null,
          { kind: 'shelter', off: 0, down: false, str: 45 * (0.9 + rnd() * 0.4), spans: null, att: null, lamp: null });
        stats.shelters++;
        for (const t of [-1.5, 0, 1.5]) occ.add(okey(x + P.dx * t, z + P.dz * t));
        this.windList.push({ set: this.shelters, it });
        return true;
      }
      return false;
    };
    const pois = city.osm?.pois || [];
    let stops = 0;
    for (const p of pois) {
      if (p.cls !== 'bus' && p.sub !== 'bus_stop') continue;
      const hit = roads.nearest(p.x, p.z, 35, true);
      if (hit && hit.seg.rank >= 1 && addShelter(hit.seg, hit.s, hit.side >= 0 ? 1 : -1)) stops++;
    }
    if (stops < 3) {
      // the map tile knows no stops here: put some along the main roads, on the near-side kerb
      let run = 150;
      for (const seg of roads.segs) {
        if (!seg.car || seg.rank < 3 || seg.brunnel) continue;
        run += seg.len;
        if (run > 420 && seg.len > 30 && addShelter(seg, seg.len / 2, seg.oneway ? side * seg.oneway : side)) run = 0;
      }
    }

    // ---- things on poles ----------------------------------------------------------------------------
    const batch = this.batch, cap = Math.round(7000 * k);
    const put = (kind, x, z, rot, s = 1, sy = s, tint = undefined) => {
      if (stats.small >= cap) return null;
      const base = BLOW[kind];
      const it = batch.add(kind, x, H(x, z), z, rot, s, sy, s, tint === undefined ? (TINT[kind] ? pick(TINT[kind]) : null) : tint,
        { str: base ? base * (0.85 + rnd() * 0.4) : 0, light: !!base && base <= 30 });
      if (!it) return null;
      stats.small++;
      if (base) this.windList.push({ set: null, it });
      return it;
    };
    const hang = (pole, kind) => {
      if (stats.small >= cap) return;
      const it = batch.add(kind, pole.x, pole.y + 0.2, pole.z, pole.rot, 1, 1, 1, null, { str: 0, light: false });
      if (it) { stats.small++; pole.data.att.push(it); }
    };
    allPoles.forEach((pole, i) => {
      if (cfg.xfmr && i % cfg.xfmr === 2) hang(pole, 'xfmr');
      if (cfg.heavy && rnd() < 0.4) hang(pole, 'coil');
    });

    // ---- small things on the footpath ----------------------------------------------------------------
    // lat = metres behind the kerb line; the prop faces the road unless it is parked along it
    const frontage = (seg, s, sg, lat, kind, scale = 1) => {
      if (seg.len < 12) return null;
      roads.pointOnSeg(seg, Math.min(seg.len - 5, Math.max(5, s)), P);
      const off = kerb(seg) + lat;
      const x = P.x - P.dz * off * sg, z = P.z + P.dx * off * sg, key = okey(x, z);
      if (occ.has(key) || !clear(x, z, 0.5)) return null;
      const rot = ALONG[kind] ? Math.atan2(P.dx, P.dz) + (rnd() < 0.5 ? Math.PI : 0) + (rnd() - 0.5) * 0.25 : Math.atan2(P.dz * sg, -P.dx * sg) + (rnd() - 0.5) * 0.3;
      const tint = kind === 'postbox' ? (POSTBOX[this.iso] || [0.7, 0.08, 0.06]) : undefined;
      const it = put(kind, x, z, rot, scale, scale, tint);
      if (it) occ.add(key);
      return it;
    };
    const stall = (seg, s, sg, lat, kind) => {
      const it = frontage(seg, s, sg, lat, kind);
      // a parasol over most stalls and café tables
      if (it && rnd() < 0.75) put('parasol', it.x + (rnd() - 0.5) * 0.5, it.z + (rnd() - 0.5) * 0.5, rnd() * 6.28, 0.9 + rnd() * 0.3);
      return it;
    };
    const asia = cfg.heavy || this.region === 'africa' || this.region === 'lamerica';
    const na = this.region === 'namerica';
    const vendor = asia ? ['cart', 'cart', 'cart', 'crates', 'van', 'bin', 'crates', 'bench'] : ['bin', 'bench', 'bikerack', 'planter', 'bollard', ...(na ? ['newsbox', 'newsbox'] : ['bikerack'])];

    for (const p of pois) {
      const food = FOOD.has(p.cls) || FOOD.has(p.sub), market = p.sub === 'marketplace' || p.cls === 'marketplace';
      if (!food && !market && !SHOP.has(p.cls) && !SHOP.has(p.sub)) continue;
      const hit = roads.nearest(p.x, p.z, 38, true);
      if (!hit) continue;
      const seg = hit.seg, sg = hit.side >= 0 ? 1 : -1;
      const n = market ? (asia ? 10 : 5) : asia ? 2 + ((rnd() * 3) | 0) : 1 + ((rnd() * 2) | 0);
      const spread = market ? 30 : asia ? 16 : 10;
      for (let j = 0; j < n; j++) {
        const s = hit.s + (rnd() - 0.5) * spread, lat = 0.7 + rnd() * 1.3;
        if (food && j === 0) stall(seg, s, sg, lat, asia ? 'teastall' : 'cafe');
        else if (p.cls === 'post' && j === 0) frontage(seg, s, sg, 0.5, 'postbox');
        else frontage(seg, s, sg, lat, pick(vendor));
      }
      if (!asia && rnd() < 0.4) {
        // a short row of bollards keeps cars off the pavement in front of the shop
        const s0 = hit.s + (rnd() - 0.5) * 6;
        for (let j = 0; j < 4; j++) frontage(seg, s0 + j * 1.6, sg, 0.15, 'bollard');
      }
    }

    // ---- building sites (South / South-East Asia): sand, bricks and bamboo scaffolding ----------
    if (cfg.heavy && B?.list) {
      for (const b of B.list) {
        if (b.area < 50 || (b.id * 2654435761 >>> 0) % 37 !== 0 || b.state === 'destroyed') continue;
        const hit = roads.nearest(b.cx, b.cz, 45);
        if (!hit || hit.dist < 2) continue;
        const ux = (hit.x - b.cx) / hit.dist, uz = (hit.z - b.cz) / hit.dist;
        let t = 1;
        while (t < hit.dist && B.at(b.cx + ux * t, b.cz + uz * t) === b) t += 0.75;      // walk out to the wall
        const gap = hit.dist - t - hit.seg.width / 2;
        if (gap < 0.9) continue;
        const wx = b.cx + ux * t, wz = b.cz + uz * t;
        if (B.at(wx, wz)) continue;                             // walked straight into the neighbour
        const sc = put('bamboo', wx, wz, Math.atan2(ux, uz), 1, Math.min(1.7, Math.max(0.45, b.h / 9)));
        if (sc) this.sites.set(b.id, [sc]);
        if (gap > 2.6) {
          const ox = wx + ux * 1.7, oz = wz + uz * 1.7;
          if (clear(ox - uz * 2.4, oz + ux * 2.4, 0.4)) put('sand', ox - uz * 2.4, oz + ux * 2.4, rnd() * 6.28, 0.7 + rnd() * 0.5);
          if (clear(ox + uz * 2.0, oz - ux * 2.0, 0.4)) put('bricks', ox + uz * 2.0, oz - ux * 2.0, Math.atan2(ux, uz) + (rnd() - 0.5) * 0.4, 0.8 + rnd() * 0.4);
        }
      }
    }

    // ---- everyday clutter along built-up streets, hydrants, planters ------------------------------
    const life = asia ? ['cart', 'cart', 'teastall', 'crates', 'van', 'van', 'bin', 'crates', 'bench', 'cart'] : ['bin', 'bin', 'bench', 'bikerack', 'planter', 'bollard', na ? 'newsbox' : 'bench'];
    for (const seg of roads.segs) {
      if (!seg.car || seg.rank < 1 || seg.len < 30 || seg.brunnel) continue;
      if (seg.rank <= 3) {
        for (let s = 10 + rnd() * 12; s < seg.len - 8; s += 16 + rnd() * 12) {
          if (rnd() > cfg.life) continue;
          const sg = seg.oneway ? side * seg.oneway : rnd() < 0.5 ? 1 : -1;
          roads.pointOnSeg(seg, s, P);
          // only where a building fronts the street on that side
          const o1 = kerb(seg) + 4.5, o2 = kerb(seg) + 8.5;
          if (!B?.at?.(P.x - P.dz * o1 * sg, P.z + P.dx * o1 * sg) && !B?.at?.(P.x - P.dz * o2 * sg, P.z + P.dx * o2 * sg)) continue;
          const kind = pick(life), lat = 0.6 + rnd() * 1.1;
          if (kind === 'teastall') stall(seg, s, sg, lat, kind); else frontage(seg, s, sg, lat, kind);
        }
        if (na) for (let s = 30 + rnd() * 40; s < seg.len - 10; s += 110 + rnd() * 30) frontage(seg, s, 1, 0.25, 'hydrant');
      }
      if (seg.rank >= 3 && cfg.planter > 0) {
        for (let s = 12; s < seg.len - 10; s += 16) for (const sg of seg.oneway ? [side * seg.oneway] : [-1, 1]) {
          if (rnd() < cfg.planter) frontage(seg, s + rnd() * 4, sg, 0.9, 'planter', 0.85 + rnd() * 0.4);
        }
      }
    }
  }

  // ---- per-instance states -----------------------------------------------------------------------

  _upload(attr, n) {
    if (!n) return;
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, n);
    attr.needsUpdate = true;
  }

  _writeLamps() {
    const set = this.lamps, drawn = set.chunk.drawn, n = set.chunk.mesh.count, a = set.state.array;
    for (let i = 0; i < n; i++) {
      const d = drawn[i].data, o = i * 3;
      a[o] = d.down || d.off ? 0 : 1; a[o + 1] = d.seed; a[o + 2] = d.cool;
    }
    this._upload(set.state, n * 3);
  }

  /** Shows the live phase on every drawn signal head; uploads only when a lamp changed (or when forced). */
  _writeSignals(force) {
    const set = this.signals, drawn = set.chunk.drawn, n = set.chunk.mesh.count, a = set.state.array;
    const t = this.city.traffic?.t ?? this.city.time ?? 0;
    let changed = force;
    for (let i = 0; i < n; i++) {
      const d = drawn[i].data, o = i * 3;
      let st = 0;                                        // 0 dark, 1 red, 2 amber, 3 green
      if (!d.down && !d.off) {
        st = 1;
        const sig = d.node?.signal;
        let g = -2;
        try { g = sig ? Roads.greenPhase(d.node, t) : -2; } catch (e) { g = -2; }
        if (g === d.phase) { st = 3; d.was = true; }
        else if (g >= 0) d.was = false;
        else if (g === -1) {
          if (d.was === undefined && sig && sig.green > 0) {
            // first seen during the all-red gap: work out whose green just ended
            const cyc = (sig.green + 3) * 2, u = (((t + (sig.offset || 0)) % cyc) + cyc) % cyc;
            d.was = (u < sig.green + 3 ? 0 : 1) === d.phase;
          }
          if (d.was) st = 2;
        }
      }
      const r = st === 1 ? 1 : 0, am = st === 2 ? 1 : 0, gr = st === 3 ? 1 : 0;
      if (a[o] !== r || a[o + 1] !== am || a[o + 2] !== gr) { a[o] = r; a[o + 1] = am; a[o + 2] = gr; changed = true; }
    }
    if (changed) this._upload(set.state, n * 3);
  }

  // ---- reactions ---------------------------------------------------------------------------------

  /** Knock one pole / lamp / signal / shelter over along (dx, dz). */
  _fall(set, it, dx, dz, like = null) {
    const d = it.data;
    if (!d || d.down) return null;
    let fall;
    if (like) fall = { set, it, t: like.t, ax: like.ax, az: like.az, ang: like.ang, dur: like.dur };      // rides down with its pole
    else {
      let L = Math.hypot(dx, dz);
      if (!(L > 1e-4)) { const a = Math.random() * 6.283; dx = Math.cos(a); dz = Math.sin(a); L = 1; }
      // nothing falls exactly downwind
      const j = (Math.random() - 0.5) * 0.7, c = Math.cos(j), s = Math.sin(j);
      const fx = (dx * c - dz * s) / L, fz = (dx * s + dz * c) / L;
      // most end up flat on the ground, some stay leaning on whatever caught them
      const ang = Math.random() < (d.kind === 'pole' ? 0.3 : 0.2) ? 0.35 + Math.random() * 0.5 : 1.44 + Math.random() * 0.1;
      const f = this.city.focus, far = !f || Math.hypot(it.x - f.x, it.z - f.z) > this.radius + 90;
      fall = { set, it, t: far ? 1 : 0, ax: fz, az: -fx, ang, dur: 0.8 + Math.random() * 0.5 };
    }
    d.down = true;
    set.dirty = true;
    it.quat = new THREE.Quaternion();
    this._pose(fall);
    if (fall.t < 1) this.falling.push(fall);
    set.chunk.markDirty();
    if (d.spans) for (const sp of d.spans) { if (!sp.it.hidden) { sp.it.hidden = true; sp.set.chunk.markDirty(); } }
    if (d.att) for (const a of d.att) this.batch.setHidden(a, true);
    if (d.lamp) this._fall(this.lamps, d.lamp, 0, 0, fall);
    this.stats.down++;
    if (!like) {
      const city = this.city;
      city.emit('poleDown', { x: it.x, z: it.z });
      const now = performance.now();
      if (now - this._sfxT > 280) { this._sfxT = now; city.emit('sfx', { kind: 'crash', x: it.x, z: it.z, gain: 0.4 }); }
    }
    return fall;
  }

  _pose(f) {
    const e = Math.min(1, f.t), a = f.ang * e * e;      // gathers speed as it goes over
    f.it.quat.copy(_qa.setFromAxisAngle(_ax.set(f.ax, 0, f.az), a)).multiply(_qb.setFromAxisAngle(UP, f.it.rot));
  }

  /** A light prop is carried off by the wind (or buried): it disappears and a piece of debris flies. */
  _blow(it, quiet = false) {
    if (it.hidden) return false;
    this.batch.setHidden(it, true);
    this.stats.blown++;
    if (!quiet) this.city.debris?.spawn?.(it.x, it.y + 1, it.z, 1, 'roof', 1);
    return true;
  }

  /**
   * Storm damage. Every pole, lamp, signal and shelter within `radius` falls along (dirX, dirZ)
   * with probability `chance`; light props (parasols, carts, bins, crates …) are blown away.
   * @returns {number} how many things went
   */
  topple(x, z, radius, dirX = 0, dirZ = 0, chance = 1) {
    let n = 0;
    const tmp = this._tmp;
    for (const set of [this.poles, this.lamps, this.signals, this.shelters]) {
      tmp.length = 0;
      set.chunk.near(x, z, radius, tmp);
      for (let i = 0; i < tmp.length; i++) {
        const it = tmp[i], d = it.data;
        if (d.down || d.host || Math.random() >= chance) continue;      // a lamp on a utility pole goes with its pole
        if (this._fall(set, it, dirX, dirZ)) n++;
      }
    }
    tmp.length = 0;
    this.batch.near(x, z, radius, (it) => { if (it.data?.light && Math.random() < chance) tmp.push(it); });
    for (let i = 0; i < tmp.length; i++) if (this._blow(tmp[i])) n++;
    tmp.length = 0;
    return n;
  }

  /** Street lamps and signals within `radius` go dark (on = false) or come back (on = true). */
  setPower(x, z, radius, on) {
    const tmp = this._tmp;
    for (const set of [this.lamps, this.signals]) {
      tmp.length = 0;
      set.chunk.near(x, z, radius, tmp);
      for (let i = 0; i < tmp.length; i++) { const d = tmp[i].data; d.off = on ? 0 : d.off | 1; }
      if (tmp.length) set.dirty = true;
    }
    tmp.length = 0;
  }

  // a building lost its supply: the street outside goes patchy
  _buildingPower(ev) {
    const b = ev?.building;
    if (!b) return;
    const tmp = this._tmp;
    tmp.length = 0;
    this.lamps.chunk.near(b.cx, b.cz, 40, tmp);
    for (let i = 0; i < tmp.length; i++) {
      const d = tmp[i].data;
      if (ev.on) d.off &= ~2; else if (Math.random() < 0.5) d.off |= 2;
    }
    if (tmp.length) this.lamps.dirty = true;
    tmp.length = 0;
  }

  // a falling tree takes the lines (and the pole) with it
  _treeFell(ev) {
    const t = ev?.tree;
    if (!t) return;
    let dx = ev.dx || 0, dz = ev.dz || 0;
    const L = Math.hypot(dx, dz);
    if (L > 1e-4) { dx /= L; dz /= L; } else { dx = 1; dz = 0; }
    const reach = 4.5 * (t.s || 1), cx = t.x + dx * reach, cz = t.z + dz * reach;
    const tmp = this._tmp;
    tmp.length = 0;
    this.poles.chunk.near(cx, cz, 6, tmp);
    const nP = tmp.length;
    this.lamps.chunk.near(cx, cz, 3.5, tmp);
    for (let i = 0; i < tmp.length; i++) {
      const it = tmp[i];
      if (it.data.down || it.data.host) continue;
      this._fall(i < nP ? this.poles : this.lamps, it, dx, dz);
    }
    tmp.length = 0;
  }

  /** Put everything back up and switch it on again. */
  restore() {
    for (const set of this.sets) {
      let any = false;
      for (const it of set.chunk.items) {
        const d = it.data;
        if (it.hidden) { it.hidden = false; any = true; }
        if (!d) continue;
        if (d.down) { d.down = false; it.quat = null; any = true; }
        if (d.off) { d.off = 0; any = true; }
        if (d.kind === 'signal') d.was = undefined;
      }
      if (any) { set.chunk.markDirty(); set.dirty = true; }
    }
    for (const it of this.batch.items) if (it.hidden) this.batch.setHidden(it, false);
    this.falling.length = 0;
    this.stats.down = 0; this.stats.blown = 0;
  }

  // ---- per frame -----------------------------------------------------------------------------------

  // a few things per frame are tested against the local wind; nothing at all in calm weather
  _wind(dt) {
    const wx = this.city.weather, list = this.windList, n = list.length;
    if (!n || !wx?.windAt) return;
    if ((wx.peakWind ?? 99) < 17) return;
    let count = Math.min(n, 260, Math.max(24, Math.ceil((n * dt) / 1.5)));
    const w = this._w;
    while (count-- > 0) {
      const e = list[this._wi];
      this._wi = (this._wi + 1) % n;
      const it = e.it, d = it.data;
      if (e.set ? d.down : it.hidden) continue;
      const r = wx.windAt(it.x, it.z, w) || w;
      const wxv = r.x, wzv = r.z;
      if (Math.hypot(wxv, wzv) < d.str) continue;
      if (e.set) this._fall(e.set, it, wxv, wzv); else this._blow(it);
    }
  }

  update(dt, simDt) {
    const city = this.city;
    if (!city.focus) return;

    if (simDt > 0) {
      this._wind(dt);
      const fl = this.falling;
      if (fl.length) {
        let w = 0;
        for (let i = 0; i < fl.length; i++) {
          const f = fl[i];
          if (!f.it.quat) continue;                         // restored meanwhile
          f.t += simDt / f.dur;
          this._pose(f);
          f.set.chunk.markDirty();
          if (f.t < 1) fl[w++] = f;
        }
        fl.length = w;
      }
    }

    // wires thinner than a pixel are widened to one and faded by the same factor
    const { camera, renderer } = city.app;
    this.uPix.value = Math.tan((camera.fov * Math.PI) / 360) / Math.max(1, renderer.domElement.height);

    for (const set of this.sets) {
      const m = set.chunk.mesh, v = m.instanceMatrix.version;
      set.chunk.update();
      if (set.state && (set.dirty || m.instanceMatrix.version !== v)) { set.dirty = false; set.write(); }
    }
    this._sigT += dt;
    if (this._sigT > 0.2) { this._sigT = 0; this._writeSignals(false); }

    const nl = this.lamps.chunk.mesh.count, ns = this.signals.chunk.mesh.count;
    this.pools.count = nl;
    this.pools.visible = nl > 0 && city.uNight.value > 0.12;
    this.glow.count = ns;
    this.glow.visible = ns > 0;

    this.batch.update();

    this._statT += dt;
    if (this._statT > 0.5) {
      this._statT = 0;
      this.stats.drawn = nl + ns + this.poles.chunk.mesh.count + this.shelters.chunk.mesh.count + this.batch.drawn;
    }
  }

  dispose() {
    const g = this.city.group;
    for (const set of this.sets) {
      set.chunk.dispose();
      set.chunk.mesh.geometry?.dispose();
      set.chunk.mesh.material?.dispose();
    }
    for (const m of [this.pools, this.glow]) { g.remove(m); m.geometry.dispose(); m.material.dispose(); }
    this.batch.dispose();
    this.falling.length = 0; this.windList.length = 0; this.sites.clear();
  }
}
