// Every building footprint from OpenStreetMap as real geometry: facade walls in one of several
// styles (one merged mesh per style), an optional ground-floor shop band, a parapet rim and a
// roof that shows the satellite photo from afar and a synthesised slab up close.
// Each building keeps its vertex ranges so it can be picked, recoloured, resized, damaged,
// flood-stained or demolished individually.
//
// Fields added for other modules: b.kind ('shed'|'house'|'apartment'|'commercial'|'tower'|'civic'),
// b.style (index into STYLES), b.roof ('flat'), b.roofY (walkable roof level), setStain(b, metres).
// Events: 'damage', 'collapse', 'repair', 'height', 'power'.
import * as THREE from 'three/webgpu';
import { texture, uv, attribute, vec2, vec3, float, mix, floor, hash, step, smoothstep, positionLocal, normalView, positionViewDirection, dot, pow, abs, max } from 'three/tsl';
import earcut from 'earcut';
import { pbr, canvasTexture } from './lib/textures.js';
import { weatherDim, wuvLocal } from './lib/surface.js';

const FLOOR_H = 3.1;          // storey height
const SHOP_H = 3.5;           // ground-floor shop band
const BAY = 3.3;              // one window bay
const PARAPET = 0.9;
const CELL = 50;              // spatial index cell size (m)

function rnd(x, z, k = 0) {
  const s = Math.sin(x * 12.9898 + z * 78.233 + k * 37.719) * 43758.5453;
  return s - Math.floor(s);
}

// ---- facade textures ---------------------------------------------------------------------
// Each canvas covers 2 bays x 2 floors so neighbouring windows differ. The colour canvas is a
// near-white "paint layer" (the wall material grain and the building tint are multiplied in by
// the shader); the mask canvas is white where there is glass (shine by day, light at night).

function drawFacade(S, kind) {
  const col = document.createElement('canvas'), msk = document.createElement('canvas');
  col.width = col.height = msk.width = msk.height = S;
  const g = col.getContext('2d'), m = msk.getContext('2d');
  const R = (a, b) => a + Math.random() * (b - a);
  g.fillStyle = kind === 'glass' ? '#9fb2c2' : '#efefec';
  g.fillRect(0, 0, S, S);
  m.fillStyle = '#000'; m.fillRect(0, 0, S, S);
  const cw = S / 2, ch = S / 2;
  const glass = (x, y, w, h, tone = 0) => {
    const gr = g.createLinearGradient(0, y, 0, y + h);
    gr.addColorStop(0, tone ? '#6f8ca6' : '#31404f'); gr.addColorStop(1, tone ? '#3d5368' : '#151c24');
    g.fillStyle = gr; g.fillRect(x, y, w, h);
    m.fillStyle = '#fff'; m.fillRect(x, y, w, h);
  };
  const drip = (x, y, w, len, a = 0.16) => {
    const gr = g.createLinearGradient(0, y, 0, y + len);
    gr.addColorStop(0, `rgba(60,50,40,${a})`); gr.addColorStop(1, 'rgba(60,50,40,0)');
    g.fillStyle = gr; g.fillRect(x, y, w, len);
  };
  for (let fy = 0; fy < 2; fy++) for (let bx = 0; bx < 2; bx++) {
    const x0 = bx * cw, y0 = fy * ch;
    if (kind === 'glass') {
      glass(x0 + 3, y0 + 3, cw - 6, ch - 6, 1);
      g.fillStyle = '#c9d2d8'; g.fillRect(x0, y0, cw, 4); g.fillRect(x0, y0, 4, ch);     // mullions
      g.fillStyle = 'rgba(255,255,255,0.10)'; g.fillRect(x0 + 6, y0 + ch * 0.55, cw - 12, ch * 0.1);
      continue;
    }
    // floor slab edge and a little grime under it
    g.fillStyle = '#cfcfca'; g.fillRect(x0, y0 + ch - 9, cw, 9);
    drip(x0, y0, cw, 26, 0.10);
    if (kind === 'strip') {
      glass(x0, y0 + ch * 0.22, cw, ch * 0.46);
      g.fillStyle = '#9aa3aa'; g.fillRect(x0 + cw / 2 - 2, y0 + ch * 0.22, 4, ch * 0.46);
      g.fillStyle = '#d9d9d4'; g.fillRect(x0, y0 + ch * 0.68, cw, 5);
      drip(x0 + R(10, cw - 40), y0 + ch * 0.7, R(10, 26), 40, 0.12);
      continue;
    }
    if (kind === 'tin') {
      if (fy === 1 && bx === 0) { g.fillStyle = '#2a2622'; g.fillRect(x0 + cw * 0.3, y0 + ch * 0.35, cw * 0.4, ch * 0.56); }
      else if (Math.random() < 0.5) glass(x0 + cw * 0.35, y0 + ch * 0.3, cw * 0.3, ch * 0.25);
      continue;
    }
    const balcony = kind === 'plaster' ? (bx + fy) % 2 === 0 : kind === 'old' ? false : bx === 1;
    if (balcony) {
      // recessed veranda: dark opening with a door, slab below, railing in front
      g.fillStyle = '#3b3a38'; g.fillRect(x0 + cw * 0.12, y0 + ch * 0.2, cw * 0.76, ch * 0.62);
      glass(x0 + cw * 0.2, y0 + ch * 0.27, cw * 0.26, ch * 0.5);
      g.fillStyle = '#5a4634'; g.fillRect(x0 + cw * 0.56, y0 + ch * 0.26, cw * 0.2, ch * 0.56);          // door
      g.fillStyle = '#e4e4df'; g.fillRect(x0 + cw * 0.08, y0 + ch * 0.8, cw * 0.84, 8);                   // slab
      g.fillStyle = 'rgba(0,0,0,0.28)'; g.fillRect(x0 + cw * 0.08, y0 + ch * 0.8 + 8, cw * 0.84, 7);       // its shadow
      g.strokeStyle = '#8d8f90'; g.lineWidth = 2;
      for (let k = 0; k <= 9; k++) { const x = x0 + cw * 0.1 + (cw * 0.8 * k) / 9; g.beginPath(); g.moveTo(x, y0 + ch * 0.56); g.lineTo(x, y0 + ch * 0.8); g.stroke(); }
      g.beginPath(); g.moveTo(x0 + cw * 0.1, y0 + ch * 0.56); g.lineTo(x0 + cw * 0.9, y0 + ch * 0.56); g.stroke();
      if (Math.random() < 0.6) { g.fillStyle = ['#b8413a', '#3f6fb0', '#d9b23c', '#4f8f5a'][(Math.random() * 4) | 0]; g.fillRect(x0 + cw * R(0.2, 0.6), y0 + ch * 0.58, cw * 0.14, ch * 0.16); }   // laundry
    } else {
      const wx = x0 + cw * 0.24, wy = y0 + ch * 0.24, ww = cw * 0.52, wh = ch * 0.44;
      g.fillStyle = '#d2d2cc'; g.fillRect(wx - 5, wy - 5, ww + 10, wh + 10);                                // frame
      glass(wx, wy, ww, wh);
      g.fillStyle = '#b9bcbd'; g.fillRect(wx + ww / 2 - 2, wy, 4, wh);
      g.strokeStyle = 'rgba(200,205,208,0.55)'; g.lineWidth = 1.5;                                           // grille
      for (let k = 1; k < 5; k++) { g.beginPath(); g.moveTo(wx, wy + (wh * k) / 5); g.lineTo(wx + ww, wy + (wh * k) / 5); g.stroke(); }
      g.fillStyle = '#dededa'; g.fillRect(wx - 9, wy + wh + 5, ww + 18, 6);                                  // sill
      drip(wx + R(0, ww * 0.6), wy + wh + 11, R(8, 20), R(30, 60), kind === 'old' ? 0.3 : 0.15);
      if (Math.random() < 0.45) { g.fillStyle = '#c8c8c4'; g.fillRect(wx + ww * 0.6, wy + wh + 14, ww * 0.34, ch * 0.1); g.fillStyle = '#8f9396'; g.fillRect(wx + ww * 0.64, wy + wh + 17, ww * 0.26, ch * 0.06); }  // AC unit
    }
    if (bx === 0 && kind !== 'strip') { g.fillStyle = 'rgba(70,70,70,0.5)'; g.fillRect(x0 + 5, y0, 4, ch); }   // drain pipe
    if (kind === 'old') { for (let k = 0; k < 5; k++) drip(x0 + R(0, cw), y0 + R(0, ch * 0.5), R(14, 40), R(40, 110), 0.2); }
  }
  // overall weathering
  for (let i = 0; i < 700; i++) { g.fillStyle = `rgba(${R(60, 120) | 0},${R(55, 100) | 0},${R(45, 80) | 0},${R(0.02, 0.07)})`; g.fillRect(R(0, S), R(0, S), R(2, 14), R(2, 22)); }
  const map = new THREE.CanvasTexture(col);
  map.colorSpace = THREE.SRGBColorSpace; map.wrapS = map.wrapT = THREE.RepeatWrapping; map.anisotropy = 4;
  const mask = new THREE.CanvasTexture(msk);
  mask.wrapS = mask.wrapT = THREE.RepeatWrapping; mask.anisotropy = 2;
  return { map, mask };
}

function drawShop(S) {
  const col = document.createElement('canvas'), msk = document.createElement('canvas');
  col.width = col.height = msk.width = msk.height = S;
  const g = col.getContext('2d'), m = msk.getContext('2d');
  g.fillStyle = '#e9e7e2'; g.fillRect(0, 0, S, S);
  m.fillStyle = '#000'; m.fillRect(0, 0, S, S);
  const cw = S / 2;
  // sign band along the top (real name signs are added on top of it by the signs module)
  g.fillStyle = '#f4f2ee'; g.fillRect(0, 0, S, S * 0.2);
  g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(0, S * 0.2, S, 6);
  // bay 1: closed roller shutter
  for (let y = S * 0.22; y < S * 0.97; y += 9) { g.fillStyle = (Math.round(y / 9) & 1) ? '#dcdad5' : '#bfbdb8'; g.fillRect(8, y, cw - 16, 9); }
  g.fillStyle = '#8c8c8a'; g.fillRect(8, S * 0.93, cw - 16, 8);
  // bay 2: open shop front with goods and a lit interior
  const gr = g.createLinearGradient(0, S * 0.22, 0, S);
  gr.addColorStop(0, '#3a332b'); gr.addColorStop(1, '#17140f');
  g.fillStyle = gr; g.fillRect(cw + 8, S * 0.22, cw - 16, S * 0.75);
  m.fillStyle = '#fff'; m.fillRect(cw + 8, S * 0.22, cw - 16, S * 0.6);
  const cols = ['#c94b3a', '#e0b23a', '#3f77c2', '#58a05f', '#e8e2d2', '#b56fc0'];
  for (let i = 0; i < 46; i++) { g.fillStyle = cols[(Math.random() * cols.length) | 0]; g.fillRect(cw + 14 + Math.random() * (cw - 44), S * (0.3 + Math.random() * 0.55), 8 + Math.random() * 16, 8 + Math.random() * 14); }
  g.fillStyle = '#6d6a66'; g.fillRect(cw - 5, S * 0.2, 10, S * 0.8); g.fillRect(0, S * 0.2, 8, S * 0.8);          // piers
  g.fillStyle = '#9b958c'; g.fillRect(0, S * 0.97, S, S * 0.03);                                                     // plinth
  const map = new THREE.CanvasTexture(col);
  map.colorSpace = THREE.SRGBColorSpace; map.wrapS = map.wrapT = THREE.RepeatWrapping; map.anisotropy = 4;
  const mask = new THREE.CanvasTexture(msk);
  mask.wrapS = mask.wrapT = THREE.RepeatWrapping;
  return { map, mask };
}

// name, canvas kind, wall scan, scan repeat per uv unit, scan gain (brings the scan to ~white), glass shine
const STYLES = [
  { name: 'plaster apartment', draw: 'plaster', scan: 'painted_plaster_wall', rep: 2.0, gain: 1.35, shine: 0.5 },
  { name: 'brick apartment', draw: 'brick', scan: 'brick_wall_001', rep: 2.4, gain: 1.75, shine: 0.45 },
  { name: 'commercial block', draw: 'strip', scan: 'concrete_tile_facade', rep: 1.6, gain: 1.5, shine: 0.7 },
  { name: 'glass tower', draw: 'glass', scan: 'metal_plate', rep: 1.0, gain: 1.15, shine: 1.0 },
  { name: 'old low-rise', draw: 'old', scan: 'damaged_plaster', rep: 1.7, gain: 1.6, shine: 0.3 },
  { name: 'tin shed', draw: 'tin', scan: 'corrugated_iron_02', rep: 2.2, gain: 1.5, shine: 0.25 },
];
const SHOP = STYLES.length;          // index of the shop-band mesh

// wall paint by region: realistic, slightly dusty tones
const PALETTE_SA = [0xe9e4d8, 0xf1e6c8, 0xe8d6a8, 0xe7c9c0, 0xcfe0d0, 0xd9d9d6, 0xc9d6e2, 0xf0efe9, 0xd8c7ae, 0xbfc5c9];
const PALETTE_ANY = [0xe6e2da, 0xd9d4c8, 0xcfc9bd, 0xe9e6e0, 0xc8c2b6, 0xbdb7ad, 0xd6cfc2, 0xb9b3aa];
const BRICK = [0xe2c4b6, 0xd9b8a8, 0xe8cfc2, 0xd2b3a4];      // the brick scan already carries the red
const SHOP_TINTS = [0xd9d6cf, 0x8fb0d6, 0xd6b25a, 0x9fc79a, 0xd98f84, 0xc9c9c9, 0x7fa3a8, 0xe0d2b0];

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

    // geometry buckets: one per facade style, plus the shop band; parapets, 3D pitched/domed roof caps, and flat roofs
    const mk = () => ({ p: [], n: [], uv: [], c: [], seed: [], fx: [], i: [] });
    const W = [...STYLES.map(mk), mk()];
    const par = { p: [], n: [], c: [], i: [] };
    const cap = { p: [], n: [], c: [], i: [] };
    const rp = [], ruv = [], rc = [], rm = [], ravg = [], rdm = [], ri = [];
    const col = [0, 0, 0], tmpC = new THREE.Color();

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

      // ---- colours: preserve real OSM colour and real satellite chroma ----
      const samples = [];
      for (let k = 0; k < 5; k++) {
        const i = (k * Math.max(1, Math.floor(n / 4))) % n;
        const t = k === 0 ? 1 : 0.45;
        city.photoColor(src.cx + (ring[i * 2] - src.cx) * (1 - t) * 0.8, src.cz + (ring[i * 2 + 1] - src.cz) * (1 - t) * 0.8, col);
        samples.push([col[0], col[1], col[2], col[0] + col[1] + col[2]]);
      }
      samples.sort((p, q) => q[3] - p[3]);
      const avg = new THREE.Color().setRGB((samples[0][0] + samples[1][0] + samples[2][0]) / 3, (samples[0][1] + samples[1][1] + samples[2][1]) / 3, (samples[0][2] + samples[1][2] + samples[2][2]) / 3, THREE.SRGBColorSpace);
      avg.lerp(tmpC.setRGB(0.5, 0.49, 0.47), 0.16);         // keep real satellite rooftop color (red/blue tin, terracotta, white concrete)
      let wall = null;
      if (src.colour) { try { wall = new THREE.Color(src.colour); } catch { wall = null; } }
      if (!wall) {
        wall = style === 1 ? new THREE.Color(BRICK[(r3 * BRICK.length) | 0]).lerp(avg, 0.25)
          : style === 5 ? avg.clone().lerp(tmpC.set(0x9aa0a3), 0.35)
            : style === 3 ? new THREE.Color(0.84, 0.91, 0.98)
              : palette[(r3 * palette.length) | 0].clone().lerp(avg, 0.48);
        wall.offsetHSL(0, 0, (r1 - 0.5) * 0.05);
      }

      const b = {
        id: this.list.length, ring, holes: src.holes, cx: src.cx, cz: src.cz, area: a,
        h, h0: h, base, top, roofY: top, roof: 'flat', estimated, floors, kind, style, hasShop,
        wall, wall0: wall.clone(), roofTint: new THREE.Color(1, 1, 1), custom: false, avg,
        wStart: W[style].p.length / 3, wCount: 0, sStart: W[SHOP].p.length / 3, sCount: 0,
        pStart: par.p.length / 3, pCount: 0, rStart: rp.length / 3, rCount: 0,
        strength: kind === 'shed' ? 28 + r2 * 12 : kind === 'house' ? 40 + r2 * 15 : kind === 'tower' || kind === 'civic' ? 75 + r2 * 25 : 60 + r2 * 25,
        damage: 0, state: 'intact', flood: 0, stain: 0, seed: r1, poi: null, power: true,
        minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity,
      };

      // ---- walls ---------------------------------------------------------------------------------
      const shopTint = tmpC.set(SHOP_TINTS[(r2 * SHOP_TINTS.length) | 0]).clone();
      const quad = (B, ax, az, bx, bz, y0, y1, nx, nz, u0, u1, v0, v1, c, flip) => {
        const s = B.p.length / 3;
        B.p.push(ax, y0, az, bx, y0, bz, bx, y1, bz, ax, y1, az);
        B.n.push(nx, 0, nz, nx, 0, nz, nx, 0, nz, nx, 0, nz);
        if (B.uv) B.uv.push(u0, v0, u1, v0, u1, v1, u0, v1);
        for (let k = 0; k < 4; k++) { B.c.push(c.r, c.g, c.b); if (B.seed) { B.seed.push(r1); B.fx.push(0, -1e4); } }
        if (flip) B.i.push(s, s + 2, s + 1, s, s + 3, s + 2); else B.i.push(s, s + 1, s + 2, s, s + 2, s + 3);
      };
      const y0w = hasShop ? base + 0.4 + SHOP_H : partBase;       // where the upper facade starts
      const vBase = hasShop ? base + 0.4 + SHOP_H : partBase + 0.4;   // floor lines start here
      const parC = wall.clone().multiplyScalar(0.9);
      const addWalls = (rg, isHole) => {
        const m = rg.length / 2;
        let a2 = 0;
        for (let i = 0, j = m - 1; i < m; j = i++) a2 += rg[j * 2] * rg[i * 2 + 1] - rg[i * 2] * rg[j * 2 + 1];
        const leftIsSolid = (a2 < 0) !== isHole;      // solid on the left of travel => outward is to the right
        let u = 0;
        for (let i = 0; i < m; i++) {
          const j = (i + 1) % m;
          const ax = rg[i * 2], az = rg[i * 2 + 1], bx = rg[j * 2], bz = rg[j * 2 + 1];
          const dx = bx - ax, dz = bz - az, len = Math.hypot(dx, dz);
          if (len < 0.05) continue;
          let nx = -dz / len, nz = dx / len;
          if (!leftIsSolid) { nx = -nx; nz = -nz; }
          const u0 = u / (BAY * 2), u1 = (u + len) / (BAY * 2);
          quad(W[style], ax, az, bx, bz, y0w, top, nx, nz, u0, u1, (y0w - vBase) / (FLOOR_H * 2), (top - vBase) / (FLOOR_H * 2), wall, !leftIsSolid);
          if (hasShop && !isHole) quad(W[SHOP], ax, az, bx, bz, base, base + 0.4 + SHOP_H, nx, nz, u0 * 0.8, u1 * 0.8, 0, 1, shopTint, !leftIsSolid);
          if (!isHole && kind !== 'shed') quad(par, ax, az, bx, bz, top, top + PARAPET, nx, nz, 0, 0, 0, 0, parC, !leftIsSolid);
          u += len;
        }
      };
      addWalls(ring, false);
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
      for (let i = 0; i < flat.length; i += 2) {
        const x = flat[i], z = flat[i + 1];
        rp.push(x, top, z);
        ruv.push((x + half) / (2 * half), 1 - (z + half) / (2 * half));
        rc.push(1, 1, 1); rm.push(0); rdm.push(0); ravg.push(avg.r, avg.g, avg.b);
        if (x < b.minX) b.minX = x; if (x > b.maxX) b.maxX = x; if (z < b.minZ) b.minZ = z; if (z > b.maxZ) b.maxZ = z;
      }
      for (let t = 0; t < tris.length; t += 3) {
        const p = tris[t], q = tris[t + 1], r = tris[t + 2];
        const cross = (flat[q * 2] - flat[p * 2]) * (flat[r * 2 + 1] - flat[p * 2 + 1]) - (flat[q * 2 + 1] - flat[p * 2 + 1]) * (flat[r * 2] - flat[p * 2]);
        if (cross < 0) ri.push(r0 + p, r0 + q, r0 + r); else ri.push(r0 + p, r0 + r, r0 + q);
      }
      b.rCount = rp.length / 3 - b.rStart;

      // ---- 3D architectural roof caps (domes on places of worship, pitched hipped roofs on sheds/houses) ----
      if (!src.holes.length && minH === 0) {
        const bw = b.maxX - b.minX, bd = b.maxZ - b.minZ;
        if (civic?.cls === 'place_of_worship' && bw > 6 && bd > 6) {
          // Architectural hemisphere dome centered on the roof
          const rad = Math.min(bw, bd) * 0.34, segs = 12, rings = 5;
          const dc = avg.clone().lerp(tmpC.setHex(0xd8e2dc), 0.45);
          const s0 = cap.p.length / 3;
          for (let j = 0; j <= rings; j++) {
            const phi = (j / rings) * (Math.PI * 0.5);
            const yr = top + Math.sin(phi) * rad * 0.95, rr = Math.cos(phi) * rad;
            for (let i = 0; i <= segs; i++) {
              const th = (i / segs) * Math.PI * 2;
              const nx = Math.cos(th) * Math.cos(phi), ny = Math.sin(phi), nz = Math.sin(th) * Math.cos(phi);
              cap.p.push(b.cx + Math.cos(th) * rr, yr, b.cz + Math.sin(th) * rr);
              cap.n.push(nx, ny, nz);
              cap.c.push(dc.r, dc.g, dc.b);
            }
          }
          for (let j = 0; j < rings; j++) for (let i = 0; i < segs; i++) {
            const a0 = s0 + j * (segs + 1) + i, a1 = a0 + 1, b0 = a0 + segs + 1, b1 = b0 + 1;
            cap.i.push(a0, b0, a1, a1, b0, b1);
          }
          b.roof = 'dome';
        } else if ((kind === 'shed' || (kind === 'house' && !southAsia && r2 < 0.65)) && n <= 8 && bw < 22 && bd < 22) {
          // Pitched hipped roof rising to a central ridge/apex in the building's real satellite roof tone
          const pitchH = Math.min(3.2, Math.min(bw, bd) * 0.24);
          const rcCol = avg.clone().multiplyScalar(1.05);
          for (let i = 0; i < n; i++) {
            const j = (i + 1) % n;
            const ax = ring[i * 2], az = ring[i * 2 + 1], bx = ring[j * 2], bz = ring[j * 2 + 1];
            const ux = bx - ax, uz = bz - az, vx = b.cx - ax, vy = pitchH, vz = b.cz - az;
            let nx = -uz * vy, ny = uz * vx - ux * vz, nz = ux * vy;
            if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
            const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
            const s0 = cap.p.length / 3;
            cap.p.push(ax, top, az, bx, top, bz, b.cx, top + pitchH, b.cz);
            cap.n.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
            cap.c.push(rcCol.r, rcCol.g, rcCol.b, rcCol.r, rcCol.g, rcCol.b, rcCol.r, rcCol.g, rcCol.b);
            const cross = (bx - ax) * (b.cz - az) - (bz - az) * (b.cx - ax);
            if (cross < 0) cap.i.push(s0, s0 + 1, s0 + 2); else cap.i.push(s0, s0 + 2, s0 + 1);
          }
          b.roof = 'pitched';
        }
      }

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

    // ---- GPU objects ---------------------------------------------------------------------------
    const S = tier === 'high' || tier === 'ultra' ? 1024 : 512;
    const dmgScan = pbr('plaster_brick_01', { normal: false });
    this.tex = [];
    this.wallMeshes = W.map((B, k) => {
      if (!B.p.length) return null;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(B.p, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(B.n, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(B.uv, 2));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(B.c, 3));
      geo.setAttribute('seed', new THREE.Float32BufferAttribute(B.seed, 1));
      geo.setAttribute('fx', new THREE.Float32BufferAttribute(B.fx, 2));      // x = damage 0..1, y = flood-stain line (local y)
      geo.setIndex(B.i);
      const shop = k === SHOP;
      const st = shop ? { scan: 'painted_metal_shutter', rep: 1.6, gain: 1.25, shine: 0.6 } : STYLES[k];
      const t = shop ? drawShop(S) : drawFacade(S, st.draw);
      this.tex.push(t.map, t.mask);
      const scan = pbr(st.scan, { normal: tier !== 'low', arm: tier !== 'low' });

      const mat = new THREE.MeshPhongNodeMaterial();
      const fx = attribute('fx', 'vec2'), seed = attribute('seed', 'float');
      const dmg = fx.x;
      const glass = texture(t.mask, uv()).r.mul(dmg.oneMinus());
      const scanUV = uv().mul(st.rep);
      const grain = texture(scan.map, scanUV).rgb.mul(st.gain);
      const arm = scan.armMap ? texture(scan.armMap, scanUV) : null;
      let alb = texture(t.map, uv()).rgb.mul(grain).mul(attribute('color', 'vec3'));
      if (arm) alb = alb.mul(arm.r.mul(0.45).add(0.55));
      // storm damage: plaster gone, brick showing, soot; flood: a muddy tide line
      alb = mix(alb, texture(dmgScan.map, uv().mul(1.3)).rgb.mul(0.8), dmg.mul(0.85));
      const stain = smoothstep(fx.y.sub(0.5), fx.y, positionLocal.y).oneMinus();
      alb = mix(alb, alb.mul(vec3(0.5, 0.42, 0.32)), stain.mul(0.75));
      // Fresnel sky reflection on glass + crisp wall micro-relief + PBR roughness/metalness
      const fres = pow(abs(dot(normalView, positionViewDirection)).oneMinus().clamp(0, 1), float(2.4));
      const skyRefl = city.uSky.mul(float(0.65).add(fres.mul(0.95)));
      mat.colorNode = mix(alb, skyRefl, glass.mul(float(0.32).add(fres.mul(0.52)))).mul(weatherDim(city, wuvLocal(city), 0.14));
      const wallSpec = arm ? arm.g.oneMinus().mul(0.18).add(arm.b.mul(0.35)).add(0.03) : float(0.035);
      mat.specularNode = vec3(glass.mul(st.shine * 1.45).add(wallSpec));
      mat.shininessNode = mix(arm ? arm.g.oneMinus().mul(42.0).add(14.0) : float(20.0), float(140.0), glass);
      if (scan.normalMap) {
        mat.normalMap = scan.normalMap;
        mat.normalScale = new THREE.Vector2(1.2, 1.2);
      }
      // night: each window cell is lit or dark by a stable hash; negative seed = power cut
      const cell = floor(uv().mul(2.0));
      const lit = step(hash(cell.x.add(cell.y.mul(57.0)).add(seed.abs().mul(977.0))), shop ? city.uLitFrac.mul(1.5) : city.uLitFrac).mul(step(0.0, seed));
      const warm = mix(vec3(1.0, 0.78, 0.45), vec3(0.85, 0.92, 1.0), hash(cell.y.mul(13.0).add(cell.x).add(seed.abs().mul(31.0))).mul(0.6));
      mat.emissiveNode = glass.mul(lit).mul(warm).mul(city.uNight).mul(1.65);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = !shop;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      city.group.add(mesh);
      return mesh;
    });

    if (par.p.length) {
      const pg = new THREE.BufferGeometry();
      pg.setAttribute('position', new THREE.Float32BufferAttribute(par.p, 3));
      pg.setAttribute('normal', new THREE.Float32BufferAttribute(par.n, 3));
      pg.setAttribute('color', new THREE.Float32BufferAttribute(par.c, 3));
      pg.setIndex(par.i);
      this.parapets = new THREE.Mesh(pg, new THREE.MeshLambertNodeMaterial({ vertexColors: true, side: THREE.DoubleSide }));
      this.parapets.frustumCulled = false;
      city.group.add(this.parapets);
    }

    if (cap.p.length) {
      const cg = new THREE.BufferGeometry();
      cg.setAttribute('position', new THREE.Float32BufferAttribute(cap.p, 3));
      cg.setAttribute('normal', new THREE.Float32BufferAttribute(cap.n, 3));
      cg.setAttribute('color', new THREE.Float32BufferAttribute(cap.c, 3));
      cg.setIndex(cap.i);
      const cmat = new THREE.MeshPhongNodeMaterial({ vertexColors: true, side: THREE.DoubleSide });
      cmat.specularNode = vec3(0.12);
      cmat.shininessNode = float(28.0);
      this.roofCaps = new THREE.Mesh(cg, cmat);
      this.roofCaps.castShadow = true;
      this.roofCaps.receiveShadow = true;
      this.roofCaps.frustumCulled = false;
      city.group.add(this.roofCaps);
    }

    const rg = new THREE.BufferGeometry();
    rg.setAttribute('position', new THREE.Float32BufferAttribute(rp, 3));
    rg.setAttribute('uv', new THREE.Float32BufferAttribute(ruv, 2));
    rg.setAttribute('color', new THREE.Float32BufferAttribute(rc, 3));
    rg.setAttribute('mixv', new THREE.Float32BufferAttribute(rm, 1));
    rg.setAttribute('avg', new THREE.Float32BufferAttribute(ravg, 3));
    rg.setAttribute('rdmg', new THREE.Float32BufferAttribute(rdm, 1));
    rg.setIndex(ri);
    const nrm = new Float32Array(rp.length);
    for (let i = 1; i < nrm.length; i += 3) nrm[i] = 1;
    rg.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    const rmat = new THREE.MeshPhongNodeMaterial();
    // Preserve the REAL satellite roof photo (including ultra-sharp zoom-19 patchTex when available)
    // and layer concrete micro-grain + PBR ARM ambient occlusion onto it instead of erasing it!
    const slab = pbr('dirty_concrete', { normal: false, arm: tier !== 'low' }), rubble = pbr('rubble', { normal: false });
    const camD = positionLocal.sub(city.uCam).length();
    const near = smoothstep(float(220.0), float(580.0), camD).oneMinus();
    const xz = positionLocal.xz;
    let photoRoof = texture(city.photoTex, uv()).rgb;
    if (city.groundSys?.patchTex && city.groundSys?.uPatch) {
      const puv = xz.sub(city.groundSys.uPatch.xy).div(city.groundSys.uPatch.z).add(0.5);
      const rim = max(abs(puv.x.sub(0.5)), abs(puv.y.sub(0.5)));
      const sharp = texture(city.groundSys.patchTex, vec2(puv.x, puv.y.oneMinus())).rgb;
      const sharpW = smoothstep(0.42, 0.5, rim).oneMinus().mul(smoothstep(700.0, 1200.0, camD).oneMinus()).mul(city.groundSys.uPatchOn);
      photoRoof = mix(photoRoof, sharp, sharpW);
    }
    const slabDetail = texture(slab.map, xz.div(3.2)).rgb.mul(2.1).clamp(0.55, 1.45);
    const slabArm = slab.armMap ? texture(slab.armMap, xz.div(3.2)) : null;
    const synth = attribute('avg', 'vec3').mul(slabDetail);
    let roofC = photoRoof.mul(mix(vec3(1.0), slabDetail, near.mul(0.55)));
    roofC = mix(roofC, synth, near.mul(0.22));
    if (slabArm) roofC = roofC.mul(mix(float(1.0), slabArm.r.mul(0.45).add(0.55), near));
    roofC = mix(roofC, vec3(1.0), attribute('mixv', 'float')).mul(attribute('color', 'vec3'));
    roofC = mix(roofC, texture(rubble.map, xz.div(4.5)).rgb.mul(1.25), attribute('rdmg', 'float'));
    rmat.colorNode = roofC.mul(weatherDim(city, vec2(uv().x, uv().y.oneMinus()), 0.22));
    rmat.specularNode = slabArm ? vec3(slabArm.g.oneMinus().mul(0.14).add(0.04)) : vec3(0.06);
    rmat.shininessNode = float(22.0);
    this.roofs = new THREE.Mesh(rg, rmat);
    this.roofs.castShadow = true;
    this.roofs.receiveShadow = true;
    this.roofs.frustumCulled = false;
    city.group.add(this.roofs);

    this.walls = this.wallMeshes.find(Boolean);       // (kept for older callers)
    this.stats = { total: this.list.length, damaged: 0, destroyed: 0, flooded: 0 };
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
      for (const name in mesh.geometry.attributes) {
        if (name === 'normal' || (name === 'uv' && mesh === this.roofs) || name === 'avg') continue;
        const at = mesh.geometry.attributes[name];
        at.clearUpdateRanges?.();
        at.addUpdateRange(d.a * at.itemSize, (d.b - d.a) * at.itemSize);
        at.needsUpdate = true;
      }
    }
    this.dirty.clear();
  }

  /** Rewrites every height-dependent vertex of a building for roof level `top` (+ optional rubble jitter). */
  _reshape(b, jitter = 0) {
    const wm = this.wallMeshes[b.style];
    const wp = wm.geometry.attributes.position.array, wuv = wm.geometry.attributes.uv.array;
    const vBase = b.hasShop ? b.base + 0.4 + SHOP_H : b.base + 0.4;
    const low = b.hasShop ? b.base + 0.4 + SHOP_H : b.base;
    const top = Math.max(b.top, low + 0.2);
    for (let v = b.wStart; v < b.wStart + b.wCount; v += 4) {
      for (const k of [2, 3]) {
        const j = jitter ? (rnd(wp[(v + k) * 3], wp[(v + k) * 3 + 2], 7) - 0.5) * jitter : 0;
        wp[(v + k) * 3 + 1] = Math.max(low + 0.1, top + j);
        wuv[(v + k) * 2 + 1] = (top - vBase) / (FLOOR_H * 2);
      }
    }
    this._mark(wm, b.wStart, b.wCount);
    if (b.sCount) {
      // the shop band stands until the building is nearly gone, then drops with it
      const sm = this.wallMeshes[SHOP], sp = sm.geometry.attributes.position.array;
      const st = Math.min(b.base + 0.4 + SHOP_H, b.top);
      for (let v = b.sStart; v < b.sStart + b.sCount; v += 4) { sp[(v + 2) * 3 + 1] = st; sp[(v + 3) * 3 + 1] = st; }
      this._mark(sm, b.sStart, b.sCount);
    }
    if (b.pCount) {
      const pp = this.parapets.geometry.attributes.position.array;
      const ph = b.damage > 0.45 ? 0 : PARAPET;
      for (let v = b.pStart; v < b.pStart + b.pCount; v += 4) {
        pp[v * 3 + 1] = pp[(v + 1) * 3 + 1] = b.top;
        pp[(v + 2) * 3 + 1] = pp[(v + 3) * 3 + 1] = b.top + ph;
      }
      this._mark(this.parapets, b.pStart, b.pCount);
    }
    const rp = this.roofs.geometry.attributes.position.array;
    for (let v = b.rStart; v < b.rStart + b.rCount; v++) rp[v * 3 + 1] = b.top + (jitter ? (rnd(rp[v * 3], rp[v * 3 + 2], 7) - 0.5) * jitter : 0);
    this._mark(this.roofs, b.rStart, b.rCount);
    if (b.top > this.maxTop) this.maxTop = b.top;
  }

  setHeight(b, h) {
    h = Math.max(0.6, h);
    b.h = h; b.top = b.base + 0.4 + h; b.roofY = b.top;
    b.floors = Math.max(1, Math.round(h / FLOOR_H));
    this._reshape(b);
    this.city.emit('height', { building: b });
  }

  /** Paint a building. `roofSolid` 0 keeps the photo roof, 1 replaces it with flat colour. */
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
    if (roofColor) {
      b.roofTint.copy(roofColor);
      const rc = this.roofs.geometry.attributes.color.array, rm = this.roofs.geometry.attributes.mixv.array;
      for (let v = b.rStart; v < b.rStart + b.rCount; v++) {
        rc[v * 3] = roofColor.r; rc[v * 3 + 1] = roofColor.g; rc[v * 3 + 2] = roofColor.b;
        if (roofSolid !== null) rm[v] = roofSolid;
      }
      this._mark(this.roofs, b.rStart, b.rCount);
    }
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

  dispose() {
    for (const t of this.tex) t.dispose();
  }
}
