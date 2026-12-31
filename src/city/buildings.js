// Every building footprint from OpenStreetMap as real geometry: walls in one of several facade styles
// (one merged mesh per style), an optional shop storey, a parapet with real thickness and a roof surfaced
// with scanned materials, plus domes and pitched roofs.
// Each building keeps its vertex ranges so it can be picked, recoloured, resized, damaged,
// flood-stained or demolished individually.
//
// The facade is laid out per wall in whole window bays and storeys (LAYOUT) and drawn by the shader:
// a street storey with plinth and doors, the regular middle storeys, a lighter top storey and a plain
// frieze above it. lib/interior.js puts a room behind every pane. facades.js reads the same layout to hang
// real frames, ledges, balconies and AC units on it near the camera.
//
// Fields added for other modules: b.kind ('shed'|'house'|'apartment'|'commercial'|'tower'|'civic'),
// b.style (index into STYLES), b.roof ('flat'|'dome'|'pitched'), b.roofY (walkable roof level),
// b.vBase (height of the first upper floor line), b.rows (whole storeys above it), b.parapet (metres, 0 = none),
// b.walls [{ ax, az, tx, tz, nx, nz, len, bays, bw, bal, blank }], setStain(b, metres).
// Events: 'damage', 'collapse', 'repair', 'height', 'power', 'paint'.
import * as THREE from 'three/webgpu';
import {
  texture, uv, attribute, vec2, vec3, float, mix, floor, fract, hash, step, smoothstep, positionLocal, normalLocal, normalView, positionViewDirection,
  dot, pow, abs, max, min, sin, normalize, normalMap, fwidth,
} from 'three/tsl';
import earcut from 'earcut';
import { pbr, smoothNoise } from './lib/textures.js';
import { weatherDim, wuvLocal } from './lib/surface.js';
import { interior, HOME, OFFICE, STORE } from './lib/interior.js';

export const FLOOR_H = 3.1;   // storey height
export const SHOP_H = 3.5;    // ground-floor shop storey
const BAY = 3.3;              // one window bay (stretched a little so that every wall holds whole bays)
export const PARAPET = 0.9;
const PARAPET_T = 0.24;       // its thickness
const EAVES = 0.35;           // overhang of pitched roofs
const CELL = 50;              // spatial index cell size (m)

function rnd(x, z, k = 0) {
  const s = Math.sin(x * 12.9898 + z * 78.233 + k * 37.719) * 43758.5453;
  return s - Math.floor(s);
}

// name, wall scan, metres per repeat of the scan, gain that brings the scan to about white, streaks of dirt 0..1
const STYLES = [
  { name: 'plaster apartment', scan: 'painted_plaster_wall', tile: 2.6, gain: [2.3, 2.45, 2.5], grime: 0.2 },
  { name: 'brick apartment', scan: 'brick_wall_001', tile: 2.2, gain: [3.4, 3.4, 3.4], grime: 0.15 },
  { name: 'commercial block', scan: 'concrete_tile_facade', tile: 3.2, gain: [19, 18.5, 15.5], grime: 0.12 },
  { name: 'glass tower', scan: 'brushed_concrete', tile: 3.0, gain: [2.4, 2.4, 2.4], grime: 0.03 },
  { name: 'old low-rise', scan: 'damaged_plaster', tile: 3.4, gain: [2.6, 3.0, 3.6], grime: 0.45 },
  { name: 'tin shed', scan: 'corrugated_iron_02', tile: 2.0, gain: [7.6, 7.6, 8.4], grime: 0.35 },
];
const SHOP = STYLES.length;          // index of the shop-storey mesh
const SHOP_STYLE = { scan: 'grey_plaster_02', tile: 2.6, gain: [3.1, 3.7, 5.2], grime: 0.2 };

/**
 * The window opening inside one bay, per style: x0..x1 as a share of the bay width, sill and head in metres above
 * the floor, set = how deep the pane sits in the wall. ribbon = one band of glass along the whole wall.
 */
export const LAYOUT = [
  { x0: 0.24, x1: 0.76, sill: 0.95, head: 2.35, set: 0.16 },
  { x0: 0.27, x1: 0.73, sill: 0.85, head: 2.45, set: 0.2 },
  { x0: 0, x1: 1, sill: 0.95, head: 2.55, set: 0.24, ribbon: true },
  { x0: 0, x1: 1, sill: 0.62, head: 3.02, set: 0.05, ribbon: true, curtain: true },
  { x0: 0.31, x1: 0.69, sill: 0.9, head: 2.25, set: 0.2 },
  { x0: 0.34, x1: 0.66, sill: 1.15, head: 1.95, set: 0.08, sparse: 0.5 },
  { x0: 0.05, x1: 0.95, sill: 0.1, head: 2.65, set: 0.3 },
];
/** Openings that lead out to a balcony / to the street. */
export const BALCONY_DOOR = { x0: 0.2, x1: 0.8, sill: 0.1, head: 2.4 };
export const STREET_DOOR = { x0: 0.31, x1: 0.69, sill: 0, head: 2.3 };

/** Does this bay of a wall open onto a balcony? (the shader decides the same way) */
export const hasBalcony = (wall, bay, row) => wall.bal > 0 && bay % 2 === 0 && row + wall.bal >= 2;
/** Is this bay a street door? */
export const hasDoor = (b, bay, row) => !b.hasShop && b.onGround && row === 0 && bay % 4 === 1;

// wall paint by region: realistic, slightly dusty tones
const PALETTE_SA = [0xe9e4d8, 0xf1e6c8, 0xe8d6a8, 0xe7c9c0, 0xcfe0d0, 0xd9d9d6, 0xc9d6e2, 0xf0efe9, 0xd8c7ae, 0xbfc5c9];
const PALETTE_ANY = [0xe6e2da, 0xd9d4c8, 0xcfc9bd, 0xe9e6e0, 0xc8c2b6, 0xbdb7ad, 0xd6cfc2, 0xb9b3aa];
const BRICK = [0xfff4ee, 0xf4e2d8, 0xffeade, 0xe6d2c8];      // the brick scan already carries the red
const OFFICE_WALL = [0xd9dadb, 0xc9ccd0, 0xe4e1da, 0xb9bdc2, 0xd6cfc4];
const SHOP_TINTS = [0xd9d6cf, 0x8fb0d6, 0xd6b25a, 0x9fc79a, 0xd98f84, 0xc9c9c9, 0x7fa3a8, 0xe0d2b0];
// Roofs come from a fixed set of real coverings. The satellite photo only votes for the closest one, so a blue tin
// roof stays blue without a single photo pixel ending up on the building.
const linear = (list) => list.map((c) => new THREE.Color(c));
const ROOF_FLAT = linear([0xcfccc4, 0xb5b1a8, 0x9c9992, 0xbf9a86, 0x93a596, 0xe2e0da]);
const ROOF_TIN = linear([0xa9b0b4, 0x8a979f, 0x5f83a6, 0xa4573f, 0x6f8a72, 0xb9a58c]);
const ROOF_TILE = linear([0xffffff, 0xe0d0c8, 0xc9b8ae, 0xffe6d2]);
/** The covering closest to a colour; `shy` holds coloured ones back unless the photo is clearly that colour. */
function closest(list, c, r, shy = 0) {
  let best = list[0], bd = Infinity;
  const k = 0.45 / Math.max(0.05, (c.r + c.g + c.b) / 3);
  for (const q of list) {
    const m = 0.45 / ((q.r + q.g + q.b) / 3);
    const d = Math.hypot(c.r * k - q.r * m, c.g * k - q.g * m, c.b * k - q.b * m) * 1.6 + Math.abs((c.r + c.g + c.b - q.r - q.g - q.b) / 3) + rnd(q.r, r, 5) * 0.12 + shy * (Math.max(q.r, q.g, q.b) - Math.min(q.r, q.g, q.b));
    if (d < bd) { bd = d; best = q; }
  }
  return best;
}

/** Ring moved sideways by d metres along the outward side given by `sign` (mitred corners, limited at sharp ones). */
function offsetRing(rg, sign, d) {
  const m = rg.length / 2, out = new Array(rg.length);
  const nrm = (i, j) => { const dx = rg[j * 2] - rg[i * 2], dz = rg[j * 2 + 1] - rg[i * 2 + 1], l = Math.hypot(dx, dz) || 1; return [(-dz / l) * sign, (dx / l) * sign]; };
  for (let i = 0; i < m; i++) {
    const a = nrm((i + m - 1) % m, i), b = nrm(i, (i + 1) % m), k = d / Math.max(0.35, 1 + a[0] * b[0] + a[1] * b[1]);
    out[i * 2] = rg[i * 2] + (a[0] + b[0]) * k; out[i * 2 + 1] = rg[i * 2 + 1] + (a[1] + b[1]) * k;
  }
  return out;
}

export class Buildings {
  constructor(city, raw) {
    this.city = city;
    this.list = [];
    this.grid = new Map();
    this.maxTop = 0;
    this.dirty = new Map();
    const tier = city.app.quality.tier;
    const half = city.half;
    const southAsia = city.lat > 5 && city.lat < 37 && city.lon > 60 && city.lon < 98;
    const palette = (southAsia ? PALETTE_SA : PALETTE_ANY).map((c) => new THREE.Color(c));

    // neighbourhood density (buildings per 80 m cell) steers the height estimate
    const dens = new Map();
    for (const s of raw) { const k = Math.floor(s.cx / 80) * 4096 + Math.floor(s.cz / 80); dens.set(k, (dens.get(k) || 0) + 1); }
    // points of interest by 40 m cell, to recognise shops / civic buildings cheaply
    const poiGrid = new Map();
    for (const p of city.osm.pois) { const k = Math.floor(p.x / 40) * 4096 + Math.floor(p.z / 40); (poiGrid.get(k) || poiGrid.set(k, []).get(k)).push(p); }
    const poisNear = (x, z, r) => {
      const out = [];
      for (let gx = Math.floor((x - r) / 40); gx <= Math.floor((x + r) / 40); gx++) for (let gz = Math.floor((z - r) / 40); gz <= Math.floor((z + r) / 40); gz++) {
        for (const p of poiGrid.get(gx * 4096 + gz) || []) if (Math.hypot(p.x - x, p.z - z) <= r) out.push(p);
      }
      return out;
    };
    const CIVIC = new Set(['school', 'college', 'university', 'hospital', 'place_of_worship', 'town_hall', 'police', 'fire_station', 'library']);

    // geometry buckets: one per facade style, plus the shop storey; parapets, roof caps, and flat roofs.
    // rh = height of a vertex above the roof level, jr = its share of the jagged edge a damaged building gets
    const mk = () => ({ p: [], n: [], uv: [], c: [], seed: [], fx: [], bld: [], i: [] });
    const W = [...STYLES.map(mk), mk()];
    const par = { p: [], n: [], c: [], i: [], rh: [], jr: [] };
    const cap = { p: [], n: [], c: [], i: [], uv: [], kind: [], rh: [], jr: [] };
    const rp = [], ruv = [], rc = [], rm = [], rtone = [], rdm = [], ri = [];
    const col = [0, 0, 0], tmpC = new THREE.Color();
    const jag = (x, z) => rnd(x, z, 7) - 0.5;

    for (const src of raw) {
      const ring = src.ring;
      const n = ring.length / 2;
      if (n < 3) continue;
      const r1 = rnd(src.cx, src.cz, 1), r2 = rnd(src.cx, src.cz, 2), r3 = rnd(src.cx, src.cz, 3);
      const a = src.area;
      const pois = poisNear(src.cx, src.cz, Math.max(10, Math.sqrt(a) * 0.7));
      const civic = pois.find((p) => CIVIC.has(p.cls));
      const shops = pois.filter((p) => !CIVIC.has(p.cls) && p.cls !== 'bus').length;

      // ---- height: real when mapped, otherwise estimated from footprint, use and density -----
      let h = src.height, estimated = false;
      const d = dens.get(Math.floor(src.cx / 80) * 4096 + Math.floor(src.cz / 80)) || 1;
      const dense = Math.min(1, d / 22);
      if (!(h > 5.5)) {
        estimated = true;
        let fl;
        if (a < 32) fl = 1;
        else if (a < 60) fl = 1 + Math.round(r1 * (1 + dense * 2));
        else if (a < 450) fl = 2 + Math.round(Math.pow(r1, 1.3) * (2 + dense * 5));
        else fl = 3 + Math.round(Math.pow(r1, 1.5) * (4 + dense * 8));
        if (civic) fl = Math.min(fl, 5);
        h = fl * FLOOR_H + 0.6;
      }
      const floors = Math.max(1, Math.round(h / FLOOR_H));

      // ---- kind and facade style ---------------------------------------------------------------
      let kind, style;
      if (civic) { kind = 'civic'; style = 2; }
      else if (a < 45 && floors <= 1) { kind = 'shed'; style = r2 < 0.75 ? 5 : 4; }
      else if (h > 42) { kind = 'tower'; style = r2 < 0.6 ? 3 : 2; }
      else if (a > 500 && shops > 1) { kind = 'commercial'; style = r2 < 0.3 ? 3 : 2; }
      else if (floors <= 2) { kind = 'house'; style = r2 < 0.5 ? 4 : 0; }
      else { kind = 'apartment'; style = r2 < 0.16 ? 1 : r2 < 0.3 ? 4 : 0; }
      const minH = src.minHeight > 0 && src.minHeight < h - 1 ? src.minHeight : 0;
      const hasShop = minH === 0 && kind !== 'shed' && kind !== 'civic' && floors >= 2 && (shops > 0 || (kind === 'commercial') || r3 < 0.18);

      let base = Infinity;
      for (let i = 0; i < n; i++) base = Math.min(base, city.heightAt(ring[i * 2], ring[i * 2 + 1]));
      base -= 0.4;
      const partBase = minH > 0 ? base + 0.4 + minH : base;
      const top = base + 0.4 + h;

      // ---- colours: a mapped colour wins, otherwise paint from the regional palette ----
      const samples = [];
      for (let k = 0; k < 5; k++) {
        const i = (k * Math.max(1, Math.floor(n / 4))) % n;
        const t = k === 0 ? 1 : 0.45;
        city.photoColor(src.cx + (ring[i * 2] - src.cx) * (1 - t) * 0.8, src.cz + (ring[i * 2 + 1] - src.cz) * (1 - t) * 0.8, col);
        samples.push([col[0], col[1], col[2], col[0] + col[1] + col[2]]);
      }
      samples.sort((p, q) => q[3] - p[3]);
      const avg = new THREE.Color().setRGB((samples[0][0] + samples[1][0] + samples[2][0]) / 3, (samples[0][1] + samples[1][1] + samples[2][1]) / 3, (samples[0][2] + samples[1][2] + samples[2][2]) / 3, THREE.SRGBColorSpace);
      let wall = null;
      if (src.colour) { try { wall = new THREE.Color(src.colour); } catch { wall = null; } }
      if (!wall) {
        const from = style === 1 ? BRICK : style === 2 || style === 3 ? OFFICE_WALL : null;
        wall = style === 5 ? closest(ROOF_TIN, avg, r3).clone() : from ? new THREE.Color(from[(r3 * from.length) | 0]) : palette[(r3 * palette.length) | 0].clone();
        wall.offsetHSL(0, 0, (r1 - 0.5) * 0.05);
      }

      // ---- roof type ----
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (let i = 0; i < n; i++) { const x = ring[i * 2], z = ring[i * 2 + 1]; if (x < minX) minX = x; if (x > maxX) maxX = x; if (z < minZ) minZ = z; if (z > maxZ) maxZ = z; }
      const bw = maxX - minX, bd = maxZ - minZ;
      let roof = 'flat';
      if (!src.holes.length && minH === 0) {
        if (civic?.cls === 'place_of_worship' && bw > 6 && bd > 6) roof = 'dome';
        else if ((kind === 'shed' || (kind === 'house' && !southAsia && r2 < 0.65)) && n <= 8 && bw < 22 && bd < 22) roof = 'pitched';
      }
      const parapet = roof === 'pitched' || kind === 'shed' ? 0 : PARAPET;
      const low = hasShop ? base + 0.4 + SHOP_H : partBase;       // where the upper facade starts
      const vBase = hasShop ? low : partBase + 0.4;               // its first floor line

      const b = {
        id: this.list.length, ring, holes: src.holes, cx: src.cx, cz: src.cz, area: a,
        h, h0: h, base, top, roofY: top, roof, estimated, floors, kind, style, hasShop, onGround: minH === 0,
        low, vBase, rows: rowsOf(top, vBase), parapet, walls: [],
        wall, wall0: wall.clone(), roofTint: new THREE.Color(1, 1, 1), custom: false,
        wStart: W[style].p.length / 3, wCount: 0, sStart: W[SHOP].p.length / 3, sCount: 0,
        pStart: par.p.length / 3, pCount: 0, rStart: rp.length / 3, rCount: 0, cStart: cap.p.length / 3, cCount: 0,
        strength: kind === 'shed' ? 28 + r2 * 12 : kind === 'house' ? 40 + r2 * 15 : kind === 'tower' || kind === 'civic' ? 75 + r2 * 25 : 60 + r2 * 25,
        damage: 0, state: 'intact', flood: 0, stain: 0, seed: r1, poi: null, power: true,
        minX, maxX, minZ, maxZ,
      };

      // ---- walls ---------------------------------------------------------------------------------
      // Walls always run left to right as seen from outside, so the shader knows which way "right" is.
      const shopTint = tmpC.set(SHOP_TINTS[(r2 * SHOP_TINTS.length) | 0]).clone();
      const balconies = style === 0 && kind !== 'house' && r2 < 0.88 ? (hasShop ? 2 : 1) : style === 1 ? (hasShop ? 2 : 1) : 0;   // 1 = from the second storey up, 2 = all
      const quad = (B, w, y0, y1, c, rows, ground) => {
        const s = B.p.length / 3, u0 = w.u / 2, u1 = (w.u + w.bays) / 2, bx = w.ax + w.tx * w.len, bz = w.az + w.tz * w.len;
        B.p.push(w.ax, y0, w.az, bx, y0, bz, bx, y1, bz, w.ax, y1, w.az);
        B.uv.push(u0, 0, u1, 0, u1, 0, u0, 0);
        const v0 = (y0 - (ground === 2 ? base + 0.4 : vBase)) / (FLOOR_H * 2), v1 = (y1 - (ground === 2 ? base + 0.4 : vBase)) / (FLOOR_H * 2), q = B.uv.length;
        B.uv[q - 7] = B.uv[q - 5] = v0; B.uv[q - 3] = B.uv[q - 1] = v1;
        for (let k = 0; k < 4; k++) { B.n.push(w.nx, 0, w.nz); B.c.push(c.r, c.g, c.b); B.seed.push(r1 + 1e-4); B.fx.push(0, -1e4); B.bld.push(rows, w.bal, w.blank ? -w.bw : w.bw, ground); }
        B.i.push(s, s + 1, s + 2, s, s + 2, s + 3);
      };
      const parC = wall.clone().multiplyScalar(0.9);
      const addWalls = (rg, isHole) => {
        const m = rg.length / 2;
        let a2 = 0;
        for (let i = 0, j = m - 1; i < m; j = i++) a2 += rg[j * 2] * rg[i * 2 + 1] - rg[i * 2] * rg[j * 2 + 1];
        const leftIsSolid = (a2 < 0) !== isHole;      // solid on the left of travel => outward is to the right
        const inner = parapet ? offsetRing(rg, leftIsSolid ? -1 : 1, PARAPET_T) : null;
        let u = 0;
        for (let i = 0; i < m; i++) {
          let p = i, q = (i + 1) % m;
          if (!leftIsSolid) [p, q] = [q, p];
          const ax = rg[p * 2], az = rg[p * 2 + 1], bx = rg[q * 2], bz = rg[q * 2 + 1];
          const len = Math.hypot(bx - ax, bz - az);
          if (len < 0.05) continue;
          const tx = (bx - ax) / len, tz = (bz - az) / len, bays = Math.max(1, Math.round(len / BAY));
          const w = { ax, az, tx, tz, nx: -tz, nz: tx, len, bays, bw: len / bays, bal: isHole || len < 5.5 ? 0 : balconies, blank: len < 1.9, u, v: W[style].p.length / 3, s: -1 };
          quad(W[style], w, low, top + parapet, wall, b.rows, b.onGround && !hasShop ? 1 : 0);
          if (hasShop && !isHole) { w.s = W[SHOP].p.length / 3; quad(W[SHOP], w, base, low, shopTint, 1, 2); }
          b.walls.push(w);
          if (parapet) {
            const px = inner[p * 2], pz = inner[p * 2 + 1], qx = inner[q * 2], qz = inner[q * 2 + 1], y = top + PARAPET, s = par.p.length / 3, ja = jag(ax, az), jb = jag(bx, bz);
            par.p.push(ax, y, az, bx, y, bz, qx, y, qz, px, y, pz, px, top, pz, qx, top, qz, qx, y, qz, px, y, pz);
            par.n.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, tz, 0, -tx, tz, 0, -tx, tz, 0, -tx, tz, 0, -tx);
            for (let k = 0; k < 8; k++) par.c.push(parC.r, parC.g, parC.b);
            par.rh.push(1, 1, 1, 1, 0, 0, 1, 1); par.jr.push(ja, jb, jb, ja, ja, jb, jb, ja);
            par.i.push(s, s + 1, s + 2, s, s + 2, s + 3, s + 5, s + 4, s + 7, s + 5, s + 7, s + 6);
          }
          u = (u + bays + 4) & ~3;                    // the next wall starts on a multiple of four bays (doors, balconies) and gets rooms of its own
        }
        return leftIsSolid;
      };
      const leftIsSolid = addWalls(ring, false);
      for (const hole of src.holes) addWalls(hole, true);
      b.wCount = W[style].p.length / 3 - b.wStart;
      b.sCount = W[SHOP].p.length / 3 - b.sStart;
      b.pCount = par.p.length / 3 - b.pStart;

      // ---- roof -----------------------------------------------------------------------------------
      const flat = [...ring];
      const holeIdx = [];
      for (const hole of src.holes) { holeIdx.push(flat.length / 2); flat.push(...hole); }
      const tris = earcut(flat, holeIdx.length ? holeIdx : undefined, 2);
      const r0 = rp.length / 3;
      const main = b.walls.reduce((p, q) => (q.len > p.len ? q : p), b.walls[0] ?? { tx: 1, tz: 0 });     // slabs line up with the longest wall
      const tone = closest(ROOF_FLAT, avg, r3, 1.6);
      for (let i = 0; i < flat.length; i += 2) {
        const x = flat[i], z = flat[i + 1];
        rp.push(x, top, z);
        ruv.push((x - src.cx) * main.tx + (z - src.cz) * main.tz + r1 * 50, (z - src.cz) * main.tx - (x - src.cx) * main.tz + r2 * 50);
        rc.push(1, 1, 1); rm.push(0); rdm.push(0); rtone.push(tone.r, tone.g, tone.b);
      }
      for (let t = 0; t < tris.length; t += 3) {
        const p = tris[t], q = tris[t + 1], r = tris[t + 2];
        const cross = (flat[q * 2] - flat[p * 2]) * (flat[r * 2 + 1] - flat[p * 2 + 1]) - (flat[q * 2 + 1] - flat[p * 2 + 1]) * (flat[r * 2] - flat[p * 2]);
        if (cross < 0) ri.push(r0 + p, r0 + q, r0 + r); else ri.push(r0 + p, r0 + r, r0 + q);
      }
      b.rCount = rp.length / 3 - b.rStart;

      // ---- domes on places of worship, pitched roofs on sheds and houses ---------------------------
      const capV = (x, h, z, nx, ny, nz, u, v, jr, c, k) => { cap.p.push(x, top + h, z); cap.n.push(nx, ny, nz); cap.uv.push(u, v); cap.rh.push(h); cap.jr.push(jr); cap.c.push(c.r, c.g, c.b); cap.kind.push(k); };
      if (roof === 'dome') {
        // a drum, the shell above it and a finial, turned from one outline
        const rad = Math.min(bw, bd) * 0.32, segs = 24, drum = rad * 0.28, dc = tmpC.setHex([0xe9ebe6, 0x9fc0b0, 0xd9c48c, 0xb7cbd6][(r3 * 4) | 0]).clone();
        const line = [[1.04, 0], [1.04, drum * 0.9], [1.1, drum * 0.9], [1.1, drum], [1, drum]];
        for (let j = 1; j <= 9; j++) { const phi = (j / 9) * Math.PI * 0.5; line.push([Math.max(Math.cos(phi), 0.03), drum + Math.sin(phi) * rad * 1.02]); }
        line.push([0.03, drum + rad * 1.2], [0.075, drum + rad * 1.24], [0.075, drum + rad * 1.28], [0, drum + rad * 1.46]);
        for (let j = 0; j + 1 < line.length; j++) {
          const [ra, ya] = line[j], [rb, yb] = line[j + 1], shell = j >= 4 && j < 13, s0 = cap.p.length / 3;
          for (const [r, y] of [[ra, ya], [rb, yb]]) for (let i = 0; i <= segs; i++) {
            const th = (i / segs) * Math.PI * 2, c = Math.cos(th), s = Math.sin(th);
            // smooth on the shell, square on the mouldings
            let nr = (yb - ya), ny = (ra - rb) * rad;
            if (shell) { nr = r; ny = (y - drum) / rad; }
            const l = Math.hypot(nr, ny) || 1;
            capV(src.cx + c * r * rad, y, src.cz + s * r * rad, (c * nr) / l, ny / l, (s * nr) / l, th * rad, y, -0.3, dc, 2);
          }
          for (let i = 0; i < segs; i++) { const a0 = s0 + i, b0 = a0 + segs + 1; cap.i.push(a0, b0, a0 + 1, a0 + 1, b0, b0 + 1); }
        }
      } else if (roof === 'pitched') {
        const rise = Math.min(3.2, Math.min(bw, bd) * 0.24), tin = kind === 'shed', c = tin ? closest(ROOF_TIN, avg, r2) : closest(ROOF_TILE, avg, r2);
        const edge = offsetRing(ring, leftIsSolid ? 1 : -1, EAVES), drop = (rise * EAVES) / (Math.min(bw, bd) * 0.5);
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          let ax = edge[i * 2], az = edge[i * 2 + 1], bx = edge[j * 2], bz = edge[j * 2 + 1], ja = jag(ring[i * 2], ring[i * 2 + 1]), jb = jag(ring[j * 2], ring[j * 2 + 1]);
          if ((bx - ax) * (src.cz - az) - (bz - az) * (src.cx - ax) > 0) { [ax, az, ja, bx, bz, jb] = [bx, bz, jb, ax, az, ja]; }     // same winding for every slope
          const len = Math.hypot(bx - ax, bz - az) || 1, ex = (bx - ax) / len, ez = (bz - az) / len;
          const along = (src.cx - ax) * ex + (src.cz - az) * ez, run = Math.abs((src.cx - ax) * ez - (src.cz - az) * ex) || 0.1, slope = Math.hypot(run, rise + drop);
          let nx = ez, nz = -ex;                                                    // horizontal direction down the slope
          if ((src.cx - ax) * nx + (src.cz - az) * nz > 0) { nx = -nx; nz = -nz; }
          const ny = run / slope, nh = (rise + drop) / slope, s0 = cap.p.length / 3;
          capV(ax, -drop, az, nx * nh, ny, nz * nh, 0, 0, ja, c, tin ? 1 : 0);
          capV(bx, -drop, bz, nx * nh, ny, nz * nh, len, 0, jb, c, tin ? 1 : 0);
          capV(src.cx, rise, src.cz, nx * nh, ny, nz * nh, along, slope, 0, c, tin ? 1 : 0);
          cap.i.push(s0, s0 + 1, s0 + 2);
        }
      }
      b.cCount = cap.p.length / 3 - b.cStart;

      if (top > this.maxTop) this.maxTop = top;
      this.list.push(b);
      for (let gx = Math.floor(b.minX / CELL); gx <= Math.floor(b.maxX / CELL); gx++) for (let gz = Math.floor(b.minZ / CELL); gz <= Math.floor(b.maxZ / CELL); gz++) {
        const key = gx * 4096 + gz;
        let cell = this.grid.get(key);
        if (!cell) this.grid.set(key, cell = []);
        cell.push(b);
      }
    }

    // attach the nearest named point of interest to buildings (hospital, school, shop …)
    for (const p of city.osm.pois) {
      const b = this.at(p.x, p.z);
      if (b && (!b.poi || (p.name && !b.poi.name))) b.poi = p;
    }
    // a wall that touches the neighbour is a party wall: no windows, no balconies
    for (const b of this.list) for (const w of b.walls) {
      const mx = w.ax + w.tx * w.len * 0.5, mz = w.az + w.tz * w.len * 0.5, hit = (d) => { const o = this.at(mx + w.nx * d, mz + w.nz * d); return o && o !== b; };
      if (!w.blank && hit(0.35)) w.blank = true;
      if (w.bal && (w.blank || hit(0.9) || hit(1.7))) w.bal = 0;
      for (const [B, v] of [[W[b.style], w.v], [W[SHOP], w.s]]) if (v >= 0) for (let k = v; k < v + 4; k++) { B.bld[k * 4 + 1] = w.bal; if (w.blank) B.bld[k * 4 + 2] = -w.bw; }
    }

    // ---- GPU objects ---------------------------------------------------------------------------
    const depthOnly = new THREE.MeshBasicNodeMaterial({ colorWrite: false, fog: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 2 });
    this.wallMeshes = W.map((B, k) => {
      if (!B.p.length) return null;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(B.p, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(B.n, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(B.uv, 2));        // x = bays / 2, y = metres above the floor line / two storeys
      geo.setAttribute('color', new THREE.Float32BufferAttribute(B.c, 3));
      geo.setAttribute('seed', new THREE.Float32BufferAttribute(B.seed, 1));
      geo.setAttribute('fx', new THREE.Float32BufferAttribute(B.fx, 2));        // x = damage 0..1, y = flood-stain line (local y)
      geo.setAttribute('bld', new THREE.Float32BufferAttribute(B.bld, 4));      // storeys, balconies 0/1/2, bay width (negative = no windows), 1 = stands on the street, 2 = shop
      geo.setIndex(B.i);
      const mesh = new THREE.Mesh(geo, this._wallMaterial(k, tier));
      mesh.castShadow = k !== SHOP;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      // depth first: a street view stacks many walls behind each other, and only the front one is worth shading
      const depth = new THREE.Mesh(geo, depthOnly);
      depth.renderOrder = -10;
      depth.frustumCulled = false;
      mesh.add(depth);                          // child of the wall, so it is hidden along with it
      city.group.add(mesh);
      return mesh;
    });
    const extra = (B, material) => {
      if (!B.p.length) return null;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(B.p, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(B.n, 3));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(B.c, 3));
      if (B.uv) { geo.setAttribute('uv', new THREE.Float32BufferAttribute(B.uv, 2)); geo.setAttribute('kind', new THREE.Float32BufferAttribute(B.kind, 1)); }
      geo.setIndex(B.i);
      const mesh = new THREE.Mesh(geo, material());
      mesh.userData = { rh: Float32Array.from(B.rh), jr: Float32Array.from(B.jr) };
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      city.group.add(mesh);
      return mesh;
    };
    this.parapets = extra(par, () => this._parapetMaterial());
    this.roofCaps = extra(cap, () => this._capMaterial(tier));

    const rg = new THREE.BufferGeometry();
    rg.setAttribute('position', new THREE.Float32BufferAttribute(rp, 3));
    rg.setAttribute('uv', new THREE.Float32BufferAttribute(ruv, 2));            // metres, turned with the building
    rg.setAttribute('color', new THREE.Float32BufferAttribute(rc, 3));
    rg.setAttribute('mixv', new THREE.Float32BufferAttribute(rm, 1));
    rg.setAttribute('tone', new THREE.Float32BufferAttribute(rtone, 3));
    rg.setAttribute('rdmg', new THREE.Float32BufferAttribute(rdm, 1));
    rg.setIndex(ri);
    const nrm = new Float32Array(rp.length);
    for (let i = 1; i < nrm.length; i += 3) nrm[i] = 1;
    rg.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    this.roofs = new THREE.Mesh(rg, this._roofMaterial(tier));
    this.roofs.castShadow = true;
    this.roofs.receiveShadow = true;
    this.roofs.frustumCulled = false;
    city.group.add(this.roofs);


    this.walls = this.wallMeshes.find(Boolean);       // (kept for older callers)
    this.stats = { total: this.list.length, damaged: 0, destroyed: 0, flooded: 0 };
  }

  // ---- materials --------------------------------------------------------------------

  _wallMaterial(k, tier) {
    const city = this.city, shop = k === SHOP, st = shop ? SHOP_STYLE : STYLES[k], L = LAYOUT[k], low = tier === 'low', big = tier === 'high' || tier === 'ultra';
    const tint = attribute('color', 'vec3'), fx = attribute('fx', 'vec2'), seed = attribute('seed', 'float'), bld = attribute('bld', 'vec4');
    const dmg = fx.x, rows = bld.x, BW = abs(bld.z), hasWin = step(0.0, bld.z);

    // ---- where on the facade: bay and storey, metres inside the cell, size of a pixel ----
    const U = uv().x.mul(2.0), vm = uv().y.mul(FLOOR_H * 2), bay = floor(U.add(1e-4)), x = U.sub(bay).mul(BW);
    const row = shop ? float(0) : max(floor(vm.div(FLOOR_H).add(1e-4)), 0.0), y = vm.sub(row.mul(FLOOR_H));
    const wx = max(fwidth(U).mul(BW), 1e-3), wy = max(fwidth(vm), 1e-3);
    // box-filtered pulses: crisp up close, and far away they settle on their average instead of shimmering
    const farX = smoothstep(0.35, 0.9, wx.div(BW)), farY = smoothstep(0.35, 0.9, wy.div(FLOOR_H));
    const px = (v, a, b) => mix(min(v.add(wx.mul(0.5)), b).sub(max(v.sub(wx.mul(0.5)), a)).div(wx).clamp(0.0, 1.0), float(b).sub(a).div(BW), farX);
    const py = (v, a, b) => mix(min(v.add(wy.mul(0.5)), b).sub(max(v.sub(wy.mul(0.5)), a)).div(wy).clamp(0.0, 1.0), float(b).sub(a).div(FLOOR_H), farY);
    const dist = positionLocal.sub(city.uCam).length();
    const near = low ? float(0) : smoothstep(big ? 55.0 : 32.0, big ? 130.0 : 80.0, dist).oneMinus();

    // ---- storeys: street, middle, top, and the frieze above the last whole one ----
    const inRows = step(row.add(0.5), rows).mul(step(-0.001, vm)), topRow = shop ? float(0) : step(abs(row.sub(rows.sub(1.0))), 0.5).mul(step(1.5, rows));
    const street = shop ? float(1) : step(row, 0.5).mul(step(0.5, bld.w));
    const key = bay.add(row.mul(211.0)).add(floor(abs(seed).mul(9973.0)).mul(613.0));       // every room of the city has its own number

    // ---- the opening of this bay ----
    const even = step(abs(fract(bay.mul(0.5))), 0.25);
    const bal = L.ribbon || shop || k > 1 ? float(0) : even.mul(step(0.5, bld.y)).mul(step(1.5, row.add(bld.y)));
    const door = shop || L.curtain ? float(0) : street.mul(step(abs(fract(bay.mul(0.25)).sub(0.25)), 0.1));
    const pick = (f) => mix(mix(float(L[f]), float(BALCONY_DOOR[f]), bal), float(STREET_DOOR[f]), door);
    const x0 = pick('x0').mul(BW), x1 = pick('x1').mul(BW), sill = pick('sill'), head = pick('head');
    const exists = inRows.mul(hasWin).mul(L.sparse ? max(step(hash(key.add(77.0)), L.sparse), door) : 1.0);
    const open = (L.ribbon ? mix(float(1), px(x, x0, x1), door) : px(x, x0, x1)).mul(py(y, sill, head)).mul(exists);

    // ---- the pane sits back in the wall: follow the view ray on to its plane, the rest shows the reveal ----
    const N = normalLocal, T = vec3(N.z, 0, N.x.negate()), view = normalize(positionLocal.sub(city.uCam));
    const dir = vec3(dot(view, T), view.y, max(dot(view, N).negate(), 0.04));
    const shift = dir.xy.div(dir.z).mul(L.set).clamp(-1.2, 1.2).mul(near);
    const gx0 = x.add(shift.x), gx = L.ribbon ? mix(fract(gx0.div(BW)).mul(BW), gx0, door) : gx0, gy = y.add(shift.y);
    const F = L.curtain ? 0.035 : 0.055, mid = x0.add(x1).mul(0.5);
    const inside = (L.ribbon ? mix(float(1), px(gx, x0, x1), door) : px(gx, x0, x1)).mul(py(gy, sill, head));
    let pane = px(gx, x0.add(F), x1.sub(F)).mul(py(gy, sill.add(F), head.sub(F)));
    if (!L.curtain && !shop) pane = pane.mul(px(gx, mid.sub(0.025), mid.add(0.025)).oneMinus()).mul(py(gy, head.sub(0.47), head.sub(0.43)).oneMinus());
    if (shop) pane = pane.mul(py(gy, 2.05, 2.11).oneMinus());
    // closed: street doors are solid up to a small light, some shops have their shutter down
    const shut = shop ? step(hash(key.add(31.0)), mix(float(0.75), float(0.28), smoothstep(0.1, 0.4, city.uLitFrac))) : door.mul(step(gy, 1.75));
    pane = pane.mul(shut.oneMinus());
    const glass = open.mul(inside).mul(pane), broken = step(hash(key.add(55.0)), dmg.mul(1.6)).mul(step(0.05, dmg));
    const whole = glass.mul(broken.oneMinus());
    const leaf = open.mul(inside).mul(shut), frame = open.mul(inside).mul(pane.oneMinus()).mul(shut.oneMinus()), reveal = open.mul(inside.oneMinus());

    // ---- wall: scanned material in metres, painted, with storey bands, trim and dirt ----
    const wallUV = vec2(U.mul(BW), vm).div(st.tile), scan = pbr(st.scan, { normal: !low, arm: big });
    const arm = scan.armMap ? texture(scan.armMap, wallUV) : null;
    let alb = texture(scan.map, wallUV).rgb.mul(vec3(...st.gain)).min(1.5).mul(tint).mul(0.86);
    if (arm) alb = alb.mul(arm.r.mul(0.5).add(0.5));
    const pale = tint.mul(0.55).add(0.36);                                                    // smooth trim, lighter than the wall
    if (!shop && k !== 5) {
      alb = alb.mul(mix(float(1), float(0.84), street));                                       // the street storey is heavier ...
      if (k !== 1) alb = mix(alb, alb.mul(0.55), street.mul(py(fract(y.sub(0.5).div(0.62)).mul(0.62), 0.0, 0.035)).mul(step(0.55, y)).mul(near.mul(0.7).add(0.3)));      // ... with joints like ashlar
      alb = mix(alb, pale.mul(0.84), topRow.mul(k === 1 ? 0.12 : 0.4));                        // ... the top one lighter
      alb = mix(alb, pale.mul(0.8), inRows.oneMinus().mul(step(0.0, vm)).mul(0.6));            // frieze and parapet
      const band = py(y, 0.0, 0.16).mul(step(0.5, row)).mul(step(row, rows.add(0.5)));
      alb = mix(alb, pale.mul(0.9), band.mul(0.75));
      if (!L.ribbon) alb = mix(alb, pale.mul(0.95), px(x, x0.sub(0.11), x1.add(0.11)).mul(py(y, sill.sub(0.11), head.add(0.13))).mul(exists).mul(open.oneMinus()).mul(0.8));
    }
    const plinth = shop ? py(y, -0.6, 0.1) : street.mul(smoothstep(0.42, 0.46, y).oneMinus());
    alb = mix(alb, vec3(0.2, 0.19, 0.175).mul(alb.g.mul(0.5).add(0.75)), plinth.mul(0.85));
    if (shop) alb = mix(alb, tint.mul(0.75), py(y, 2.72, 3.3));                                 // sign band
    const streak = texture(smoothNoise(), vec2(U.mul(BW).div(3.1).add(seed.mul(17.0)), vm.div(23.0)));
    alb = alb.mul(streak.g.sub(0.42).mul(2.6).clamp(0.0, 1.0).mul(st.grime).oneMinus());
    alb = alb.mul(mix(float(1), smoothstep(-0.2, 1.4, vm).mul(0.25).add(0.75), street));         // splashed dirt at the foot
    // storm damage: plaster gone, brick showing; flood: a muddy tide line
    const bare = smoothstep(0.0, 0.25, dmg.mul(1.25).sub(streak.r));
    alb = mix(alb, texture(pbr('plaster_brick_01', { normal: false }).map, wallUV.mul(st.tile / 3.0)).rgb.mul(vec3(1.8, 1.75, 2.9)), bare.mul(0.9));
    const stain = smoothstep(fx.y.sub(0.5), fx.y, positionLocal.y).oneMinus();
    alb = mix(alb, alb.mul(vec3(0.5, 0.42, 0.32)), stain.mul(0.75));

    // ---- joinery ----
    const metal = L.curtain || L.ribbon ? vec3(0.1, 0.105, 0.115) : mix(vec3(0.62, 0.6, 0.56), vec3(0.17, 0.1, 0.06), step(0.6, hash(floor(abs(seed).mul(9973.0)))));
    const wood = shop
      ? tint.mul(mix(smoothstep(0.0, 0.7, fract(gy.div(0.1))), float(0.65), smoothstep(0.015, 0.05, wy)).mul(0.45).add(0.5)).mul(0.75)         // roller shutter
      : mix(vec3(0.17, 0.09, 0.05), vec3(0.09, 0.14, 0.17), step(0.5, hash(key.add(12.0)))).mul(py(gy, 0.25, 1.55).mul(px(gx, x0.add(0.18), x1.sub(0.18))).mul(0.45).add(0.8));
    alb = mix(alb, pale.mul(0.42), reveal);
    alb = mix(alb, metal, frame);
    alb = mix(alb, wood, leaf);
    if (L.curtain) {
      // opaque glass in front of the floor slabs
      const slab = inRows.mul(hasWin).mul(open.oneMinus());
      alb = mix(alb, vec3(0.05, 0.075, 0.1).mul(tint).mul(1.2), slab.mul(dmg.oneMinus()));
    }
    alb = mix(alb, vec3(0.012), glass);

    // ---- behind the glass ----
    const night = city.uNight, on = step(hash(key.add(3.0)), shop ? city.uLitFrac.mul(1.5) : city.uLitFrac).mul(step(0.0, seed));
    const warm = mix(vec3(1.0, 0.72, 0.4), vec3(0.86, 0.93, 1.0), shop || L.ribbon ? hash(key.add(9.0)).mul(0.5).add(0.4) : step(0.78, hash(key.add(9.0))).mul(0.8));
    const lamp = warm.mul(on).mul(shop ? night.mul(0.75).add(0.4).mul(step(0.0, seed)) : night).mul(1.15);
    const room = low ? float(0) : near.mul(step(0.004, whole));                                // only pixels with glass pay for a room
    const inner = interior(vec2(gx, max(gy, 0.02)), vec3(BW, shop ? 3.0 : 2.85, hash(key.add(41.0)).mul(2.0).add(shop ? 5.0 : 3.6)), dir, key, lamp, city.uSky, float(shop ? STORE : L.ribbon ? OFFICE : HOME), room);
    // the pane mirrors the sky above the roofs across the street and dark facades below them
    const up = view.y.add(sin(dot(view, T).mul(9.0).add(seed.mul(40.0))).mul(0.05));
    const outside = mix(city.uSky.mul(vec3(0.2, 0.19, 0.18)), city.uSky, smoothstep(0.02, 0.2, up));
    const fres = pow(dir.z.oneMinus().clamp(0.0, 1.0), 4.0).mul(0.75).add(L.curtain ? 0.4 : 0.1).min(0.95);
    const mirrored = outside.mul(L.curtain ? tint.mul(vec3(0.72, 0.86, 1.0)) : vec3(0.95));
    let glow = mix(inner, mirrored, fres).mul(whole).add(vec3(0.008).mul(glass));
    if (L.curtain) glow = glow.add(mirrored.mul(fres).mul(0.7).mul(inRows).mul(hasWin).mul(open.oneMinus()).mul(dmg.oneMinus()));

    const mat = new THREE.MeshPhongNodeMaterial();
    mat.colorNode = alb.mul(weatherDim(city, wuvLocal(city), 0.14));
    mat.emissiveNode = glow;
    const wallSpec = arm ? arm.g.oneMinus().mul(0.16).add(0.02) : float(0.03);
    mat.specularNode = vec3(mix(wallSpec, float(0.7), whole));
    mat.shininessNode = mix(arm ? arm.g.oneMinus().mul(42.0).add(12.0) : float(18.0), float(180.0), whole);
    if (scan.normalMap) mat.normalNode = normalMap(texture(scan.normalMap, wallUV), vec2(1.1).mul(open.oneMinus()));
    return mat;
  }

  _parapetMaterial() {
    const city = this.city, scan = pbr('grey_plaster_02', { normal: false });
    const mat = new THREE.MeshLambertNodeMaterial();
    const up = step(0.5, normalLocal.y), p = positionLocal;
    const grain = texture(scan.map, mix(vec2(p.x.add(p.z), p.y), p.xz, up).div(2.6)).rgb.mul(vec3(...SHOP_STYLE.gain)).min(1.4);
    mat.colorNode = grain.mul(mix(attribute('color', 'vec3'), vec3(0.55, 0.54, 0.51), up.mul(0.65))).mul(0.85).mul(weatherDim(city, wuvLocal(city), 0.2));
    return mat;
  }

  /** Domes and pitched roofs: kind 0 clay tiles, 1 corrugated iron, 2 smooth render. */
  _capMaterial(tier) {
    const city = this.city, normal = tier !== 'low';
    const tiles = pbr('clay_roof_tiles_02', { normal }), iron = pbr('corrugated_iron_02', { normal });
    const kind = attribute('kind', 'float'), isIron = step(0.5, kind).mul(step(kind, 1.5)), smooth = step(1.5, kind);
    const st = uv().div(2.2);
    const skin = mix(mix(texture(tiles.map, st).rgb.mul(1.5), texture(iron.map, st).rgb.mul(vec3(7.6, 7.6, 8.4)).min(1.5), isIron), vec3(0.9), smooth);
    const streak = texture(smoothNoise(), uv().div(vec2(5.0, 9.0))).g.sub(0.4).mul(2.0).clamp(0.0, 1.0);
    const mat = new THREE.MeshPhongNodeMaterial({ side: THREE.DoubleSide });
    mat.colorNode = skin.mul(attribute('color', 'vec3')).mul(streak.mul(0.22).oneMinus()).mul(weatherDim(city, wuvLocal(city), 0.22));
    mat.specularNode = vec3(mix(float(0.05), float(0.16), max(isIron, smooth)));
    mat.shininessNode = float(26.0);
    if (normal) mat.normalNode = normalMap(mix(texture(tiles.normalMap, st), texture(iron.normalMap, st), isIron).rgb, vec2(1.2).mul(smooth.oneMinus()));
    return mat;
  }

  /** Flat roofs: screed or gravel from scans, painted, with slab joints, stains and rubble where they are damaged. */
  _roofMaterial(tier) {
    const city = this.city, big = tier === 'high' || tier === 'ultra', m = uv(), xz = positionLocal.xz;
    const slab = pbr('dirty_concrete', { normal: tier !== 'low', arm: big }), gravel = pbr('gravel_concrete', { normal: false }), rubble = pbr('rubble', { normal: false });
    const tone = attribute('tone', 'vec3'), st = m.div(3.6);
    const blob = texture(smoothNoise(), m.div(31.0)), fine = texture(smoothNoise(), m.div(9.0));
    // bare gravel shows where the screed has worn away
    const worn = smoothstep(0.52, 0.66, blob.r.mul(0.6).add(fine.g.mul(0.4)));
    const grain = mix(texture(slab.map, st).rgb.mul(vec3(3.9, 4.2, 5.1)), texture(gravel.map, m.div(2.4)).rgb.mul(vec3(3.0, 3.8, 5.0)), worn.mul(0.8)).min(1.6);
    const w = fwidth(m).max(1e-3), cell = fract(m.div(3.0)).mul(3.0), line = min(cell, vec2(3.0).sub(cell));
    const joint = max(smoothstep(0.02, w.x.add(0.03), line.x).oneMinus().mul(smoothstep(0.2, 0.8, w.x).oneMinus()), smoothstep(0.02, w.y.add(0.03), line.y).oneMinus().mul(smoothstep(0.2, 0.8, w.y).oneMinus()));
    let c = tone.mul(grain).mul(0.8).mul(fine.g.sub(0.5).mul(0.7).add(blob.g.sub(0.5).mul(0.5)).add(1.0));
    c = c.mul(joint.mul(0.35).oneMinus());
    const arm = slab.armMap ? texture(slab.armMap, st) : null;
    if (arm) c = c.mul(arm.r.mul(0.5).add(0.5));
    c = mix(c, grain.mul(0.9), attribute('mixv', 'float')).mul(attribute('color', 'vec3'));
    c = mix(c, texture(rubble.map, xz.div(4.5)).rgb.mul(1.1), attribute('rdmg', 'float'));
    const mat = new THREE.MeshPhongNodeMaterial();
    mat.colorNode = c.mul(weatherDim(city, wuvLocal(city), 0.3));
    mat.specularNode = vec3(arm ? arm.g.oneMinus().mul(0.14).add(0.03) : float(0.05));
    mat.shininessNode = float(22.0);
    if (slab.normalMap) mat.normalNode = normalMap(texture(slab.normalMap, st), vec2(0.8));
    return mat;
  }


  setNight() {}

  // ---- queries ----------------------------------------------------------------------

  static pip(x, z, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const xi = ring[i], zi = ring[i + 1], xj = ring[j], zj = ring[j + 1];
      if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
    }
    return inside;
  }

  /** Building whose footprint contains a point. */
  at(x, z) {
    const cell = this.grid.get(Math.floor(x / CELL) * 4096 + Math.floor(z / CELL));
    if (!cell) return null;
    for (const b of cell) {
      if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ) continue;
      if (Buildings.pip(x, z, b.ring)) return b;
    }
    return null;
  }

  near(x, z, radius, out = []) {
    const seen = new Set();
    for (let gx = Math.floor((x - radius) / CELL); gx <= Math.floor((x + radius) / CELL); gx++) for (let gz = Math.floor((z - radius) / CELL); gz <= Math.floor((z + radius) / CELL); gz++) {
      const cell = this.grid.get(gx * 4096 + gz);
      if (!cell) continue;
      for (const b of cell) if (!seen.has(b) && Math.hypot(b.cx - x, b.cz - z) <= radius) { seen.add(b); out.push(b); }
    }
    return out;
  }

  /** First building hit by a local ray (marches down from the tallest roof). */
  pick(ray) {
    const d = ray.direction, o = ray.origin;
    if (d.y >= -1e-4) return null;
    let t = Math.max(0, (this.maxTop + 1 - o.y) / d.y);
    for (let k = 0; k < 1500; k++, t += 1.5) {
      const x = o.x + d.x * t, y = o.y + d.y * t, z = o.z + d.z * t;
      if (!this.city.inside(x, z, -50)) { if (y < -200) break; continue; }
      const b = this.at(x, z);
      if (b && y <= b.top && b.state !== 'gone') return { building: b, point: new THREE.Vector3(x, y, z), t };
      if (y < this.city.heightAt(x, z) - 1) break;
    }
    return null;
  }

  // ---- editing ---------------------------------------------------------------------

  _mark(mesh, start, count) {
    if (!mesh || !count) return;
    const d = this.dirty.get(mesh);
    if (!d) this.dirty.set(mesh, { a: start, b: start + count });
    else { d.a = Math.min(d.a, start); d.b = Math.max(d.b, start + count); }
  }

  /** Push pending vertex edits to the GPU (called once per frame). */
  flush() {
    if (!this.dirty.size) return;
    for (const [mesh, d] of this.dirty) {
      const wall = this.wallMeshes.includes(mesh);
      for (const name in mesh.geometry.attributes) {
        if (name === 'normal' || name === 'tone' || name === 'kind' || (name === 'uv' && !wall)) continue;       // never edited
        const at = mesh.geometry.attributes[name];
        at.clearUpdateRanges?.();
        at.addUpdateRange(d.a * at.itemSize, (d.b - d.a) * at.itemSize);
        at.needsUpdate = true;
      }
    }
    this.dirty.clear();
  }

  /** Moves the parapet or roof cap of a building: roof level + jagged edge + own height x scale. */
  _lift(mesh, start, count, top, scale, jitter) {
    if (!mesh || !count) return;
    const p = mesh.geometry.attributes.position.array, { rh, jr } = mesh.userData;
    for (let v = start; v < start + count; v++) p[v * 3 + 1] = top + jr[v] * jitter + rh[v] * scale;
    this._mark(mesh, start, count);
  }

  /** Rewrites every height-dependent vertex of a building for roof level `top` (+ optional rubble jitter). */
  _reshape(b, jitter = 0) {
    const wm = this.wallMeshes[b.style], at = wm.geometry.attributes;
    const wp = at.position.array, wuv = at.uv.array, wb = at.bld.array;
    const top = Math.max(b.top, b.low + 0.2), rim = b.damage > 0.45 ? 0 : b.parapet;
    b.rows = rowsOf(top, b.vBase);
    for (let v = b.wStart; v < b.wStart + b.wCount; v++) {
      wb[v * 4] = b.rows;
      if (((v - b.wStart) & 3) < 2) continue;                      // the lower edge stays
      const j = jitter ? (rnd(wp[v * 3], wp[v * 3 + 2], 7) - 0.5) * jitter : 0, y = Math.max(b.low + 0.1, top + rim + j);
      wp[v * 3 + 1] = y;
      wuv[v * 2 + 1] = (y - b.vBase) / (FLOOR_H * 2);
    }
    this._mark(wm, b.wStart, b.wCount);
    if (b.sCount) {
      // the shop storey stands until the building is nearly gone, then drops with it
      const sa = this.wallMeshes[SHOP].geometry.attributes, sp = sa.position.array, suv = sa.uv.array;
      const st = Math.min(b.base + 0.4 + SHOP_H, b.top), v1 = (st - b.base - 0.4) / (FLOOR_H * 2);
      for (let v = b.sStart; v < b.sStart + b.sCount; v += 4) { sp[(v + 2) * 3 + 1] = sp[(v + 3) * 3 + 1] = st; suv[(v + 2) * 2 + 1] = suv[(v + 3) * 2 + 1] = v1; }
      this._mark(this.wallMeshes[SHOP], b.sStart, b.sCount);
    }
    this._lift(this.parapets, b.pStart, b.pCount, b.top, rim, jitter);
    // domes and pitched roofs ride on the walls, cave in with the damage and end up buried in the rubble
    this._lift(this.roofCaps, b.cStart, b.cCount, b.damage >= 1 ? b.base - 6 : b.top, Math.max(0.06, 1 - b.damage * 1.05), jitter);
    const rp = this.roofs.geometry.attributes.position.array;
    for (let v = b.rStart; v < b.rStart + b.rCount; v++) rp[v * 3 + 1] = b.top + (jitter ? (rnd(rp[v * 3], rp[v * 3 + 2], 7) - 0.5) * jitter : 0);
    this._mark(this.roofs, b.rStart, b.rCount);
    if (b.top > this.maxTop) this.maxTop = b.top;
    this.city.shadowDirty = true;
  }


  setHeight(b, h) {
    h = Math.max(0.6, h);
    b.h = h; b.top = b.base + 0.4 + h; b.roofY = b.top;
    b.floors = Math.max(1, Math.round(h / FLOOR_H));
    this._reshape(b);
    this.city.emit('height', { building: b });
  }

  /** Paint a building. `roofSolid` 0 keeps the roof's own colour, 1 replaces it with the given one. */
  setColor(b, wallColor, roofColor = null, roofSolid = null) {
    b.wall.copy(wallColor);
    const k = 1 - b.damage * 0.5;
    const wm = this.wallMeshes[b.style], wc = wm.geometry.attributes.color.array;
    for (let v = b.wStart; v < b.wStart + b.wCount; v++) { wc[v * 3] = wallColor.r * k; wc[v * 3 + 1] = wallColor.g * k; wc[v * 3 + 2] = wallColor.b * k; }
    this._mark(wm, b.wStart, b.wCount);
    if (b.pCount) {
      const pc = this.parapets.geometry.attributes.color.array;
      for (let v = b.pStart; v < b.pStart + b.pCount; v++) { pc[v * 3] = wallColor.r * 0.9 * k; pc[v * 3 + 1] = wallColor.g * 0.9 * k; pc[v * 3 + 2] = wallColor.b * 0.9 * k; }
      this._mark(this.parapets, b.pStart, b.pCount);
    }
    if (roofColor) b.roofTint.copy(roofColor);
    if (b.cCount) {
      // painted roofs show on the cap; soot darkens it with the damage
      const a = this.roofCaps.geometry.attributes.color.array, own = (this._capColors ??= a.slice()), s = b.custom ? b.roofTint.toArray() : null;
      for (let v = b.cStart * 3; v < (b.cStart + b.cCount) * 3; v += 3) for (let k2 = 0; k2 < 3; k2++) a[v + k2] = (s ? s[k2] : own[v + k2]) * k;
      this._mark(this.roofCaps, b.cStart, b.cCount);
    }
    if (roofColor) {
      const rc = this.roofs.geometry.attributes.color.array, rm = this.roofs.geometry.attributes.mixv.array;
      for (let v = b.rStart; v < b.rStart + b.rCount; v++) {
        rc[v * 3] = roofColor.r; rc[v * 3 + 1] = roofColor.g; rc[v * 3 + 2] = roofColor.b;
        if (roofSolid !== null) rm[v] = roofSolid;
      }
      this._mark(this.roofs, b.rStart, b.rCount);
    }
    this.city.emit('paint', { building: b });
  }

  setPower(b, on) {
    if (b.power === on) return;
    b.power = on;
    const val = on ? Math.abs(b.seed) + 1e-4 : -Math.abs(b.seed) - 1e-4;
    for (const [mesh, s0, cnt] of [[this.wallMeshes[b.style], b.wStart, b.wCount], [this.wallMeshes[SHOP], b.sStart, b.sCount]]) {
      if (!mesh || !cnt) continue;
      const s = mesh.geometry.attributes.seed.array;
      for (let v = s0; v < s0 + cnt; v++) s[v] = val;
      this._mark(mesh, s0, cnt);
    }
    this.city.emit('power', { building: b, on });
  }

  /** Flood line: a muddy band on the walls up to `metres` above the ground (stays until repaired). */
  setStain(b, metres) {
    if (metres <= b.stain + 0.02 && metres !== 0) return;
    b.stain = metres;
    const y = metres > 0 ? b.base + 0.4 + metres : -1e4;
    for (const [mesh, s0, cnt] of [[this.wallMeshes[b.style], b.wStart, b.wCount], [this.wallMeshes[SHOP], b.sStart, b.sCount]]) {
      if (!mesh || !cnt) continue;
      const f = mesh.geometry.attributes.fx.array;
      for (let v = s0; v < s0 + cnt; v++) f[v * 2 + 1] = y;
      this._mark(mesh, s0, cnt);
    }
  }

  /**
   * Structural damage 0..1: cladding and windows go first, then the upper storeys sag, and at 1
   * the building is a rubble heap. Returns the damage actually added.
   */
  setDamage(b, dmg) {
    dmg = Math.min(1, Math.max(0, dmg));
    if (dmg <= b.damage + 1e-4 && dmg !== 0) return 0;
    const added = dmg - b.damage;
    const was = b.state;
    b.damage = dmg;
    b.state = dmg >= 1 ? 'destroyed' : dmg > 0.55 ? 'collapsing' : dmg > 0.18 ? 'damaged' : 'intact';
    if (was !== b.state) {
      const st = this.stats;
      if (was === 'intact' && b.state !== 'intact') st.damaged++;
      if (b.state === 'intact' && was !== 'intact') st.damaged--;
      if (b.state === 'destroyed') st.destroyed++;
      if (was === 'destroyed') st.destroyed--;
    }
    const keep = dmg < 0.18 ? 1 : dmg >= 1 ? Math.min(1, (1.4 + b.seed * 1.6) / b.h0) : 1 - (dmg - 0.18) * 0.75;
    b.h = Math.max(0.8, b.h0 * keep);
    b.top = b.base + 0.4 + b.h; b.roofY = b.top;
    this._reshape(b, dmg > 0.18 ? b.h * 0.7 * dmg + (dmg >= 1 ? 1.2 : 0) : 0);

    // shader-side damage look on the walls, rubble on the roof
    for (const [mesh, s0, cnt] of [[this.wallMeshes[b.style], b.wStart, b.wCount], [this.wallMeshes[SHOP], b.sStart, b.sCount]]) {
      if (!mesh || !cnt) continue;
      const f = mesh.geometry.attributes.fx.array;
      for (let v = s0; v < s0 + cnt; v++) f[v * 2] = dmg;
    }
    const rd = this.roofs.geometry.attributes.rdmg.array;
    const ruin = Math.min(1, Math.max(0, (dmg - 0.15) * 1.6));
    for (let v = b.rStart; v < b.rStart + b.rCount; v++) rd[v] = ruin * (0.75 + 0.25 * rnd(v, b.id, 3));
    this.setColor(b, b.wall);
    if (dmg > 0.3) this.setPower(b, false);

    if (added > 0) {
      this.city.emit('damage', { building: b, added, state: b.state });
      if (b.state === 'destroyed' && was !== 'destroyed') this.city.emit('collapse', { building: b });
    }
    return added;
  }

  repair(b) {
    const had = b.damage > 0 || b.stain > 0 || !b.power;
    this.setDamage(b, 0);
    b.damage = 0; b.state = 'intact';
    b.h = b.h0; b.top = b.base + 0.4 + b.h; b.roofY = b.top;
    this._reshape(b);
    this.setStain(b, 0);
    this.setPower(b, true);
    const rc = this.roofs.geometry.attributes.color.array, rm = this.roofs.geometry.attributes.mixv.array;
    for (let v = b.rStart; v < b.rStart + b.rCount; v++) { rc[v * 3] = b.roofTint.r; rc[v * 3 + 1] = b.roofTint.g; rc[v * 3 + 2] = b.roofTint.b; rm[v] = b.custom ? 1 : 0; }
    this.setColor(b, b.wall);
    if (had) this.city.emit('repair', { building: b });
  }

  repairAll() {
    for (const b of this.list) if (b.damage > 0 || !b.power || b.stain > 0) this.repair(b);
    this.stats.damaged = this.stats.destroyed = 0;
  }

  dispose() { this.wallMeshes = []; }
}

/** Whole storeys that fit between the first floor line and the roof. */
function rowsOf(top, vBase) { return Math.max(0, Math.floor((top - vBase) / FLOOR_H + 0.12)); }
