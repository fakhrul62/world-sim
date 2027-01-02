// The body of a pedestrian, modelled and animated in code: lofted limbs and garments at three levels of
// detail, and the material that dresses, colours and walks them in the vertex shader. Everybody shares one
// mesh per level: garments somebody does not wear are folded away to a point. See ../people.js.
import * as THREE from 'three/webgpu';
import { abs, asin, attribute, clamp, cos, float, floor, fract, instancedBufferAttribute, mat4, max, min, mix, normalize, sin, smoothstep, step, transformNormalToView, varying, vec3, vec4 } from 'three/tsl';

const TAU = Math.PI * 2;
// colour regions, turned into the wearer's colours per vertex
const SKIN = 0, TOP = 1, BOT = 2, HAIR = 3, SHOE = 4, SKIRT = 5, SASH = 6, SLEEVE = 7, FRONT = 8, COVER = 9, CAP = 10,
  BEARD = 11, LONG = 12, HEM = 13, SOLE = 14, WHITE = 15, IRIS = 16, LIP = 17, BAG = 18;
// what a vertex hangs on
const BODY = 0, LEG = 1, ARM = 2, WRAP = 3;
const HIP = 0.9, KNEE = 0.49, ANKLE = 0.085, SHOULDER = 1.41, ELBOW = 1.13, WAIST = 0.98;
/** Where the left hand holds an umbrella: x, z (m). */
export const GRIP = [0.215, 0.24];

/** What somebody wears: add these up in p.flags (they travel to the shader as one exact float). */
export const WEAR = {
  skirtTop: 1, sleeve: 2, sash: 4, hijab: 8, cap: 16, beard: 32, long: 64, bag: 128, jacket: 256, sandal: 512,
  border: 1024, female: 2048, kid: 4096, pale: 8192,
};

/** Four 0..1 pose weights (arms raised, umbrella, hand over the head, running) in one exact float. */
export const packPose = (a, b, c, d) => Math.round(a * 63) + Math.round(b * 63) * 64 + Math.round(c * 63) * 4096 + Math.round(d * 63) * 262144;

// ---- shape: rows are [y, half width, reach forwards, reach backwards, centre x, centre z] --------------------

const TORSO = [
  [0.84, 0.181, 0.125, 0.128], [0.93, 0.17, 0.112, 0.118], [1.05, 0.151, 0.108, 0.098], [1.18, 0.16, 0.117, 0.101], [1.29, 0.174, 0.122, 0.108],
  [1.37, 0.18, 0.11, 0.107], [1.42, 0.165, 0.088, 0.094], [1.452, 0.115, 0.07, 0.08], [1.472, 0.068, 0.06, 0.068], [1.488, 0.06, 0.055, 0.064],
];
const PELVIS = [[0.77, 0, 0, 0], [0.8, 0.14, 0.085, 0.1], [0.9, 0.158, 0.103, 0.112], [1, 0.14, 0.098, 0.09]];
const TROUSERS = [
  [0.095, 0.055, 0.058, 0.06, 0.1, -0.008], [0.2, 0.054, 0.056, 0.062, 0.1, -0.008], [0.33, 0.058, 0.056, 0.07, 0.1, -0.008], [0.43, 0.06, 0.06, 0.066, 0.099, -0.003],
  [0.49, 0.062, 0.066, 0.06, 0.098], [0.55, 0.067, 0.07, 0.066, 0.096], [0.68, 0.078, 0.084, 0.082, 0.093], [0.8, 0.074, 0.086, 0.092, 0.089], [0.9, 0.05, 0.066, 0.076, 0.084],
];
const ANKLES = [[0.06, 0.036, 0.04, 0.042, 0.1, -0.012], [0.12, 0.034, 0.034, 0.038, 0.1, -0.012]];
const FOOT = [
  [0, 0, 0, 0, 0.104, 0.04], [0.001, 0.043, 0.135, 0.108, 0.104, 0.032], [0.022, 0.047, 0.14, 0.11, 0.104, 0.032], [0.05, 0.043, 0.112, 0.1, 0.103, 0.028],
  [0.08, 0.037, 0.055, 0.075, 0.101, 0.012], [0.098, 0.034, 0.034, 0.04, 0.1, -0.008],
];
const UPPER_ARM = [
  [1.17, 0.043, 0.046, 0.046, 0.2], [1.24, 0.046, 0.05, 0.05, 0.194], [1.33, 0.05, 0.056, 0.056, 0.185], [1.385, 0.05, 0.056, 0.056, 0.176], [1.42, 0.041, 0.047, 0.048, 0.163], [1.441, 0, 0, 0, 0.145],
];
const FOREARM = [
  [0.885, 0.027, 0.031, 0.031, 0.222, 0.004], [0.96, 0.034, 0.037, 0.036, 0.217, 0.002], [1.05, 0.039, 0.042, 0.04, 0.211], [1.1, 0.039, 0.041, 0.041, 0.208],
  [1.16, 0.04, 0.042, 0.042, 0.204], [1.19, 0.039, 0.041, 0.041, 0.202],
];
const HAND = [
  [0.7, 0, 0, 0, 0.226, 0.01], [0.715, 0.009, 0.018, 0.018, 0.226, 0.008], [0.765, 0.012, 0.034, 0.032, 0.226, 0.004], [0.81, 0.015, 0.041, 0.036, 0.225, 0.003],
  [0.85, 0.017, 0.037, 0.034, 0.224, 0.003], [0.9, 0.021, 0.025, 0.025, 0.222, 0.003],
];
const THUMB = [[0.772, 0, 0, 0, 0.222, 0.056], [0.784, 0.009, 0.009, 0.009, 0.222, 0.055], [0.82, 0.011, 0.012, 0.012, 0.222, 0.046], [0.852, 0.011, 0.012, 0.012, 0.222, 0.03]];
const NECK = [[1.44, 0.056, 0.05, 0.056], [1.5, 0.052, 0.046, 0.052], [1.55, 0.051, 0.05, 0.056]];
const HEAD = [
  [1.487, 0, 0, 0, 0, 0.05], [1.492, 0.025, 0.05, 0.03, 0, 0.022], [1.512, 0.046, 0.071, 0.05], [1.54, 0.06, 0.081, 0.066], [1.575, 0.069, 0.085, 0.081], [1.61, 0.073, 0.086, 0.092],
  [1.645, 0.074, 0.088, 0.096], [1.68, 0.068, 0.079, 0.088], [1.702, 0.052, 0.06, 0.067], [1.716, 0, 0, 0],
].map(([y, a, b, c, x = 0, z = 0.012]) => [y, a, b, c, x, z]);
const shell = (rows) => rows.map(([y, a, b, c, x = 0, z = 0.012]) => [y, a, b, c, x, z]);
const HAIRCUT = shell([[1.53, 0.058, 0.06, 0.066], [1.575, 0.073, 0.08, 0.088], [1.61, 0.077, 0.09, 0.101], [1.645, 0.079, 0.091, 0.105], [1.668, 0.077, 0.089, 0.102], [1.69, 0.07, 0.083, 0.094], [1.716, 0.051, 0.062, 0.069], [1.73, 0, 0, 0]]);
const LOCKS = [[1.2, 0.05, 0.02, 0.128], [1.3, 0.07, 0.02, 0.132], [1.4, 0.074, 0.02, 0.122], [1.48, 0.07, 0.02, 0.096], [1.56, 0.074, 0.02, 0.092], [1.62, 0.078, 0.02, 0.094]];
const CHIN = shell([[1.47, 0, 0, 0, 0, 0.06], [1.48, 0.03, 0.062, 0.02], [1.505, 0.051, 0.082, 0.04], [1.533, 0.066, 0.089, 0.055], [1.575, 0.076, 0.087, 0.06]]);
const TUPI = shell([[1.672, 0.084, 0.1, 0.109], [1.7, 0.083, 0.099, 0.107], [1.738, 0.074, 0.088, 0.096], [1.745, 0, 0, 0]]);
const HIJAB = shell([
  [1.31, 0.185, 0.135, 0.136, 0, 0], [1.39, 0.172, 0.118, 0.122, 0, 0], [1.45, 0.11, 0.095, 0.1, 0, 0.004], [1.498, 0.078, 0.092, 0.086], [1.54, 0.081, 0.096, 0.094], [1.61, 0.088, 0.099, 0.112],
  [1.662, 0.086, 0.1, 0.112], [1.7, 0.073, 0.086, 0.096], [1.726, 0.048, 0.056, 0.064], [1.74, 0, 0, 0],
]);
const CLOTH = [[0.1, 0.196, 0.18, 0.184], [0.15, 0.195, 0.178, 0.182], [0.38, 0.195, 0.168, 0.178], [0.58, 0.195, 0.156, 0.168], [0.76, 0.192, 0.143, 0.153], [0.89, 0.187, 0.132, 0.138], [0.962, 0.176, 0.122, 0.126], [0.985, 0.14, 0.09, 0.09]];
const PACK = [[1.03, 0, 0, 0, 0, -0.17], [1.035, 0.12, 0.05, 0.055, 0, -0.16], [1.18, 0.138, 0.055, 0.08, 0, -0.16], [1.36, 0.125, 0.05, 0.06, 0, -0.155], [1.415, 0.07, 0.03, 0.03, 0, -0.145], [1.42, 0, 0, 0, 0, -0.145]];

/** Height of the front (dir 1) or back (-1) of a form at (x, y). */
function surface(rows, x, y, dir, pow) {
  let i = 0;
  while (i < rows.length - 2 && y > rows[i + 1][0]) i++;
  const a = rows[i], b = rows[i + 1], t = Math.min(1, Math.max(0, (y - a[0]) / (b[0] - a[0]))), at = (c) => (a[c] || 0) + ((b[c] || 0) - (a[c] || 0)) * t;
  return at(5) + dir * at(dir > 0 ? 2 : 3) * Math.max(0, 1 - Math.min(1, Math.abs(x) / at(1)) ** pow) ** (1 / pow);
}

function sculptor() {
  const pos = [], nrm = [], part = [], idx = [];
  const g = {
    /**
     * A smooth skin over rows of points, bottom row first, columns anticlockwise seen from below.
     * region(i, j) names the colour of each patch, or -1 for a hole; side -1 mirrors it to the right.
     */
    sheet(rows, region, { side = 1, limb = BODY, closed = true, shade = () => 1 } = {}) {
      const n = rows[0].length, last = rows.length - 1, seen = new Map();
      const wrap = (j) => (closed ? (j + n) % n : Math.min(n - 1, Math.max(0, j)));
      const vertex = (i, j, r) => {
        j = wrap(j);
        const key = r * 1e6 + i * 1000 + j;
        if (seen.has(key)) return seen.get(key);
        const p = rows[i][j], a = rows[Math.max(0, i - 1)][j], b = rows[Math.min(last, i + 1)][j], c = rows[i][wrap(j - 1)], d = rows[i][wrap(j + 1)];
        const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = d[0] - c[0], vy = d[1] - c[1], vz = d[2] - c[2];
        let x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z);
        if (l < 1e-9) { x = z = 0; y = i ? 1 : -1; l = 1; }                        // the tip of a closed end
        pos.push(p[0] * side, p[1], p[2]);
        nrm.push((x / l) * side, y / l, z / l);
        part.push(r + 0.45 * (1 - Math.min(1, Math.max(0, shade(p[0], p[1], p[2])))), side, limb);
        seen.set(key, pos.length / 3 - 1);
        return pos.length / 3 - 1;
      };
      const tri = (a, b, c) => { if (side > 0) idx.push(a, b, c); else idx.push(a, c, b); };
      const same = (p, q) => Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]) < 1e-7;
      for (let i = 0; i < last; i++) for (let j = 0; j < (closed ? n : n - 1); j++) {
        const r = region(i, j);
        if (r < 0) continue;
        const a = vertex(i, j, r), b = vertex(i + 1, j, r), c = vertex(i, j + 1, r), d = vertex(i + 1, j + 1, r);
        if (!same(rows[i][j], rows[i][wrap(j + 1)])) tri(a, b, c);
        if (!same(rows[i + 1][j], rows[i + 1][wrap(j + 1)])) tri(c, b, d);
      }
    },
    /** A closed form through `rows` with n sides; region gets (row, angle away from straight ahead). */
    loft(rows, n, region, { pow = 2, ripple = 0, ...o } = {}) {
      const rot = n % 4 ? Math.PI / 2 - Math.PI / n : n === 8 ? Math.PI / 8 : 0, k = 2 / pow;
      const pts = rows.map(([y, rx, rf, rb, cx = 0, cz = 0], i) => Array.from({ length: n }, (_, j) => {
        const a = rot + (j / n) * TAU, c = Math.cos(a), s = Math.sin(a), f = 1 + ripple * Math.sin(a * 9 + 1) * (1 - i / (rows.length - 1));
        return [cx + Math.sign(c) * Math.abs(c) ** k * rx * f, y, cz + Math.sign(s) * Math.abs(s) ** k * (s > 0 ? rf : rb) * f];
      }));
      const away = (j) => { const a = Math.abs(rot + ((j + 0.5) / n) * TAU - Math.PI / 2) % TAU; return a > Math.PI ? TAU - a : a; };
      g.sheet(pts, typeof region === 'number' ? () => region : (i, j) => region(i, away(j)), o);
    },
    /** A small painted shape lying on the face. */
    patch(x, y, w, h, r, lift) {
      const row = (v, k) => [1, 0.5, 0, -0.5, -1].map((u) => { const px = x + (u * w * k) / 2; return [px, v, surface(HEAD, px, v, 1, 2) + lift]; });
      g.sheet([row(y - h / 2, 0.55), row(y, 1), row(y + h / 2, 0.55)], () => r, { closed: false });
    },
    geometry() {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
      geo.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 3));
      geo.setIndex(idx);
      return geo;
    },
  };
  return g;
}

/** Orna or sari end: from the right hip over the chest and the left shoulder, then down the back. */
function sash(g, steps, across) {
  const path = [[-0.125, 0.96, 1], [-0.07, 1.12, 1], [0.0, 1.27, 1], [0.055, 1.38, 1], [0.078, 1.43, 1], [0.088, 1.49, 0], [0.09, 1.43, -1], [0.09, 1.36, -1], [0.088, 1.2, -1], [0.084, 1, -1], [0.08, 0.84, -1]];
  const use = steps ? path : [0, 2, 4, 5, 6, 8, 10].map((i) => path[i]), rows = [];
  for (const [x, y, dir] of use) {
    const row = [];
    for (let j = 0; j <= across; j++) {
      const u = j / across - 0.5, px = x - u * 0.13, py = y - (dir > 0 ? u * -0.07 : 0);     // the band lies aslant on the chest
      if (dir === 0) row.push([px, y - Math.max(0, px - 0.05) * 0.34, -0.005]);
      else row.push([px, py, surface(TORSO, px, Math.max(0.85, py), dir, 2.3) + dir * (y < 1 ? 0.055 : y > 1.4 ? 0.034 : 0.02)]);
    }
    rows.push(row);
  }
  g.sheet(rows, () => SASH, { closed: false });
}

/** detail 2 = a few metres away (face, hands, folds), 1 = across the street, 0 = down the road. */
export function figureGeometry(detail) {
  const g = sculptor(), hi = detail === 2, lo = detail === 0;
  const few = (rows, ...keep) => (hi ? rows : keep.map((i) => rows.at(i)));
  const N = hi ? 16 : lo ? 6 : 8, n = hi ? 10 : lo ? 3 : 5;
  const folds = (x, y) => 0.8 + 0.2 * Math.min(1, Math.abs(y - 1.05) * 6) - (Math.abs(x) > 0.14 && y > 1 && y < 1.36 ? 0.25 : 0);   // under the arms, at the waist
  const coat = lo ? TOP : (i, a) => (a < 0.42 ? FRONT : TOP);

  g.loft(lo ? [0, 2, 5, 8].map((i) => TORSO[i]) : few(TORSO, 0, 2, 4, 5, 6, 8), N, coat, { pow: 2.3, shade: folds });
  for (const side of [1, -1]) {
    const leg = { side, limb: LEG }, arm = { side, limb: ARM };
    g.loft(lo ? [0, 4, 8].map((i) => TROUSERS[i]) : few(TROUSERS, 0, 2, 4, 5, 7, 8), n, BOT, { ...leg, shade: (x, y) => 1 - 0.3 * Math.min(1, Math.max(0, (y - 0.5) * 2.5)) * (x < 0.09 ? 1 : 0.3) });
    g.loft(lo ? [1, 5].map((i) => FOOT[i]) : few(FOOT, 0, 2, 3, 5), hi ? 12 : lo ? 4 : 6, (i) => (i < (hi ? 2 : 1) && !lo ? SOLE : SHOE), { ...leg, pow: 2.3 });
    g.loft(lo ? [0, 3, 5].map((i) => UPPER_ARM[i]) : few(UPPER_ARM, 0, 2, 3, 5), n, TOP, arm);
    g.loft(lo ? [0, 5].map((i) => FOREARM[i]) : few(FOREARM, 0, 2, 4, 5), n, SLEEVE, arm);
    g.loft(lo ? [0, 3, 5].map((i) => HAND[i]) : few(HAND, 0, 2, 5), hi ? 8 : lo ? 3 : 4, SKIN, arm);
    if (!lo) g.loft(ANKLES, hi ? 8 : 4, SKIN, leg);
    if (hi) g.loft(THUMB, 6, SKIN, arm);
  }
  g.loft(lo ? [0, 4, 6, 9].map((i) => HEAD[i]) : few(HEAD, 0, 2, 4, 6, 7, 9), N, SKIN, { shade: (x, y, z) => (y < 1.5 ? 0.75 : 1) });
  const hair = lo ? [HAIRCUT[1], [1.662, 0.079, 0.094, 0.104, 0, 0.012], [1.71, 0.058, 0.068, 0.076, 0, 0.012], HAIRCUT[7]] : few(HAIRCUT, 0, 1, 3, 5, 7);
  g.loft(hair, N, (i, a) => {                                                         // off the face, round at the forehead
    const y = hair[i][0];
    return a < (y < 1.56 ? 1.9 : y < 1.6 ? 1.6 : y < 1.66 ? 1.25 : y < 1.68 && !lo ? 0.8 : 0) ? -1 : HAIR;
  });
  const cloth = lo ? [0, 4, 6].map((i) => CLOTH[i]) : few(CLOTH, 0, 1, 3, 5, 6, 7);
  g.loft(cloth, hi ? 30 : lo ? 6 : 10, (i) => (i || lo ? SKIRT : HEM), { limb: WRAP, ripple: hi ? 0.035 : 0 });
  if (lo) return g.geometry();

  g.loft(PELVIS, N, BOT, { shade: () => 0.7 });
  g.loft(NECK, hi ? 12 : 6, SKIN, { shade: (x, y) => (y > 1.52 ? 0.6 : 0.8) });
  const veil = few(HIJAB, 0, 2, 3, 5, 6, 9);
  g.loft(veil, N, (i, a) => (veil[i][0] > 1.49 && veil[i][0] < 1.65 && a < 0.95 ? -1 : COVER), { shade: (x, y) => (Math.abs(y - 1.47) < 0.04 ? 0.75 : 1) });
  g.loft(few(TUPI, 0, 2, 3), N, CAP);
  g.loft(few(CHIN, 0, 2, 4), N, (i, a) => (a < (i >= (hi ? 3 : 1) ? 1.7 : 2) && !(i >= (hi ? 3 : 1) && a < 0.9) ? BEARD : -1));
  g.loft(few(PACK, 0, 1, 3, 5), hi ? 12 : 6, BAG, { pow: 3 });
  // loose hair covers the back half only
  const m = hi ? 10 : 4;
  g.sheet(few(LOCKS, 0, 2, 3, 5).map(([y, rx, , rb]) => Array.from({ length: m + 1 }, (_, j) => { const a = Math.PI * (1.08 + 0.84 * (j / m)); return [Math.cos(a) * rx, y, Math.sin(a) * rb]; })), () => LONG, { closed: false });
  sash(g, hi, hi ? 4 : 2);
  if (hi) {
    for (const s of [1, -1]) {
      g.patch(0.031 * s, 1.609, 0.027, 0.0105, WHITE, 0.0015);
      g.patch(0.031 * s, 1.609, 0.012, 0.0115, IRIS, 0.0028);
      g.patch(0.032 * s, 1.63, 0.036, 0.008, HAIR, 0.002);
      g.loft([[1.572, 0, 0, 0, 0.07, 0.008], [1.58, 0.008, 0.009, 0.012, 0.072, 0.006], [1.612, 0.011, 0.014, 0.018, 0.076, 0.002], [1.632, 0, 0, 0, 0.075, 0.002]], 6, SKIN, { side: s, shade: () => 0.85 });
    }
    g.patch(0, 1.5425, 0.046, 0.013, LIP, 0.002);
    g.patch(0, 1.5575, 0.056, 0.011, BEARD, 0.005);
    g.loft([[1.562, 0, 0, 0, 0, 0.096], [1.566, 0.014, 0.014, 0.01, 0, 0.096], [1.577, 0.0145, 0.022, 0.01, 0, 0.095], [1.6, 0.009, 0.012, 0.01, 0, 0.094], [1.62, 0, 0, 0, 0, 0.094]], 8, SKIN);
  }
  return g.geometry();
}

// ---- dressing, walking, lighting -------------------------------------------------------------------------

/**
 * colAttr = packed top, bottom, skin, hair colours; matrices = the instance matrices of the mesh;
 * styAttr = (skirt length 0..1, WEAR flags, brightness, wet line height);
 * animAttr = (walk phase, hip swing in radians, packPose(), packed headwear colour).
 */
export function figureMaterial(city, colAttr, styAttr, animAttr, matrices, detail) {
  const veiled = float(detail ? 0 : 1);
  const mat = new THREE.MeshLambertNodeMaterial();
  const P = attribute('position', 'vec3'), part = attribute('aPart', 'vec3');
  const col = instancedBufferAttribute(colAttr, 'vec4'), sty = instancedBufferAttribute(styAttr, 'vec4');
  const region = floor(part.x.add(0.02)), shade = part.x.sub(region).div(0.45).oneMinus(), side = part.y;
  const eq = (v, k) => step(v.sub(k).abs(), float(0.5));
  const is = (...ks) => ks.map((k) => eq(region, k)).reduce((a, b) => a.add(b));
  const wears = (bit) => floor(fract(sty.y.div(bit * 2)).mul(2.0));
  const skirted = step(float(0.01), sty.x), wrapped = step(float(0.7), sty.x), female = wears(WEAR.female);
  const leg = eq(part.z, LEG), arm = eq(part.z, ARM), wrap = eq(part.z, WRAP), trunk = arm.oneMinus();

  // ---- fit: garments left at home shrink to a point inside the chest; a short skirt is the long one pulled up
  const absent = (flag, ...ks) => is(...ks).mul(flag.oneMinus());
  const worn = absent(skirted, SKIRT, HEM).add(absent(wears(WEAR.sash), SASH)).add(absent(wears(WEAR.hijab), COVER)).add(absent(wears(WEAR.cap), CAP))
    .add(absent(wears(WEAR.beard), BEARD)).add(absent(wears(WEAR.long), LONG)).add(absent(wears(WEAR.bag), BAG)).oneMinus();
  const y0 = mix(P.y, P.y.sub(WAIST).mul(sty.x).add(WAIST), wrap);
  const head = smoothstep(1.44, 1.5, P.y).mul(trunk), bell = (c, w) => { const d = P.y.sub(c).div(w); return d.mul(d).oneMinus().max(0.0); };
  const big = head.mul(wears(WEAR.kid)).mul(0.17).add(1.0);                          // children have larger heads for their height
  const slim = female.mul(bell(0.9, 0.2).mul(0.07).sub(smoothstep(1.15, 1.38, P.y).mul(head.oneMinus()).mul(0.09))).mul(trunk).add(1.0);
  const bust = female.mul(bell(1.27, 0.1)).mul(trunk).mul(step(float(0.05), P.z)).mul(0.026);
  let x = P.x.mul(big).mul(slim).sub(female.mul(arm).mul(side).mul(0.014)), y = mix(y0, P.y.sub(1.47).mul(big).add(1.47), head), z = P.z.mul(big).add(bust);
  // a tunic hangs closer than a full-length skirt
  const hang = wrap.mul(wrapped.oneMinus()).mul(smoothstep(0.3, 0.9, P.y).oneMinus()).mul(0.06).oneMinus();
  // and whatever is under it is tucked in
  const tuck = skirted.mul(eq(part.z, BODY)).mul(is(SASH, BAG).oneMinus()).mul(smoothstep(0.9, 0.98, P.y).oneMinus()).mul(0.12).oneMinus();
  x = x.mul(hang).mul(tuck); z = z.mul(hang).mul(tuck);
  let n = attribute('normal', 'vec3');

  const anim = instancedBufferAttribute(animAttr, 'vec4');
  const ph = anim.x, A = anim.y;
  const six = (k) => fract(floor(anim.z.div(k)).div(64.0)).mul(64.0 / 63.0);
  const raise = six(1.0), brolly = six(64.0), cover = six(4096.0), run = six(262144.0), moving = smoothstep(0.05, 0.16, A), idle = moving.oneMinus();
  const lp = ph.add(side.oneMinus().mul(Math.PI / 2));                             // the right leg is half a cycle behind
  const pace = (v) => asin(v.mul(0.93)).div(1.1944);                               // an even push along the ground instead of a pendulum
  const thigh = pace(sin(lp)).mul(A);
  // the knee folds while the foot is in the air, less inside a narrow wrap
  const knee = max(cos(lp.add(0.5)), 0.0).mul(min(A.mul(2.3), 1.5)).mul(wrapped.mul(0.55).oneMinus()).add(run.mul(0.25)).mul(moving);
  const foot = sin(lp).mul(A).mul(0.85).sub(knee.mul(0.4));

  // arms answer the opposite leg; people standing about talk with their hands
  const talk = max(sin(ph.mul(0.8).add(side.mul(1.7))), 0.0).mul(idle), left = step(0.0, side), right = left.oneMinus(), fore = sin(lp).negate();
  let upper = fore.mul(A).mul(run.mul(0.25).add(0.8)).add(talk.mul(0.2)).add(0.03);
  let elbow = max(fore, 0.0).mul(A).mul(0.7).add(0.18).add(talk.mul(1.35)).add(run.mul(1.15));
  upper = mix(upper, sin(ph.add(side.mul(1.3))).mul(0.25).add(2.7), raise); elbow = mix(elbow, float(0.25), raise);
  upper = mix(upper, float(0.0), brolly.mul(left)); elbow = mix(elbow, float(2.1), brolly.mul(left));
  upper = mix(upper, fore.mul(0.06).add(2.3), cover.mul(right)); elbow = mix(elbow, float(1.0), cover.mul(right));

  // turn (y, z) about the joint at height py; the normal goes round with it
  const turn = (ang, py, pz = 0) => {
    const c = cos(ang), s = sin(ang), dy = y.sub(py), dz = z.sub(pz);
    y = dy.mul(c).add(dz.mul(s)).add(py); z = dz.mul(c).sub(dy.mul(s)).add(pz);
    n = vec3(n.x, n.y.mul(c).add(n.z.mul(s)), n.z.mul(c).sub(n.y.mul(s)));
  };
  const below = (at, w) => smoothstep(at - w, at + w, P.y).oneMinus();
  const bent = below(ELBOW, 0.045).mul(arm), shin = below(KNEE, 0.06).mul(leg);
  // the hand over the head comes in towards the middle
  x = x.sub(side.mul(cover).mul(right).mul(bent).mul(float(ELBOW).sub(P.y)).mul(0.55));
  turn(foot.sub(thigh).add(knee).mul(below(ANKLE, 0.015)).mul(leg), ANKLE, -0.01);
  turn(elbow.mul(bent).sub(knee.mul(shin)), mix(float(KNEE), float(ELBOW), arm));
  // cloth is pushed out by whichever leg is in front of or behind it
  const stride = pace(sin(ph)).mul(A), reach = abs(stride).mul(0.75), follow = stride.mul(clamp(P.x.mul(9.0), -1.0, 1.0));
  const cloth = mix(min(follow, reach.negate()), max(follow, reach), smoothstep(-0.06, 0.06, P.z)).mul(smoothstep(0.55, 0.95, y).oneMinus().mul(0.4).add(0.6));
  turn(thigh.mul(leg).add(upper.mul(arm)).add(cloth.mul(wrap).mul(step(y, HIP))), mix(float(HIP), float(SHOULDER), arm));

  // shoulders turn against the hips, the head looks ahead (or around, when there is time)
  const twist = mix(sin(ph).mul(A).mul(0.28).mul(smoothstep(0.95, 1.35, P.y)), sin(ph.mul(0.5)).mul(0.45).mul(idle), head);
  const ct = cos(twist), st = sin(twist), tx = x;
  x = tx.mul(ct).sub(z.mul(st)); z = z.mul(ct).add(tx.mul(st));
  n = vec3(n.x.mul(ct).sub(n.z.mul(st)), n.y, n.z.mul(ct).add(n.x.mul(st)));
  // the hips sink as the legs spread, and sway over the standing foot
  const spread = cos(min(abs(stride), 0.45)).oneMinus().mul(HIP * 0.85), up = smoothstep(0.1, 0.9, P.y);
  y = y.sub(spread).sub(run.mul(0.02)).add(run.mul(abs(cos(ph))).mul(0.05));
  x = x.add(mix(sin(ph).mul(0.012), cos(ph).mul(-0.014), moving).mul(up));

  // positionNode replaces the already instanced position, so the pose goes through the instance matrix here
  const column = (k) => instancedBufferAttribute(new THREE.InterleavedBufferAttribute(matrices, 4, k * 4), 'vec4');
  const c0 = column(0), c1 = column(1), c2 = column(2), c3 = column(3);
  mat.positionNode = mat4(c0, c1, c2, c3).mul(vec4(mix(vec3(0.0, 1.2, 0.0), vec3(x, y, z), worn), 1.0)).xyz;
  mat.normalNode = normalize(varying(transformNormalToView(normalize(c0.xyz.mul(n.x).add(c1.xyz.mul(n.y)).add(c2.xyz.mul(n.z)).add(vec3(0.0, 1e-5, 0.0))))));

  // ---- colours, worked out per vertex: packed colours must not be interpolated before they are unpacked
  const unpack = (v) => {
    const b = floor(v.div(65536.0)), rest = v.sub(b.mul(65536.0)), g = floor(rest.div(256.0)), c = vec3(rest.sub(g.mul(256.0)), g, b).div(255.0);
    return c.mul(c);
  };
  const top = unpack(col.x), bot = unpack(col.y), skin = unpack(col.z), hair = unpack(col.w), wear = unpack(anim.w);
  const capped = min(wears(WEAR.hijab).add(wears(WEAR.cap)), 1.0).mul(veiled);          // the distant figure has hair only
  const robe = mix(bot, top, wears(WEAR.skirtTop));
  const shoe = mix(vec3(0.045, 0.036, 0.03), vec3(0.6, 0.6, 0.58), wears(WEAR.pale));
  const paint = [
    [skin, SKIN], [top, TOP], [mix(bot, skin, wrapped.mul(wears(WEAR.skirtTop).oneMinus())), BOT], [mix(hair, wear, capped), HAIR], [hair, LONG], [mix(shoe, skin, wears(WEAR.sandal)), SHOE],
    [robe, SKIRT], [bot, SASH], [mix(skin, top, wears(WEAR.sleeve)), SLEEVE], [mix(top, vec3(0.62, 0.61, 0.58), wears(WEAR.jacket)), FRONT], [wear, COVER, CAP],
    [mix(hair, skin, 0.12), BEARD], [mix(robe, vec3(0.52, 0.3, 0.06), wears(WEAR.border)), HEM], [mix(shoe, vec3(0.05), 0.5), SOLE],
    [vec3(0.4, 0.37, 0.34), WHITE], [vec3(0.02, 0.012, 0.008), IRIS], [skin.mul(vec3(0.78, 0.5, 0.5)), LIP], [bot.mul(0.5).add(vec3(0.02)), BAG],
  ];
  const base = paint.map(([c, ...ks]) => c.mul(is(...ks))).reduce((a, b) => a.add(b));
  // cloth below the water line is soaked dark; brightness follows the cloud shadow at the person's feet
  const soaked = smoothstep(sty.w.sub(0.3), sty.w.add(0.1), y0).oneMinus();
  const vCol = varying(base.mul(shade).mul(soaked.mul(0.45).oneMinus()).mul(sty.z));
  mat.colorNode = vCol;
  mat.emissiveNode = vCol.mul(city.uNight).mul(0.1);                 // a little street light so the night is not empty
  return mat;
}
