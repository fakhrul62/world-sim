// Every building footprint from OpenStreetMap as real geometry: walls in one of several facade styles
// (one merged mesh per style), an optional shop storey, a parapet with real thickness and a roof surfaced
// with materials from lib/scans.js, plus domes, minarets and pitched roofs.
// Each building keeps its vertex ranges so it can be picked, recoloured, resized, damaged,
// flood-stained or demolished individually.
//
// The facade is laid out per wall in whole window bays and storeys (LAYOUT) and drawn by the shader:
// a street storey with plinth and doors, the regular middle storeys, a lighter top storey and a plain
// frieze above it. lib/interior.js puts a room behind every pane. facades.js reads the same layout to hang
// real frames, ledges, balconies and AC units on it near the camera.
//
// Bangladesh (city.dhaka) has its own way of building: five to eight storeys over open parking or shops, balconies set
// into the wall behind iron grilles, damp-streaked paint, bare cement party walls, mosques with pointed arches. The set-in
// balconies and the parking are traced by the shader like the rooms are, so they have true depth at any distance.
//
// Fields added for other modules: b.kind ('shed'|'house'|'apartment'|'commercial'|'tower'|'civic'),
// b.style (index into STYLES), b.roof ('flat'|'dome'|'pitched'), b.roofY (walkable roof level),
// b.vBase (height of the first upper floor line), b.rows (whole storeys above it), b.parapet (metres, 0 = none),
// b.walls [{ ax, az, tx, tz, nx, nz, len, bays, bw, bal, blank }] (bal: 1 = balconies from the second storey up, 2 = on all,
// + 0.25 = flush with the wall), b.park (open parking at street level), b.mosque, setStain(b, metres).
// Events: 'damage', 'collapse', 'repair', 'height', 'power', 'paint'.
import * as THREE from 'three/webgpu';
import {
  texture, uv, attribute, vec2, vec3, vec4, float, mix, floor, fract, hash, step, smoothstep, positionLocal, normalLocal, normalView, positionViewDirection,
  dot, pow, abs, max, min, sin, sqrt, normalize, normalMap, fwidth, Fn, If,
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
  { name: 'mosque', scan: 'painted_plaster_wall', tile: 2.6, gain: [2.3, 2.45, 2.5], grime: 0.22 },
];
const MOSQUE = 6;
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
  { x0: 0.2, x1: 0.8, sill: 0.35, head: 2.82, set: 0.3, arch: true },
  { x0: 0.05, x1: 0.95, sill: 0.1, head: 2.65, set: 0.3 },
];
/** Openings that lead out to a balcony / to the street. */
export const BALCONY_DOOR = { x0: 0.2, x1: 0.8, sill: 0.1, head: 2.4 };
export const STREET_DOOR = { x0: 0.31, x1: 0.69, sill: 0, head: 2.3 };
/** Set-in balconies and open parking: a box behind the wall. depth: projecting balcony, flush balcony, parking. */
export const LOGGIA = { x0: 0.07, x1: 0.93, sill: 0.1, head: 2.7, depth: [0.75, 1.35, 4.6] };
export const isFlush = (wall) => wall.bal % 1 > 0.1;

/** Does this bay of a wall open onto a balcony? (the shader decides the same way) */
export const hasBalcony = (wall, bay, row) => wall.bal > 0 && bay % 2 === 0 && row + wall.bal >= 2;
/** Is this bay a street door? */
export const hasDoor = (b, bay, row) => !b.hasShop && b.onGround && !b.park && row === 0 && bay % 4 === 1;

// wall paint by region: realistic, slightly dusty tones
const PALETTE_SA = [0xe9e4d8, 0xf1e6c8, 0xe8d6a8, 0xe7c9c0, 0xcfe0d0, 0xd9d9d6, 0xc9d6e2, 0xf0efe9, 0xd8c7ae, 0xbfc5c9];
const PALETTE_DHAKA = [0xe6dcc2, 0xd9c79c, 0xe3b98f, 0xd8a58c, 0xb9c9b4, 0xcfcac0, 0xb8c6cf, 0xe9e2d3, 0xc9b596, 0xb5b0a6, 0xd6c7b8, 0xe0cfa0];
const MOSQUE_WALL = [0xf1eee2, 0xe6ece0, 0xf0e6cc, 0xe9efef];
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
    const dhaka = (city.dhaka = city.app.borders.countryAt(city.lat, city.lon)?.iso3 === 'BGD');
    const palette = (dhaka ? PALETTE_DHAKA : southAsia ? PALETTE_SA : PALETTE_ANY).map((c) => new THREE.Color(c));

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
      const mosque = !!civic && civic.cls === 'place_of_worship' && dhaka && !/hindu|christian|buddhist/.test(civic.sub || '') && !/mandir|temple|church|vihar/i.test(civic.name || '');

      // ---- height: real when mapped, otherwise estimated from footprint, use and density -----
      let h = src.height, estimated = false;
      const d = dens.get(Math.floor(src.cx / 80) * 4096 + Math.floor(src.cz / 80)) || 1;
      const dense = Math.min(1, d / 22);
      if (!(h > 5.5)) {
        estimated = true;
        let fl;
        if (a < 32) fl = 1;
        else if (a < 60) fl = 1 + Math.round(r1 * (1 + dense * 2));
        else if (dhaka && a < 130) fl = 3 + Math.round(r1 * 2.6);
        else if (dhaka && a < 700) fl = 5 + Math.round(r1 * 3.2);
        else if (a < 450) fl = 2 + Math.round(Math.pow(r1, 1.3) * (2 + dense * 5));
        else fl = 3 + Math.round(Math.pow(r1, 1.5) * (4 + dense * 8));
        if (civic) fl = Math.min(fl, mosque ? 3 : 5);
        h = fl * FLOOR_H + 0.6;
      }
      const floors = Math.max(1, Math.round(h / FLOOR_H));

      // ---- kind and facade style ---------------------------------------------------------------
      let kind, style;
      if (civic) { kind = 'civic'; style = mosque ? MOSQUE : 2; }
      else if (a < 45 && floors <= 1) { kind = 'shed'; style = r2 < 0.75 ? 5 : 4; }
      else if (h > 42) { kind = 'tower'; style = r2 < 0.6 ? 3 : 2; }
      else if (a > 500 && shops > 1) { kind = 'commercial'; style = r2 < 0.3 ? 3 : 2; }
      else if (floors <= 2) { kind = 'house'; style = r2 < 0.5 ? 4 : 0; }
      else { kind = 'apartment'; style = r2 < 0.16 ? 1 : r2 < (dhaka ? 0.38 : 0.3) ? 4 : 0; }
      const minH = src.minHeight > 0 && src.minHeight < h - 1 ? src.minHeight : 0;
      const hasShop = minH === 0 && kind !== 'shed' && kind !== 'civic' && floors >= 2 && (shops > 0 || (kind === 'commercial') || r3 < (dhaka ? 0.36 : 0.18));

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
        const from = mosque ? MOSQUE_WALL : style === 1 ? BRICK : style === 2 || style === 3 ? OFFICE_WALL : null;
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
        low, vBase, rows: rowsOf(top, vBase), parapet, walls: [], mosque,
        park: dhaka && kind === 'apartment' && !hasShop && minH === 0 && floors >= 4 && rnd(src.cx, src.cz, 8) < 0.6,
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
      const balconies = dhaka ? (kind === 'apartment' ? (hasShop ? 2 : 1) + (rnd(src.cx, src.cz, 9) < 0.58 ? 0.25 : 0) : 0) : style === 0 && kind !== 'house' && r2 < 0.88 ? (hasShop ? 2 : 1) : style === 1 ? (hasShop ? 2 : 1) : 0;   // 1 = from the second storey up, 2 = all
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
          quad(W[style], w, low, top + parapet, wall, b.rows, b.onGround && !hasShop ? (b.park ? 1.5 : 1) : 0);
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
      if (roof === 'dome' && mosque) this._mosqueTop(b, { capV, cap, rad: Math.min(bw, bd), main, r3 });
      else if (roof === 'dome') {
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
      geo.setAttribute('bld', new THREE.Float32BufferAttribute(B.bld, 4));      // storeys, balconies 0/1/2, bay width (negative = no windows), 1 = stands on the street (1.5 = on open parking), 2 = shop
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

  /** Domes, corner kiosks, minarets with galleries, and the battlements of a mosque. Heights count from the roof. */
  _mosqueTop(b, { capV, cap, rad, main, r3 }) {
    const C = (hex) => new THREE.Color(hex), white = C(0xeeece2), shell = C([0xe9ebe6, 0x7fb09a, 0xd0b878, 0x8fb4c4][(r3 * 4) | 0]), trim = C(0x3f7d62), gold = C(0xd9a93c), dark = C(0x2a302e);
    /** Turned form: line = [[radius, height, colour], …] in metres; ribs = gores on the shell. */
    const turn = (x, z, y0, line, segs, ribs = 0) => {
      const rows = [];
      for (let j = 0; j < line.length; j++) {
        const [r, y] = line[j], p = line[Math.max(0, j - 1)], q = line[Math.min(line.length - 1, j + 1)];
        // mouldings keep their edges, curves are smooth: a row is doubled where the outline turns sharply
        const s0 = Math.atan2(y - p[1], r - p[0]), s1 = Math.atan2(q[1] - y, q[0] - r), hard = j > 0 && j < line.length - 1 && Math.abs(Math.atan2(Math.sin(s1 - s0), Math.cos(s1 - s0))) > 0.7;
        const at = (a, c) => rows.push([r, y, Math.sin(a), -Math.cos(a), c]);
        if (hard) { at(s0, p[2] ?? line[j][2]); at(s1, line[j][2]); } else at(j === 0 ? s1 : j === line.length - 1 ? s0 : Math.atan2(q[1] - p[1], q[0] - p[0]), line[j][2]);
      }
      const base = cap.p.length / 3;
      for (const [r, y, nr, ny, c] of rows) for (let i = 0; i <= segs; i++) {
        const th = (i / segs) * Math.PI * 2, k = 1 + (ribs ? 0.022 * Math.abs(Math.cos(th * ribs * 0.5)) : 0);
        capV(x + Math.cos(th) * r * k, y0 + y, z + Math.sin(th) * r * k, Math.cos(th) * nr, ny, Math.sin(th) * nr, th * r, y, -0.3, c, 2);
      }
      for (let j = 0; j + 1 < rows.length; j++) for (let i = 0; i < segs; i++) { const a = base + j * (segs + 1) + i, e = a + segs + 1; cap.i.push(a, e, a + 1, a + 1, e, e + 1); }
    };
    const ONION = [[0.9, 0], [1.01, 0.14], [1.08, 0.34], [1.07, 0.52], [0.98, 0.74], [0.8, 0.95], [0.56, 1.13], [0.32, 1.27], [0.15, 1.4], [0.06, 1.54]];
    const onion = (x, z, y0, R, segs, ribs, c) => {
      turn(x, z, y0, ONION.map(([r, y]) => [r * R, y * R, c]), segs, ribs);
      const f = Math.max(0.35, R * 0.5), y = y0 + R * 1.52;
      turn(x, z, y, [[0.1 * f, 0, gold], [0.06 * f, 0.3 * f, gold], [0.2 * f, 0.42 * f, gold], [0.2 * f, 0.5 * f, gold], [0.05 * f, 0.64 * f, gold], [0.12 * f, 0.78 * f, gold], [0.03 * f, 0.9 * f, gold], [0.02 * f, 1.2 * f, gold]], 8);
      // the crescent
      const base = cap.p.length / 3, n = 12, cy = y + 1.45 * f;
      for (let i = 0; i <= n; i++) { const a = -Math.PI * 0.5 + 0.35 + (i / n) * (Math.PI * 2 - 0.7) + Math.PI, w = Math.sin((i / n) * Math.PI) * 0.1 * f; for (const r of [0.26 * f, 0.26 * f - w]) capV(x + Math.sin(a) * r * main.tx, cy - Math.cos(a) * r, z + Math.sin(a) * r * main.tz, main.nx ?? 0, 0, main.nz ?? 1, 0, 0, -0.3, gold, 2); }
      for (let i = 0; i < n; i++) { const a = base + i * 2; cap.i.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
    };
    /** Drum with a ring of arched lights below a dome. */
    const drum = (x, z, R, h, segs) => {
      turn(x, z, 0, [[R * 1.16, 0, white], [R * 1.16, h * 0.16, white], [R * 1.03, h * 0.2, white], [R * 1.03, h * 0.86, trim], [R * 1.14, h * 0.9, white], [R * 1.14, h, white], [R * 0.9, h, white]], segs);
      const n = Math.max(6, Math.round(R * 3.2));
      for (let k = 0; k < n; k++) {
        const a = ((k + 0.5) / n) * Math.PI * 2, w = Math.min(0.34, (R * 1.9) / n), c = Math.cos(a), s = Math.sin(a), base = cap.p.length / 3, r = R * 1.045;
        for (const [u, y] of [[-w, 0.26], [w, 0.26], [w, 0.56], [0, 0.78], [-w, 0.56]]) capV(x + c * r - s * u, y * h, z + s * r + c * u, c, 0, s, u, y, -0.3, dark, 2);
        cap.i.push(base, base + 1, base + 2, base, base + 2, base + 3, base, base + 3, base + 4);
      }
    };
    const inside = (x, z) => Buildings.pip(x, z, b.ring);
    const R = Math.min(5.5, rad * 0.24), h = Math.max(1.2, R * 0.55);
    drum(b.cx, b.cz, R, h, 32); onion(b.cx, b.cz, h, R, 40, 20, shell);
    // smaller domes either side when the hall is long enough
    for (const s of [-1, 1]) { const x = b.cx + main.tx * s * R * 2.35, z = b.cz + main.tz * s * R * 2.35, r = R * 0.55; if (inside(x + main.tx * s * r * 1.4, z + main.tz * s * r * 1.4) && inside(x, z)) { drum(x, z, r, h * 0.7, 20); onion(x, z, h * 0.7, r, 24, 16, shell); } }
    // minarets at the ends of the longest front, a kiosk on every other real corner
    const spots = [1.35, main.len - 1.35].map((t) => [main.ax + main.tx * t - main.nx * 1.35, main.az + main.tz * t - main.nz * 1.35]).filter(([x, z]) => main.len > 5 && inside(x, z));
    const H = Math.min(19, Math.max(11, b.h * 0.9 + 6));
    for (const [x, z] of spots.slice(0, r3 < 0.35 ? 1 : 2)) {
      const q = 0.82, gallery = (y, r) => [[r, y - 0.9, white], [r * 1.25, y - 0.6, trim], [r * 1.72, y - 0.12, white], [r * 1.8, y - 0.1, white], [r * 1.8, y + 0.85, trim], [r * 1.66, y + 0.85, white], [r * 1.66, y + 0.05, dark], [r * 0.95, y + 0.05, white]];
      turn(x, z, 0, [[q * 1.25, 0, white], [q * 1.25, 1.5, trim], [q * 1.05, 1.75, white], ...gallery(H * 0.5, q), [q * 0.92, H * 0.56, white], [q * 0.9, H * 0.7, trim], [q * 0.86, H * 0.72, white], ...gallery(H * 0.84, q * 0.84)], 12);
      // the lantern: slim columns under the cap
      for (let k = 0; k < 8; k++) { const a = (k / 8) * Math.PI * 2; turn(x + Math.cos(a) * q * 0.72, z + Math.sin(a) * q * 0.72, H * 0.84, [[0.075, 0, white], [0.065, 1.7, white]], 6); }
      turn(x, z, H * 0.84, [[q * 0.35, 0, dark], [q * 0.35, 1.7, dark]], 8);
      turn(x, z, H * 0.84 + 1.7, [[q * 0.6, 0, white], [q * 1.12, 0.06, white], [q * 1.12, 0.24, trim], [q * 0.82, 0.3, white]], 16);
      onion(x, z, H * 0.84 + 2, q * 0.92, 20, 12, shell);
    }
    // pointed battlements along the parapet
    for (const w of b.walls) {
      const n = Math.floor(w.len / 0.72), y = PARAPET - 0.02;
      for (let k = 0; k < n; k++) {
        const s = ((k + 0.5) / n) * w.len, base = cap.p.length / 3;
        for (const [u, v] of [[-0.24, 0], [0.24, 0], [0.24, 0.3], [0, 0.56], [-0.24, 0.3]]) capV(w.ax + w.tx * (s + u) - w.nx * 0.1, y + v, w.az + w.tz * (s + u) - w.nz * 0.1, w.nx, 0, w.nz, u, v, -0.3, white, 2);
        cap.i.push(base, base + 1, base + 2, base, base + 2, base + 3, base, base + 3, base + 4);
      }
    }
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
    const dhaka = !!city.dhaka, lived = dhaka && (k === 0 || k === 1 || k === 4);              // homes, Dhaka style
    const house = hash(floor(abs(seed).mul(9973.0)).add(5.0)), house2 = hash(floor(abs(seed).mul(9973.0)).add(1013.0));
    const bal = L.ribbon || shop || (k > 1 && !lived) ? float(0) : even.mul(step(0.5, bld.y)).mul(step(1.5, row.add(bld.y)));
    const park = lived ? step(1.25, bld.w).mul(street) : float(0), box = lived ? max(bal, park) : float(0);
    const door = shop || L.curtain ? float(0) : street.mul(park.oneMinus()).mul(step(abs(fract(bay.mul(0.25)).sub(0.25)), 0.1));
    const pick = (f) => mix(mix(float(L[f]), lived ? float(LOGGIA[f]) : float(BALCONY_DOOR[f]), lived ? box : bal), float(STREET_DOOR[f]), door);
    const x0 = pick('x0').mul(BW), x1 = pick('x1').mul(BW), sill = pick('sill'), head = pick('head');
    const exists = inRows.mul(hasWin).mul(L.sparse ? max(step(hash(key.add(77.0)), L.sparse), door) : 1.0);
    // pointed arch of two arcs, `grow` metres outside the opening
    const arch = (ax, ay, grow) => {
      if (!L.arch) return float(1);
      const half = x1.sub(x0).mul(0.5).add(grow), r = half.mul(1.35), off = abs(ax.sub(x0.add(x1).mul(0.5))).add(r.sub(half));
      const top = head.sub(x1.sub(x0).mul(0.5).mul(1.3)).add(sqrt(max(r.mul(r).sub(off.mul(off)), 0.0)));
      return mix(smoothstep(wy.mul(-0.6), wy.mul(0.6), top.sub(ay)), float(0.86), farY);
    };
    const open = (L.ribbon ? mix(float(1), px(x, x0, x1), door) : px(x, x0, x1)).mul(py(y, sill, head)).mul(exists).mul(mix(arch(x, y, 0), float(1), door));

    // ---- the pane sits back in the wall: follow the view ray on to its plane, the rest shows the reveal ----
    const N = normalLocal, T = vec3(N.z, 0, N.x.negate()), view = normalize(positionLocal.sub(city.uCam));
    const dir = vec3(dot(view, T), view.y, max(dot(view, N).negate(), 0.04));
    const set = shop && dhaka ? 0.75 : L.set;                                                 // shops lie deep behind their steps
    const shift = dir.xy.div(dir.z).mul(set).clamp(-1.2, 1.2).mul(near);
    const gx0 = x.add(shift.x), gx = L.ribbon ? mix(fract(gx0.div(BW)).mul(BW), gx0, door) : gx0, gy = y.add(shift.y);
    const F = L.curtain ? 0.035 : 0.055, mid = x0.add(x1).mul(0.5);
    const inside = (L.ribbon ? mix(float(1), px(gx, x0, x1), door) : px(gx, x0, x1)).mul(py(gy, sill, head)).mul(mix(arch(gx, gy, 0), float(1), door));
    let pane = px(gx, x0.add(F), x1.sub(F)).mul(py(gy, sill.add(F), head.sub(F)));
    if (!L.curtain && !shop) pane = pane.mul(px(gx, mid.sub(0.025), mid.add(0.025)).oneMinus()).mul(py(gy, head.sub(0.47), head.sub(0.43)).oneMinus());
    if (shop) pane = pane.mul(py(gy, 2.05, 2.11).oneMinus());
    // closed: street doors are solid up to a small light, some shops have their shutter down
    const shut = shop ? step(hash(key.add(31.0)), mix(float(0.75), float(0.28), smoothstep(0.1, 0.4, city.uLitFrac))) : door.mul(step(gy, 1.75));
    pane = pane.mul(shut.oneMinus());
    if (L.arch) pane = pane.mul(arch(gx, gy, -0.06)).mul(grid(gx.add(gy), 0.3, 0.03, wx).max(grid(gx.sub(gy).add(30.0), 0.3, 0.03, wx)).mul(door.oneMinus()).mul(step(1.9, gy)).oneMinus());      // lattice in the arch
    // burglar bars stand in front of every window
    const iron = lived ? max(grid(x, 0.115, 0.014, wx), grid(y.add(0.06), 0.42, 0.022, wy)).mul(box.oneMinus()).mul(door.oneMinus()).mul(step(0.2, house2)) : float(0);
    const wallOnly = lived ? box.oneMinus() : float(1);
    const glass = open.mul(inside).mul(pane).mul(iron.oneMinus()).mul(wallOnly), broken = step(hash(key.add(55.0)), dmg.mul(1.6)).mul(step(0.05, dmg));
    const whole = glass.mul(broken.oneMinus());
    const leaf = open.mul(inside).mul(shut), frame = open.mul(inside).mul(pane.oneMinus()).mul(shut.oneMinus()).mul(wallOnly), reveal = open.mul(inside.oneMinus()).mul(wallOnly);

    // ---- wall: surface material in metres, painted, with storey bands, trim and dirt ----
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
      if (!L.ribbon) alb = mix(alb, pale.mul(0.95), px(x, x0.sub(0.11), x1.add(0.11)).mul(py(y, sill.sub(0.11), head.add(0.13))).mul(exists).mul(open.oneMinus()).mul(lived ? 0.25 : 0.8));
    }
    const plinth = shop ? py(y, -0.6, 0.1) : street.mul(smoothstep(0.42, 0.46, y).oneMinus());
    alb = mix(alb, vec3(0.2, 0.19, 0.175).mul(alb.g.mul(0.5).add(0.75)), plinth.mul(0.85));
    if (shop) alb = mix(alb, tint.mul(0.75), py(y, 2.72, 3.3));                                 // sign band
    const streak = texture(smoothNoise(), vec2(U.mul(BW).div(3.1).add(seed.mul(17.0)), vm.div(23.0)));
    alb = alb.mul(streak.g.sub(0.42).mul(2.6).clamp(0.0, 1.0).mul(st.grime).oneMinus());
    alb = alb.mul(mix(float(1), smoothstep(-0.2, 1.4, vm).mul(0.25).add(0.75), street));         // splashed dirt at the foot
    // storm damage: plaster gone, brick showing; flood: a muddy tide line
    const bare = smoothstep(0.0, 0.25, dmg.mul(1.25).sub(streak.r));
    alb = mix(alb, texture(pbr('plaster_brick_01', { normal: false }).map, wallUV.mul(st.tile / 3.0)).rgb.mul(vec3(1.8, 1.75, 1.6)), bare.mul(0.9));
    if (lived || (dhaka && (k === 2 || L.arch || shop))) alb = this._weathered(alb, { lived, U, vm, BW, x, y, x0, x1, sill, rows, seed, N, house, near, tint, street, soft: k === 2 || L.arch || shop });
    if (L.arch) {
      const rim = arch(x, y, 0.15).mul(px(x, x0.sub(0.15), x1.add(0.15))).mul(py(y, sill, 3.05)).mul(exists).mul(door.oneMinus()).mul(open.oneMinus());
      alb = mix(alb, mix(vec3(0.05, 0.2, 0.13), vec3(0.6, 0.42, 0.12), grid(x.add(y), 0.22, 0.05, wx)), rim.mul(0.85));
    }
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
    const ironTone = mix(mix(vec3(0.035, 0.03, 0.028), vec3(0.16, 0.06, 0.03), step(0.45, house2)), vec3(0.5, 0.49, 0.45), step(0.82, house2));
    let hollowGlow = vec3(0);
    if (lived) {
      alb = mix(alb, ironTone, iron.mul(open));
      // the set-in balcony or the parking behind the wall, and what closes it off in the plane of the wall
      const inBox = open.mul(box), H = hollow({ city, on: inBox, x: x.sub(x0), y: y.sub(sill), w: x1.sub(x0), h: head.sub(sill), dir, N, T, key, park, tint, flush: step(0.1, fract(bld.y)), lampOn: step(hash(key.add(3.0)), city.uLitFrac).mul(step(0.0, seed)), wx });
      alb = mix(alb, H.xyz, inBox);
      hollowGlow = vec3(1.0, 0.7, 0.4).mul(H.w).mul(inBox).mul(city.uNight);
      const flush = step(0.1, fract(bld.y)).mul(bal), full = step(0.4, house), gate = park.mul(step(abs(fract(bay.mul(0.25)).sub(0.25)), 0.1));
      const walled = py(y, 0.0, 0.92).mul(step(0.62, house2)).mul(flush);
      const cage = max(max(grid(x, 0.12, 0.016, wx), grid(y.add(0.1), 0.55, 0.026, wy)), py(y, 0.98, 1.05)).mul(mix(py(y, 0.0, 1.05), float(1), full)).mul(flush);
      const folding = max(max(grid(x, 0.16, 0.03, wx), grid(x.add(y), 0.32, 0.016, wx)), grid(x.sub(y).add(30.0), 0.32, 0.016, wx)).mul(gate);
      alb = mix(alb, ironTone, max(cage, folding).mul(inBox));
      alb = mix(alb, pale.mul(0.82).mul(streak.g.mul(0.5).add(0.62)), walled.mul(inBox));
      hollowGlow = hollowGlow.mul(max(max(cage, folding), walled).oneMinus());
    }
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
    // (no two panes hang quite true, which is what makes a glass front read as glass)
    const askew = L.curtain ? vec2(hash(key.add(71.0)), hash(key.add(72.0))).sub(0.5).mul(vec2(0.14, 0.09)).add(sin(vec2(gx.mul(2.1), gy.mul(1.7)).add(seed.mul(9.0))).mul(0.014)) : vec2(0);
    const along = dot(view, T).add(askew.x), up = view.y.add(askew.y).add(L.curtain ? 0.0 : sin(along.mul(9.0).add(seed.mul(40.0))).mul(0.05));
    let outside = mix(city.uSky.mul(vec3(0.2, 0.19, 0.18)), city.uSky, smoothstep(0.02, 0.2, up));
    if (L.curtain) {
      // the town across the street with its rows of windows, and clouds above it
      const lot = along.mul(7.0).add(seed.mul(31.0)), plot = floor(lot), roofAt = hash(plot.add(300.0)).mul(0.2).add(0.05), lights = grid(along, 0.022, 0.012, wx.mul(0.02)).mul(grid(up, 0.03, 0.016, wy.mul(0.02)));
      const front = mix(vec3(0.5, 0.45, 0.38), vec3(0.36, 0.38, 0.4), hash(plot.add(17.0))).mul(lights.mul(-0.55).add(0.9)).mul(hash(plot.add(41.0)).mul(0.5).add(0.45));
      const cloud = smoothstep(0.45, 0.75, texture(smoothNoise(), vec2(along.mul(0.33).add(seed), up.mul(0.5))).r);
      outside = mix(front.mul(city.uSky), mix(city.uSky.mul(mix(float(1.05), float(0.62), smoothstep(0.1, 0.9, up))), city.uSky.add(0.22), cloud.mul(0.7).mul(city.uDay)), smoothstep(roofAt.sub(0.004), roofAt.add(0.004), up));
    }
    const hue = L.curtain ? mix(mix(vec3(0.62, 0.84, 1.0), vec3(0.62, 0.95, 0.86), step(0.45, house)), vec3(1.0, 0.82, 0.62), step(0.8, house)) : vec3(1);
    const fres = pow(dir.z.oneMinus().clamp(0.0, 1.0), 4.0).mul(0.75).add(L.curtain ? 0.4 : 0.1).min(0.95);
    const mirrored = outside.mul(L.curtain ? tint.mul(hue) : vec3(0.95));
    let glow = mix(inner, mirrored, fres).mul(whole).add(vec3(0.008).mul(glass));
    if (L.curtain) glow = glow.add(mirrored.mul(fres).mul(0.7).mul(inRows).mul(hasWin).mul(open.oneMinus()).mul(dmg.oneMinus()));

    if (lived) glow = glow.add(hollowGlow);

    const mat = new THREE.MeshPhongNodeMaterial();
    mat.colorNode = alb.mul(weatherDim(city, wuvLocal(city), 0.14));
    mat.emissiveNode = glow;
    const wallSpec = arm ? arm.g.oneMinus().mul(0.16).add(0.02) : float(0.03);
    mat.specularNode = vec3(mix(wallSpec, float(0.1), whole));
    mat.shininessNode = mix(arm ? arm.g.oneMinus().mul(42.0).add(12.0) : float(18.0), float(1100.0), whole);
    if (scan.normalMap) mat.normalNode = normalMap(texture(scan.normalMap, wallUV), vec2(1.1).mul(open.oneMinus()));
    return mat;
  }

  /** Fifty monsoons: black algae running down from slabs, sills and the parapet, damp at the foot, flaking paint, bare cement. */
  _weathered(alb, { lived, U, vm, BW, x, y, x0, x1, sill, rows, seed, N, house, near, tint, street, soft }) {
    const m = U.mul(BW), runs = texture(smoothNoise(), vec2(m.div(2.3).add(seed.mul(31.0)), vm.div(17.0).add(seed))), big = texture(smoothNoise(), vec2(m.div(15.0).add(seed.mul(7.0)), vm.div(12.0).add(seed.mul(3.0))));
    const age = house.mul(0.75).add(0.35).mul(soft ? 0.55 : 1.0);
    if (lived) {
      // some sides were never painted, and paint comes off in sheets
      const bare = step(hash(floor(abs(seed).mul(9973.0)).add(floor(N.x.mul(2.0).add(2.5)).mul(7.0)).add(floor(N.z.mul(2.0).add(2.5)).mul(53.0))), 0.2);
      const flake = smoothstep(0.0, 0.025, big.g.mul(0.6).add(runs.b.mul(0.4)).sub(mix(float(0.72), float(0.57), house)));
      const cement = vec3(0.34, 0.325, 0.295).mul(dot(alb, vec3(0.33)).div(dot(tint, vec3(0.33)).max(0.05)).mul(0.5).add(0.6));
      alb = mix(alb, cement.mul(runs.r.mul(0.5).add(0.75)), max(bare, flake).mul(0.9));
    }
    const top = rows.mul(FLOOR_H).add(0.9).sub(vm).max(0.0).mul(-0.45).exp(), slab = smoothstep(1.2, 3.1, y), foot = vm.max(0.0).mul(-1.1).exp().mul(street);
    const drip = lived ? step(x0, x).mul(step(x, x1)).mul(step(y, sill)).mul(0.1) : float(0);
    const wet = smoothstep(0.5, 0.78, runs.g.mul(0.62).add(big.r.mul(0.38)).add(top.mul(0.34)).add(slab.mul(0.07)).add(foot.mul(0.3)).add(drip).add(age.sub(0.75).mul(0.14)));
    return alb.mul(mix(vec3(1.0), mix(vec3(0.27, 0.27, 0.25), vec3(0.24, 0.29, 0.18), foot), wet.mul(age.mul(0.5).add(0.45)).mul(0.85))).mul(big.b.sub(0.5).mul(0.22).add(1.0));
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

/** Bars of width w every `step` metres, box-filtered over a pixel of size `pix`, so they fade into a tone instead of flickering. */
const grid = (v, every, w, pix) => {
  const d = abs(fract(v.div(every)).sub(0.5)).mul(every);
  return mix(float(w * 0.5).add(pix.mul(0.5)).sub(d).div(pix.max(1e-4)).clamp(0.0, 1.0), float(w / every), smoothstep(0.35, 0.8, pix.div(every)));
};

/**
 * What is seen through an open bay: the view ray is followed into a box behind the wall, either a balcony (back wall with a
 * door and a barred window) or the parking under the flats (columns, a parked car). Returns albedo and, in w, lamp light.
 */
const hollow = Fn(({ city, on, x, y, w, h, dir, N, T, key, park, tint, flush, lampOn, wx }) => {
  const out = vec4(0.1, 0.1, 0.1, 0).toVar();
  If(on.greaterThan(0.004), () => {
    const deep = mix(mix(float(LOGGIA.depth[0]), float(LOGGIA.depth[1]), flush), float(LOGGIA.depth[2]), park), s = step(0.0, dir.xy), g = s.mul(2.0).sub(1.0).mul(max(abs(dir.xy), vec2(1e-4)));
    const tx = w.mul(s.x).sub(x).div(g.x), ty = h.mul(s.y).sub(y).div(g.y), tz = deep.div(dir.z), t = min(tx, min(ty, tz)).toVar();
    const q = vec3(x, y, 0).add(dir.mul(t)).toVar(), back = step(tz, min(tx, ty)).toVar(), flat = step(ty, min(tx, tz)).mul(back.oneMinus()).toVar(), ground = flat.mul(s.y.oneMinus());
    const within = (p, a, b, c, d) => step(a, p.x).mul(step(p.x, b)).mul(step(c, p.y)).mul(step(p.y, d));
    const paint = mix(tint.mul(0.6).add(0.22), vec3(0.4, 0.39, 0.36), park).mul(0.92).toVar();
    const tile = step(0.03, fract(q.x.mul(3.3))).mul(step(0.03, fract(q.z.mul(3.3)))).mul(0.2).add(0.8);
    const c = mix(paint, mix(vec3(0.36, 0.33, 0.29).mul(tile), vec3(0.2, 0.195, 0.185), park), ground).toVar(), lamp = float(0).toVar();

    // ---- balcony: a door and a window in the back wall, each with its frame
    const swap = step(0.5, hash(key.add(90.0))), bx = mix(q.x, w.sub(q.x), swap), home = back.mul(park.oneMinus());
    const doorway = within(vec2(bx, q.y), w.mul(0.08), w.mul(0.08).add(0.85), 0.0, 2.05).mul(home), leafIn = within(vec2(bx, q.y), w.mul(0.08).add(0.06), w.mul(0.08).add(0.79), 0.0, 1.99).mul(home), ajar = step(0.6, hash(key.add(91.0)));
    const w0 = w.mul(0.5), w1 = w.mul(0.93), frame = within(vec2(bx, q.y), w0.sub(0.06), w1.add(0.06), 0.82, 2.11).mul(home), light = within(vec2(bx, q.y), w0, w1, 0.88, 2.05).mul(home);
    c.assign(mix(c, vec3(0.62, 0.6, 0.55), max(doorway, frame).mul(0.8)));
    c.assign(mix(c, mix(vec3(0.17, 0.085, 0.045), vec3(0.03), ajar), leafIn));
    const bars = max(grid(q.x, 0.11, 0.014, wx), grid(q.y, 0.4, 0.02, wx));
    const cloth = mix(vec3(0.5, 0.42, 0.3), vec3(hash(key.add(92.0)), hash(key.add(93.0)), hash(key.add(94.0))), 0.6).mul(sin(q.x.mul(42.0)).mul(0.2).add(0.8)).mul(0.32);
    c.assign(mix(c, mix(mix(cloth, vec3(0.03, 0.035, 0.04), step(0.5, hash(key.add(95.0)))), vec3(0.05), bars), light));
    lamp.assign(max(light.mul(bars.oneMinus()).mul(0.75), leafIn.mul(ajar).mul(0.6)).mul(lampOn).add(lampOn.mul(0.07)).mul(park.oneMinus()));

    // ---- parking: columns half way in, and a car nosing out in most of the bays
    const zf = float(1.5), hp = vec2(x, y).add(dir.xy.mul(zf.div(dir.z))).toVar(), cx = abs(hp.x.sub(w.mul(0.5))), has = step(0.35, hash(key.add(96.0))).mul(step(zf.div(dir.z), t)).mul(park);
    const body = step(cx, smoothstep(0.2, 0.34, hp.y).mul(0.86)).mul(step(0.2, hp.y)).mul(step(hp.y, 0.9)), cabin = step(cx, float(0.74).sub(hp.y.sub(0.9).mul(0.36))).mul(step(0.9, hp.y)).mul(step(hp.y, 1.42));
    const glass = step(cx, float(0.66).sub(hp.y.sub(0.9).mul(0.36))).mul(step(0.95, hp.y)).mul(step(hp.y, 1.36)), eyes = step(0.5, cx).mul(step(cx, 0.78)).mul(step(0.6, hp.y)).mul(step(hp.y, 0.74)), grill = step(cx, 0.42).mul(step(0.42, hp.y)).mul(step(hp.y, 0.66));
    const coat = mix(vec3(0.55), mix(vec3(0.3, 0.03, 0.03), vec3(0.05, 0.07, 0.12), step(0.5, hash(key.add(97.0)))), step(0.55, hash(key.add(98.0)))).mul(hp.y.mul(0.5).add(0.55));
    const car = max(body, cabin).mul(has).toVar();
    c.assign(mix(c, mix(mix(mix(coat, vec3(0.02, 0.025, 0.03), glass), vec3(0.75), eyes), vec3(0.03), grill), car));
    const z = mix(q.z, zf, car);

    // ---- light: the sky reaches in from the front, the sun only where its ray gets past the edges
    const sn = dot(city.uSunDir, N), run = z.div(sn.max(0.02)), ex = mix(q.x, hp.x, car).add(dot(city.uSunDir, T).mul(run)), ey = mix(q.y, hp.y, car).add(city.uSunDir.y.mul(run));
    const sun = smoothstep(-0.03, 0.03, ex).mul(smoothstep(-0.03, 0.03, w.sub(ex))).mul(smoothstep(-0.03, 0.03, h.sub(ey))).mul(step(0.02, sn));
    const nook = min(min(q.x, w.sub(q.x)), min(q.y, h.sub(q.y))).mul(3.5).clamp(0.0, 1.0).mul(0.3).add(0.7);
    const sky = z.div(mix(float(2.6), float(3.2), park)).negate().exp().mul(mix(nook, float(1), max(flat, car).mul(0.6)));
    out.assign(vec4(c.mul(mix(sky.mul(mix(float(1), float(0.5), step(0.02, sn).mul(city.uDay))), float(1.02), sun)), lamp));
  });
  return out;
});

/** Whole storeys that fit between the first floor line and the roof. */
function rowsOf(top, vBase) { return Math.max(0, Math.floor((top - vBase) / FLOOR_H + 0.12)); }
