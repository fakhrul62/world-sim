// Tree and shrub models: tapered limbs in real bark, and sprays of photographed leaves on alpha-tested cards
// (public/textures/foliage, see LICENSE.txt there). Three levels of detail per species share one silhouette.
//
// Vertex data: `leaf` = (brightness, kind) with kind 0 wood, 1 leaf card, 2 the dark leafy mass inside a crown,
// which closes the gaps between the cards. Leaf normals point away from the crown, so it is lit as one soft volume.
import * as THREE from 'three/webgpu';
import {
  attribute, clamp, dFdx, dFdy, float, instanceColor, length, log2, max, mix, normalLocal, normalViewGeometry, positionGeometry, positionLocal, positionView, sin, smoothstep, step, texture, time, uv, vec3, vec4,
} from 'three/tsl';
import { pbr } from './textures.js';
import { windAt } from './surface.js';

export const TREE_H = 7;            // model height at scale 1
const LEAF_MEAN = [0.13, 0.2, 0.052];   // average leaf colour of the atlas (linear); a tree's tint replaces it
// atlas cells as [u0, v0, u1, v1], stem at the bottom (the frond's stem is on the left)
// (a little inside the cells, so that smaller mip levels do not pick up the neighbours)
const BROAD = [0.012, 0.5, 0.488, 0.988], FINE = [0.512, 0.5, 0.988, 0.988], NEEDLE = [0.012, 0.004, 0.488, 0.488], FROND = [0.504, 0.264, 0.988, 0.486];
const DENSE = [0.17, 0.72, 0.36, 0.93], BARK = [0.51, 0.01, 0.99, 0.24];

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const { PI, sin: sn, cos: cs, min, max: mx, abs } = Math;
const GOLD = PI * (3 - Math.sqrt(5));
const lerp = (a, b, t) => a + (b - a) * t;

class Plant {
  constructor(lod, seed, centre, radius) {
    this.lod = lod; this.s = seed; this.C = centre; this.R = radius;
    this.wood = { pos: [], nrm: [], uv: [], leaf: [], idx: [] };
    this.leaf = { pos: [], nrm: [], uv: [], leaf: [], idx: [] };
  }

  rnd(a = 0, b = 1) { this.s = (this.s * 16807) % 2147483647; return a + (b - a) * (this.s / 2147483647); }

  /** Tapered limb through points; radii per point. */
  limb(pts, radii, sides, bright = 1) {
    const S = this.wood, base = S.pos.length / 3, n = pts.length;
    let e = V(1, 0, 0), run = 0;
    for (let i = 0; i < n; i++) {
      const d = V().subVectors(pts[min(n - 1, i + 1)], pts[mx(0, i - 1)]).normalize();
      if (abs(e.dot(d)) > 0.9) e = V(0, 0, 1);
      e = e.clone().addScaledVector(d, -e.dot(d)).normalize();
      const f = V().crossVectors(d, e);
      if (i) run += pts[i].distanceTo(pts[i - 1]);
      for (let k = 0; k <= sides; k++) {
        const a = (k / sides) * 2 * PI, nx = V().addScaledVector(e, cs(a)).addScaledVector(f, sn(a)), p = pts[i].clone().addScaledVector(nx, radii[i]);
        S.pos.push(p.x, p.y, p.z); S.nrm.push(nx.x, nx.y, nx.z);
        // the merged models take their bark from the leaf atlas, which cannot repeat
        if (this.lod) S.uv.push(lerp(BARK[0], BARK[2], k / sides), BARK[i % 2 ? 3 : 1]);
        else S.uv.push((k / sides) * mx(1, Math.round(radii[0] * 6)), run * 0.62);
        S.leaf.push(bright * lerp(1, 0.6, min(1, mx(0, (p.y - this.C.y * 0.55) / (this.C.y * 0.5)))), 0);
      }
    }
    for (let i = 0; i + 1 < n; i++) for (let k = 0; k < sides; k++) { const a = base + i * (sides + 1) + k, b = a + sides + 1; S.idx.push(a, a + 1, b, b, a + 1, b + 1); }
  }

  _leafVertex(p, u, v, kind, k = 1, up = 0.35) {
    const S = this.leaf, C = this.C, R = this.R, n = V((p.x - C.x) / R.x, (p.y - C.y) / R.y, (p.z - C.z) / R.z), d = min(1.1, n.length());
    n.y += up; n.normalize();
    S.pos.push(p.x, p.y, p.z); S.nrm.push(n.x, n.y, n.z); S.uv.push(u, v);
    // less light reaches the inside and the underside of the crown
    S.leaf.push(k * lerp(0.42, 1.08, d * d) * lerp(0.7, 1.08, min(1, mx(0, (p.y - C.y) / R.y * 0.5 + 0.5))), kind);
  }

  /** Spray of leaves: stem at `o`, growing along `d`, its flat side towards `face`; it sags by `bend`. */
  card(o, d, face, len, wid, cell, { bend = 0.12, k = 1, flip = false } = {}) {
    d = d.clone().normalize();
    const x = V().crossVectors(d, face).normalize(), z = V().crossVectors(x, d), S = this.leaf, base = S.pos.length / 3, n = this.lod ? 1 : 2;
    const [u0, v0, u1, v1] = cell;
    for (let j = 0; j <= n; j++) for (const e of [-0.5, 0.5]) {
      const t = j / n, p = o.clone().addScaledVector(d, t * len).addScaledVector(x, e * wid).addScaledVector(z, sn(t * PI) * len * 0.1);
      p.y -= bend * len * t * t;
      this._leafVertex(p, (e < 0) !== flip ? u0 : u1, lerp(v0, v1, t), 1, k);
    }
    for (let j = 0; j < n; j++) { const a = base + j * 2; S.idx.push(a, a + 1, a + 2, a + 2, a + 1, a + 3); }
  }

  /** Dark mass inside the crown. */
  core(scale, k = 0.55, detail = 0) {
    const g = new THREE.IcosahedronGeometry(1, detail), p = g.attributes.position, S = this.leaf, base = S.pos.length / 3, q = V(), [u0, v0, u1, v1] = DENSE;
    for (let i = 0; i < p.count; i++) {
      q.fromBufferAttribute(p, i);
      const w = 0.86 + 0.28 * abs(sn(q.x * 12.9 + q.y * 7.7 + q.z * 5.3)), c = i % 3;       // every facet shows the same dense bit of foliage
      q.multiplyScalar(w * scale).multiply(this.R).add(this.C);
      this._leafVertex(q, c === 2 ? (u0 + u1) / 2 : c ? u1 : u0, c === 2 ? v1 : v0, 2, k);
      S.idx.push(base + i);
    }
  }

  /** `n` sprays spread evenly over the crown's surface, `depth` of the way out. */
  cover(n, size, cell, { depth = 0.62, from = -0.75, jitter = 0.5, k = 1 } = {}) {
    for (let i = 0; i < n; i++) {
      const y = lerp(1, from, (i + 0.5) / n), r = Math.sqrt(1 - y * y), a = i * GOLD + this.rnd(-0.3, 0.3), out = V(cs(a) * r, y, sn(a) * r);
      const o = out.clone().multiplyScalar(depth * this.rnd(0.85, 1.1)).multiply(this.R).add(this.C);
      const grow = V(out.x, out.y * 0.6 + 0.35, out.z).add(V(this.rnd(-jitter, jitter), this.rnd(-jitter, jitter), this.rnd(-jitter, jitter)));
      const face = out.clone().add(V(this.rnd(-0.6, 0.6), 0.55, this.rnd(-0.6, 0.6))), L = size * this.rnd(0.85, 1.2);
      this.card(o.addScaledVector(grow.clone().normalize(), -L * 0.3), grow, face, L, L, cell, { k: k * this.rnd(0.86, 1.1), flip: i % 2 > 0 });
    }
  }

  /** @returns {{ wood, leaf }} geometries; merged into `leaf` alone when `merge` is set */
  build(merge) {
    const geo = (parts) => {
      const A = { pos: [], nrm: [], uv: [], leaf: [] }, idx = [];
      for (const S of parts) { const b = A.pos.length / 3; for (const k in A) for (const v of S[k]) A[k].push(v); for (const i of S.idx) idx.push(b + i); }
      const g = new THREE.BufferGeometry();
      for (const [n, a, w] of [['position', A.pos, 3], ['normal', A.nrm, 3], ['uv', A.uv, 2], ['leaf', A.leaf, 2]]) g.setAttribute(n, new THREE.Float32BufferAttribute(a, w));
      return g.setIndex(idx);
    };
    return merge ? { leaf: geo([this.wood, this.leaf]) } : { wood: geo([this.wood]), leaf: geo([this.leaf]) };
  }
}

/** Spreading broadleaf (rain tree, mango, oak): short trunk, forked limbs, wide crown. */
function broadleaf(lod) {
  const T = new Plant(lod, 71, V(0.05, 4.75, 0), V(3.0, 2.15, 3.0));
  const top = V(0.12, 2.5, 0.05), sides = [8, 5, 3][lod];
  if (lod === 0) T.limb([V(-0.02, -0.2, 0), V(0, 0.12, 0), V(0.02, 0.5, 0.01), V(-0.03, 1.3, 0.04), V(0.06, 2.0, 0), top], [0.46, 0.32, 0.245, 0.21, 0.2, 0.215], sides);
  else T.limb([V(0, -0.2, 0), V(-0.02, 1, 0.02), top], [0.36, 0.22, 0.2], sides);
  if (lod < 2) for (let i = 0; i < 7; i++) {
    const a = i * GOLD + 0.4, rise = T.rnd(1.5, 2.6), reach = i === 6 ? 0.5 : T.rnd(1.5, 2.2), o = V(top.x, top.y - (i % 3) * 0.22, top.z), dir = V(cs(a), 0, sn(a));
    const mid = o.clone().addScaledVector(dir, reach * 0.42).add(V(0, rise * 0.55, 0)), end = o.clone().addScaledVector(dir, reach).add(V(0, rise, 0));
    T.limb(lod ? [o, mid, end] : [o, o.clone().lerp(mid, 0.5).add(V(0, -0.08, 0)), mid, mid.clone().lerp(end, 0.55).addScaledVector(dir, 0.12), end], lod ? [0.13, 0.08, 0.03] : [0.17, 0.125, 0.095, 0.065, 0.03], lod ? 3 : 5);
    if (lod === 0) for (let j = 0; j < 4; j++) {
      const s = j < 2 ? mid : mid.clone().lerp(end, 0.55 + (j - 2) * 0.3), b = a + (j % 2 ? 1 : -1) * T.rnd(0.5, 1.1), L = T.rnd(0.8, 1.3), d = V(cs(b), T.rnd(0.25, 0.9), sn(b)).normalize(), e = s.clone().addScaledVector(d, L);
      T.limb([s, s.clone().lerp(e, 0.5).add(V(0, -0.06, 0)), e], [0.055, 0.035, 0.012], 3);
      for (let c = j % 2; c < 2; c++) {
        const g = d.clone().add(V(T.rnd(-0.7, 0.7), T.rnd(-0.1, 0.7), T.rnd(-0.7, 0.7)));
        T.card(s.clone().lerp(e, 0.45 + c * 0.4), g, V(T.rnd(-0.5, 0.5), 1, T.rnd(-0.5, 0.5)), T.rnd(1.3, 1.7), 1.5, BROAD, { k: T.rnd(0.85, 1.05), flip: c > 0, bend: 0.2 });
      }
    }
  }
  T.cover([38, 20, 9][lod], [1.95, 2.7, 3.7][lod], BROAD, { depth: [0.8, 0.7, 0.58][lod] });
  T.core([0.58, 0.64, 0.72][lod], [0.7, 0.7, 0.8][lod], lod ? 0 : 1);
  return T;
}

/** Tall, narrower tree with feathery foliage (neem, eucalyptus). */
function tall(lod) {
  const T = new Plant(lod, 137, V(0.05, 5.0, 0), V(1.85, 2.75, 1.85)), sides = [8, 5, 3][lod];
  const at = (y) => V(0.1 * sn(y * 0.9), y, 0.08 * sn(y * 1.3 + 1));
  T.limb(lod === 0 ? [-0.2, 0.15, 0.6, 1.6, 2.8, 4.0, 5.2, 6.4].map(at) : [at(-0.2), at(2), at(5.6)], lod === 0 ? [0.34, 0.235, 0.18, 0.16, 0.14, 0.11, 0.07, 0.03] : [0.26, 0.16, 0.05], sides);
  const n = [15, 6, 0][lod];
  for (let i = 0; i < n; i++) {
    const y = lerp(2.3, 6.0, i / (n - 1)), a = i * GOLD, L = lerp(1.75, 0.7, i / (n - 1)) * T.rnd(0.85, 1.1), o = at(y), d = V(cs(a), T.rnd(0.55, 0.95), sn(a)).normalize(), e = o.clone().addScaledVector(d, L);
    T.limb(lod ? [o, e] : [o, o.clone().lerp(e, 0.5).add(V(0, -0.09, 0)), e], lod ? [0.055, 0.02] : [0.07, 0.045, 0.015], lod ? 3 : 5);
    if (lod === 0) for (let c = 0; c < 3; c++) T.card(o.clone().lerp(e, 0.45 + c * 0.22), d.clone().add(V(T.rnd(-0.9, 0.9), T.rnd(-0.4, 0.4), T.rnd(-0.9, 0.9))), V(T.rnd(-0.6, 0.6), 1, T.rnd(-0.6, 0.6)), T.rnd(1.05, 1.45), 1.2, FINE, { k: T.rnd(0.85, 1.08), flip: c % 2 > 0, bend: 0.3 });
  }
  T.cover([34, 19, 8][lod], [1.5, 2.1, 3.0][lod], FINE, { depth: [0.72, 0.62, 0.5][lod], from: -0.85 });
  T.core([0.48, 0.58, 0.7][lod], [0.7, 0.7, 0.8][lod]);
  return T;
}

/** Spruce / fir: whorls of drooping boughs, longest at the bottom. */
function conifer(lod) {
  const T = new Plant(lod, 53, V(0, 3.4, 0), V(1.9, 4.4, 1.9)), rows = [17, 9, 5][lod], per = [6, 5, 4][lod];
  T.limb(lod === 0 ? [V(0, -0.2, 0), V(0, 0.2, 0), V(0.02, 2.5, 0), V(0, 5.4, 0.02), V(0, 7.7, 0)] : [V(0, -0.2, 0), V(0, 7.4, 0)], lod === 0 ? [0.32, 0.22, 0.16, 0.08, 0.015] : [0.24, 0.02], [8, 4, 3][lod]);
  for (let r = 0; r < rows; r++) {
    const t = r / (rows - 0.6), y = lerp(0.9, 7.2, t), L = lerp(2.35, 0.55, t ** 0.9);
    for (let i = 0; i < per; i++) {
      const a = (i / per) * 2 * PI + r * 1.1 + T.rnd(-0.15, 0.15), len = L * T.rnd(0.88, 1.1), roll = (i % 2 ? 1 : -1) * T.rnd(0.45, 0.95);      // tilted, so the tree is not see-through from the side
      T.card(V(0, y, 0), V(cs(a), lerp(0.05, 0.7, t), sn(a)), V(-sn(a) * roll, 1, cs(a) * roll), len, len * [0.95, 1.2, 1.5][lod], NEEDLE, { bend: 0.3, k: T.rnd(0.85, 1.1), flip: i % 2 > 0 });
    }
  }
  for (const a of [0, PI / 2]) T.card(V(0, 6.1, 0), V(0, 1, 0), V(cs(a), 0, sn(a)), 1.9, 1.3, NEEDLE, { bend: 0 });
  // inner cone
  const S = T.leaf, base = S.pos.length / 3, n = lod ? 5 : 8, [u0, v0, u1, v1] = [0.2, 0.1, 0.3, 0.3];
  for (let k = 0; k <= n; k++) { const a = (k / n) * 2 * PI; T._leafVertex(V(cs(a) * 1.15, 1.0, sn(a) * 1.15), lerp(u0, u1, k / n), v0, 2, 0.5); T._leafVertex(V(0, 6.9, 0), (u0 + u1) / 2, v1, 2, 0.5); }
  for (let k = 0; k < n; k++) { const a = base + k * 2; S.idx.push(a, a + 1, a + 2); }
  return T;
}

/** Coconut palm: slender leaning trunk with leaf scars and a crown of feathered fronds. */
function palm(lod) {
  const H = 7.1, T = new Plant(lod, 29, V(0.95, H - 0.2, 0), V(3.0, 2.4, 3.0)), at = (t) => V(0.95 * t * t, H * t, 0.12 * sn(t * 3));
  const segs = [18, 4, 2][lod], pts = [], rad = [];
  pts.push(V(0, -0.2, 0)); rad.push(0.3);
  for (let i = 0; i <= segs; i++) { const t = i / segs; pts.push(at(t)); rad.push(lerp(0.17, 0.105, t) + 0.09 * Math.exp(-t * 16) + (lod ? 0 : (i % 2) * 0.011)); }
  T.limb(pts, rad, [9, 5, 3][lod], 1.45);
  const top = at(1), n = [24, 13, 8][lod], steps = [7, 3, 2][lod], S = T.leaf, [u0, v0, u1, v1] = FROND;
  for (let f = 0; f < n; f++) {
    // young fronds stand up in the middle, old ones hang below the crown
    const age = (f + 0.5) / n, a = f * GOLD, lift = lerp(1.25, -0.42, age ** 0.85), L = lerp(2.5, 3.5, min(1, age * 1.8)) * T.rnd(0.92, 1.06), droop = lerp(0.55, 1.35, age), w = [0.62, 0.7, 0.85][lod];
    const h = V(cs(a), 0, sn(a)), side = V(-sn(a), 0, cs(a)), base = S.pos.length / 3, k = T.rnd(0.85, 1.12) * lerp(1.08, 0.78, age);
    const p = top.clone(), fold = lod < 2;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, e = lift - droop * t * 1.15, up = V().addScaledVector(h, -sn(e)).add(V(0, cs(e), 0));
      if (i) p.addScaledVector(h, (cs(e) * L) / steps).add(V(0, (sn(e) * L) / steps, 0));
      for (const s of fold ? [-1, 0, 1] : [-1, 1]) {
        const q = p.clone().addScaledVector(side, s * w).addScaledVector(up, abs(s) * -0.2 * w * 1.6);
        T._leafVertex(q, lerp(u0, u1, t), lerp(v0, v1, s * 0.5 + 0.5), 1, k * (s ? 1 : 0.9), 0.9);
      }
      const c = fold ? 3 : 2;
      if (i) for (let j = 0; j + 1 < c; j++) { const v = base + i * c + j; S.idx.push(v - c, v, v - c + 1, v - c + 1, v, v + 1); }
    }
  }
  if (lod === 0) for (let i = 0; i < 7; i++) { const a = i * 0.9, o = top.clone().add(V(cs(a) * 0.2, -0.22 - (i % 2) * 0.13, sn(a) * 0.2)); T.limb([o.clone().add(V(0, 0.12, 0)), o.clone().add(V(0, 0.06, 0)), o, o.clone().add(V(0, -0.1, 0)), o.clone().add(V(0, -0.14, 0))], [0.01, 0.075, 0.1, 0.07, 0.005], 6, 1.1); }
  return T;
}

export function shrubGeometry() {
  const T = new Plant(1, 17, V(0, 0.5, 0), V(0.75, 0.55, 0.75));
  T.cover(13, 0.85, BROAD, { depth: 0.55, from: -0.35 });
  T.core(0.62, 0.6);
  return T.build(true).leaf;
}

/** Model of a species at a level of detail: { wood?, leaf } geometries (wood is separate only close up). */
export const treeModel = (species, lod) => ({ broadleaf, tall, conifer, palm })[species](lod).build(lod > 0);

let _atlas = null;
/** Leaf atlas: colour with coverage in alpha, plus a patch of bark. Decoded without premultiplying, so no dark rims. */
function atlas() {
  if (_atlas) return _atlas;
  const t = _atlas = new THREE.Texture();
  t.colorSpace = THREE.SRGBColorSpace;
  t.flipY = false;                                // done while decoding
  const loader = new THREE.ImageBitmapLoader();
  loader.setOptions({ imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  loader.load('/textures/foliage/foliage.webp', (image) => { t.image = image; t.needsUpdate = true; }, undefined, (e) => console.error('leaf textures failed to load', e));
  return t;
}

/** Leaning, gusts and leaf flutter in the wind at each tree's own place. `base` = the tree's foot and scale. */
function sway(city) {
  const I = attribute('base', 'vec4'), hn = clamp(positionLocal.y.sub(I.y).div(I.w.mul(TREE_H)), 0.0, 1.3);
  const w = windAt(city, I.xz), speed = length(w), lean = clamp(speed.mul(0.05), 0.0, 2.4).mul(I.w), dir = w.div(speed.max(0.5));
  const phase = I.x.mul(0.37).add(I.z.mul(0.23));
  const gust = sin(time.mul(1.7).add(phase)).mul(0.35).add(0.75);
  const leafy = step(0.5, attribute('leaf', 'vec2').y);
  const flutter = sin(time.mul(5.0).add(positionGeometry.x.mul(3.0)).add(positionGeometry.z.mul(2.3)).add(phase)).mul(clamp(speed.mul(0.012), 0.012, 0.4)).mul(leafy);
  const bend = hn.mul(hn).mul(lean).mul(gust).add(flutter.mul(hn));
  return positionLocal.add(vec3(dir.x.mul(bend), bend.mul(bend).mul(-0.12).add(flutter.mul(0.3)), dir.y.mul(bend)));
}

/**
 * Leaves, and in the merged models also bark. The colour comes from the instanced `tint`, or from the
 * instance colour for meshes that do not sway (`still`).
 */
export function foliageMaterial(city, { still = false } = {}) {
  const info = attribute('leaf', 'vec2'), kind = info.y, leafy = step(0.5, kind), at = uv(), tex = texture(atlas(), at);
  const m = new THREE.MeshLambertNodeMaterial({ side: THREE.DoubleSide, alphaTest: 0.5 });
  const tint = still ? vec3(1) : attribute('tint', 'vec3');
  const leaf = tex.rgb.div(vec3(...LEAF_MEAN)).mul(tint);
  const wood = tex.rgb.mul(0.62);
  const colour = mix(wood, leaf, leafy).mul(info.x);
  // smaller mip levels average leaves with gaps; without a boost, distant crowns would dissolve
  const dx = dFdx(at), dy = dFdy(at), level = log2(max(dx.dot(dx), dy.dot(dy)).sqrt().mul(1024.0).max(1.0));
  // a card seen edge-on would show as a hard streak: let it vanish
  const face = dFdx(positionView).cross(dFdy(positionView)).normalize().dot(positionView.normalize()).abs();
  const cut = tex.a.mul(level.min(3.0).mul(0.28).add(1.0)).mul(smoothstep(0.08, 0.3, face));
  const solid = max(step(kind, 0.5), step(1.5, kind));
  m.colorNode = vec4(colour, max(cut, solid));
  m.normalNode = normalViewGeometry;            // both sides of a card are lit as part of the crown
  // sunlight shining through the leaves, strongest when looking towards the Sun
  const look = positionLocal.sub(city.uCam).normalize(), toSun = clamp(look.dot(city.uSunDir), 0.0, 1.0);
  const thin = clamp(normalLocal.dot(city.uSunDir).negate().mul(0.6).add(0.4), 0.0, 1.0);
  const glow = toSun.pow(4.0).mul(0.75).add(0.1).mul(thin).mul(city.uDay).toVarying();
  m.emissiveNode = leaf.mul(still ? instanceColor : vec3(1)).mul(info.x).mul(vec3(1.0, 1.05, 0.45)).mul(glow).mul(leafy);
  if (!still) m.positionNode = sway(city);
  return m;
}

/** Bark with its relief, for the trees next to the viewer. */
export function barkMaterial(city) {
  const bark = pbr('bark_brown_02'), m = new THREE.MeshLambertNodeMaterial();
  m.colorNode = texture(bark.map, uv()).rgb.mul(0.62).mul(attribute('leaf', 'vec2').x);
  m.normalMap = bark.normalMap;
  m.normalScale = new THREE.Vector2(1.6, 1.6);
  m.positionNode = sway(city);
  return m;
}
