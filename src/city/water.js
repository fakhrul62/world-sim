// Shallow-water flood simulation (virtual pipes model) on a grid over the real terrain.
// Buildings are obstacles (leaky where a footprint only partly covers a cell), streets and drains are
// channels, rivers / lakes / canals are reservoirs held at their level. Rain, burst sources, storm surge
// and a raised river level add water; it then flows downhill on its own.
//
// Public API (city.water):
//   depthAt(x, z)                     flood depth in metres (0 in permanent water and under roofs)
//   flowAt(x, z, out = {})            -> { vx, vz, depth } m/s and metres (zeros outside / in permanent water)
//   addSource(x, z, rate) -> source   removeSource(source)   sourceNear(x, z, r)   sources
//   splash(x, z, volume, radius)      dump a volume at once
//   surge(dirX, dirZ, height, seconds) -> surge   wave entering from the map edge on the (dirX, dirZ) side
//   raiseLevel(metres)                hold rivers / lakes / canals this far above normal (0 restores); `level`
//   clear()                           remove all flood water, sources, surges, flotsam and bookkeeping
//   stats { floodedPct, maxDepth, volume, floodedBuildings, floodedRoadsPct, floating }
//   timeScale, drain, mesh, lakes, geo, N, L, perm / solid / roof / d arrays, cellOf(x, z)
import * as THREE from 'three/webgpu';
import {
  attribute, texture, uniform, uv, vec2, vec3, float, positionLocal, transformNormalToView, instanceIndex, hash,
  normalize, dot, mix, smoothstep, pow, max, min, length, sin, step, fract,
} from 'three/tsl';
import { wuvLocal } from './lib/surface.js';
import { smoothNoise } from './lib/textures.js';

const G = 9.81;
const WET = 0.012;          // thinnest film that is drawn (m)
const LIFT = 0.3;           // the flood sheet rides this far above the terrain, clear of road ribbons and markings
const MAX_STEP = 0.42;      // seconds of water time per step (wave speed sqrt(g * 6 m) stays well inside one cell)
const TILE = 17;            // metres per repeat of the ripple texture
const CYCLE = 4;            // seconds between resets of a flow-map layer
const FLOWVIS = 1.6;        // ripples travel a little faster than the water so the direction reads from high up
const ANIM_WRAP = Math.PI * 200;

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const sstep = (t) => { t = clamp01(t); return t * t * (3 - 2 * t); };
/** Rise, hold and ebb of a surge over its life (u = 0..1). */
const surgeEnv = (u) => (u <= 0 || u >= 1 ? 0 : u < 0.2 ? sstep(u / 0.2) : u > 0.65 ? sstep((1 - u) / 0.35) : 1);

/** Adds a range to upload, merged with one that is still waiting (the renderer clears ranges when it uploads). */
function markRange(attr, start, count) {
  const ur = attr.updateRanges;
  if (ur && ur.length) {
    let a = start, b = start + count;
    for (const r of ur) { if (r.start < a) a = r.start; if (r.start + r.count > b) b = r.start + r.count; }
    attr.clearUpdateRanges();
    attr.addUpdateRange(a, b - a);
  } else attr.addUpdateRange(start, count);
  attr.needsUpdate = true;
}

let _ripple = null;
/**
 * 256px tileable water surface: RG = slope of a random wave field (0.5 = flat), B = its height,
 * A = thin bright ridges of a second field (foam streaks).
 */
function rippleTexture() {
  if (_ripple) return _ripple;
  const S = 256, n = S * S;
  let seed = 9173;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const field = (count, kMin, kMax, falloff) => {
    const h = new Float32Array(n), gx = new Float32Array(n), gy = new Float32Array(n);
    const sx = new Float32Array(S), cx = new Float32Array(S), sy = new Float32Array(S), cy = new Float32Array(S);
    for (let w = 0; w < count; w++) {
      // whole numbers of waves per tile, so the texture repeats without a seam
      const len = kMin + Math.pow(rnd(), 1.5) * (kMax - kMin), ang = rnd() * 6.2832;
      const kx = Math.round(Math.cos(ang) * len), ky = Math.round(Math.sin(ang) * len), k = Math.hypot(kx, ky);
      if (k < 1) continue;
      const amp = 1 / Math.pow(k, falloff), ph = rnd() * 6.2832;
      for (let i = 0; i < S; i++) {
        const a = (i / S) * 6.2832 * kx + ph, b = (i / S) * 6.2832 * ky;
        sx[i] = Math.sin(a); cx[i] = Math.cos(a); sy[i] = Math.sin(b); cy[i] = Math.cos(b);
      }
      for (let y = 0; y < S; y++) {
        const sb = sy[y], cb = cy[y], row = y * S;
        for (let x = 0; x < S; x++) {
          const s = sx[x] * cb + cx[x] * sb, c = cx[x] * cb - sx[x] * sb;
          h[row + x] += amp * s; gx[row + x] += amp * kx * c; gy[row + x] += amp * ky * c;
        }
      }
    }
    return { h, gx, gy };
  };
  const a = field(40, 3, 26, 1.1), b = field(14, 2, 9, 0.8);
  let hm = 1e-6, gm = 1e-6, bm = 1e-6;
  for (let i = 0; i < n; i++) { hm = Math.max(hm, Math.abs(a.h[i])); gm = Math.max(gm, Math.abs(a.gx[i]), Math.abs(a.gy[i])); bm = Math.max(bm, Math.abs(b.h[i])); }
  const data = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const hh = a.h[i] / hm * 0.5 + 0.5;
    data[i * 4] = (a.gx[i] / gm * 0.5 + 0.5) * 255;
    data[i * 4 + 1] = (a.gy[i] / gm * 0.5 + 0.5) * 255;
    data[i * 4 + 2] = hh * 255;
    data[i * 4 + 3] = Math.pow(1 - Math.abs(b.h[i]) / bm, 2.4) * (0.7 + 0.3 * hh) * 255;
  }
  _ripple = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
  _ripple.wrapS = _ripple.wrapT = THREE.RepeatWrapping;
  _ripple.magFilter = THREE.LinearFilter; _ripple.minFilter = THREE.LinearMipmapLinearFilter;
  _ripple.generateMipmaps = true;
  _ripple.needsUpdate = true;
  return _ripple;
}

/** Extra rows in the Flood tool (once per page; see app.toolExtras in src/ui/tools.js). */
function registerUI(app) {
  if (!app || app._waterToolUI) return;
  app._waterToolUI = true;
  const o = { h: 2.5, secs: 90 };
  ((app.toolExtras ??= {}).flood ??= []).push((city, ui) => {
    const w = () => app.city?.water ?? city?.water;
    const sides = [['N', 0, -1, 'north'], ['E', 1, 0, 'east'], ['S', 0, 1, 'south'], ['W', -1, 0, 'west']];
    const send = (x, z) => () => w()?.surge(x, z, o.h, o.secs);
    const rows = [
      ui.slider('River and lake level', () => w()?.level ?? 0, 0, 5, 0.1, (v) => '+' + (+v).toFixed(1) + ' m', (v) => w()?.raiseLevel(v)),
      ui.slider('Surge height', () => o.h, 0.5, 6, 0.5, (v) => (+v).toFixed(1) + ' m', (v) => { o.h = v; }),
      ui.slider('Surge duration', () => o.secs, 20, 300, 10, (v) => v + ' s', (v) => { o.secs = v; }),
    ];
    if (ui.h) {
      rows.push(ui.h('div', { class: 'row' }, ui.h('span', { class: 'dim grow' }, 'Send a surge in from'),
        ui.h('div', { class: 'chips' }, sides.map(([n, x, z, name]) => ui.h('button', { class: 'chip', title: `Storm surge / flash flood entering from the ${name} edge`, onclick: send(x, z) }, n)))));
    } else for (const [, x, z, name] of sides) rows.push(ui.button(`Surge from the ${name}`, send(x, z)));
    return rows;
  });
}

export class Water {
  constructor(city) {
    this.city = city;
    const q = city.app.quality.tier;
    const N = this.N = q === 'low' ? 128 : q === 'medium' ? 160 : q === 'high' ? 208 : 256;
    this.half = city.half;
    this.L = (2 * this.half) / N;
    const n2 = N * N, f32 = () => new Float32Array(n2);
    this.bed = f32();            // what water flows over (terrain + roofs - channels)
    this.ground = f32();         // visible terrain height
    this.d = f32();              // water depth
    this.fl = f32(); this.fr = f32(); this.ft = f32(); this.fb = f32();   // outflow through the four pipes, m3/s
    this.vx = f32(); this.vz = f32(); this.speed = f32();                 // smoothed flow velocity, m/s
    this.perm = new Uint8Array(n2);      // permanent water body (held at its level)
    this.solid = new Uint8Array(n2);     // mostly covered by a building
    this.roof = new Uint8Array(n2);      // entirely covered: water only runs off the roof
    this.road = new Uint8Array(n2);
    this.lvl = f32();            // rest surface of permanent water
    this.cR = f32().fill(1); this.cB = f32().fill(1);                     // how open the pipe to the right / below is
    this.rough = f32();          // g * (Manning n)^2 of the surface
    this.pav = f32();            // share of the cell that is paved (served by storm drains)
    this.soilw = f32();          // share that is open ground (infiltration)
    this.sat = f32();            // water already soaked into the soil (m)
    this.peak = f32();           // deepest flood since the cell was last dry (for the silt it leaves)
    this.foam = f32();
    this._wf = new Uint8Array(n2);       // vertex carries water (display)
    this._sy = f32();                    // its surface height
    const NB = this._nb = Math.ceil(N / 8);
    this._blk = new Uint16Array(n2);     // 8x8-cell neighbourhood of each cell
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) this._blk[j * N + i] = (j >> 3) * NB + (i >> 3);
    this._drK = new Float32Array(NB * NB).fill(1);       // how much of their capacity the drains there still have
    this._blkS = new Float32Array(NB * NB); this._blkN = new Float32Array(NB * NB);

    this.sources = [];           // { x, z, rate (m3/s), cell }
    this.surges = [];
    this.timeScale = 20;         // water runs faster than the clock so floods develop while you watch
    this.drain = 12;             // mm/h taken by storm drains (paved ground) and, in part, by the soil
    this.level = 0;              // metres the permanent water is held above normal (see raiseLevel)
    this._raise = 0;
    this.active = false;
    this.quiet = 0;
    this.stats = { floodedPct: 0, maxDepth: 0, volume: 0, floodedBuildings: 0, floodedRoadsPct: 0, floating: 0 };
    this._statT = 0; this._upT = 1; this._dirty = false; this._full = true;
    this._slow = false; this._slowT = 0; this._slowN = 0; this._ms = 0.3;
    this.bi0 = N; this.bi1 = -1; this.bj0 = N; this.bj1 = -1;     // box around the flood water
    this.pi0 = N; this.pi1 = -1; this.pj0 = N; this.pj1 = -1;     // the same one step ago
    this.ui0 = N; this.ui1 = -1; this.uj0 = N; this.uj1 = -1;     // and at the last upload
    this._nIdx = 0;
    this._at = 0;
    this._rb = null;
    this._mud = new Map();
    const nBld = city.buildings?.list?.length || 0;
    this._hi = new Float32Array(nBld);       // highest flood depth seen at each building
    this._cut = new Uint8Array(nBld);        // power cut by the flood
    this._fl = new Uint8Array(nBld);         // counted as standing in water
    this._stained = new Uint8Array(nBld);
    this._bPass = 0; this._nFlooded = 0;

    this.uT = uniform(0);                                    // seconds of animation (stops with the simulation)
    this.uPhase = uniform(new THREE.Vector4(0, 0.5, 0, 1));  // flow-map phases of the two ripple layers and their weights
    this.uDrift = uniform(new THREE.Vector4());              // slow drift of the two layers (uv)
    this.uLight = uniform(1);                                // daylight for the unlit spray
    this.uLake = uniform(new THREE.Color(0.03, 0.07, 0.075));

    this._buildBed();
    this._buildMesh();
    this._buildLakes();
    this._buildSources();
    this._buildFlotsam(q);
    this.d0 = Float32Array.from(this.d);
    this._upload();
    city.on?.('reset', () => this._reset());
    registerUI(city.app);
  }

  cellOf(x, z) {
    const N = this.N;
    const i = Math.min(N - 1, Math.max(0, ((x + this.half) / this.L) | 0)), j = Math.min(N - 1, Math.max(0, ((z + this.half) / this.L) | 0));
    return j * N + i;
  }

  /** Flood depth (m) at a point; permanent lakes and rivers do not count. */
  depthAt(x, z) {
    if (Math.abs(x) > this.half || Math.abs(z) > this.half) return 0;
    const k = this.cellOf(x, z);
    return this.perm[k] || this.roof[k] ? 0 : this.d[k];
  }

  /** Flow of the flood water at a point: velocity in m/s (x east, z south) and depth in metres. Nearest cell. */
  flowAt(x, z, out = {}) {
    out.vx = 0; out.vz = 0; out.depth = 0;
    if (Math.abs(x) > this.half || Math.abs(z) > this.half) return out;
    const k = this.cellOf(x, z);
    if (this.perm[k] || this.roof[k]) return out;
    const dk = this.d[k];
    if (dk > 0.004) { out.vx = this.vx[k]; out.vz = this.vz[k]; out.depth = dk; }
    return out;
  }

  // ---- terrain the water runs over ---------------------------------------------------------

  _buildBed() {
    const { N, L, half, city } = this, n2 = N * N;
    const X = (i) => -half + (i + 0.5) * L;

    // rasterise permanent water (R), small drains (G) and streets (B) into masks with a 2D canvas
    const cv = document.createElement('canvas'); cv.width = cv.height = N;
    const g = cv.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#000'; g.fillRect(0, 0, N, N);
    const sc = N / (2 * half);
    const line = (pts) => {
      g.beginPath();
      for (let i = 0; i < pts.length; i += 2) { const x = (pts[i] + half) * sc, y = (pts[i + 1] + half) * sc; i ? g.lineTo(x, y) : g.moveTo(x, y); }
      g.stroke();
    };
    g.fillStyle = '#f00';
    for (const p of city.osm?.water || []) {
      g.beginPath();
      for (const ring of [p.ring, ...(p.holes || [])]) {
        for (let i = 0; i < ring.length; i += 2) { const x = (ring[i] + half) * sc, y = (ring[i + 1] + half) * sc; i ? g.lineTo(x, y) : g.moveTo(x, y); }
        g.closePath();
      }
      g.fill('evenodd');
    }
    g.globalCompositeOperation = 'lighter';
    for (const w of city.osm?.waterways || []) {
      // rivers and canals drawn as lines are standing water too; streams and ditches are dry channels
      const big = w.cls === 'river' || w.cls === 'canal';
      g.strokeStyle = big ? '#f00' : '#0f0';
      g.lineWidth = big ? Math.max(1.5, (w.cls === 'river' ? 10 : 5) * sc) : 1.4;
      line(w.pts);
    }
    g.strokeStyle = '#00f';
    for (const s of city.roads?.segs || []) {
      if (!s.car) continue;
      g.lineWidth = Math.max(1, s.width * sc);
      line(s.pts);
    }
    const mask = g.getImageData(0, 0, N, N).data;

    const { road, perm, solid, roof, bed, ground } = this;
    const open = new Float32Array(n2);
    const gs = city.groundSys, classes = typeof gs?.classWeights === 'function', cw = [1, 0, 0, 0];
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const k = j * N + i, x = X(i), z = X(j);
      const h = city.heightAt(x, z);
      ground[k] = h;
      let b = h;
      if (mask[k * 4 + 2] > 100) { b -= 0.25; road[k] = 1; }
      if (mask[k * 4 + 1] > 100) b -= 1.2;
      if (mask[k * 4] > 128) perm[k] = 1;
      // building coverage from a 3x3 sample pattern
      let cov = 0, top = 0;
      for (let a = -1; a <= 1; a++) for (let c = -1; c <= 1; c++) {
        const bl = city.buildings.at(x + a * L * 0.33, z + c * L * 0.33);
        if (bl) { cov++; top = Math.max(top, bl.h); }
      }
      // A cell under one roof is a wall (rain runs off the top). A partly covered cell stays at ground
      // level but its pipes are narrow: water squeezes through the gaps between buildings.
      let o = 1 - cov * 0.1;
      if (cov === 9) { roof[k] = solid[k] = 1; b = h + Math.min(top, 14); o = 1; }
      else if (cov >= 5) { solid[k] = 1; o = 0.075 * (9 - cov); }
      open[k] = o;
      bed[k] = b;
      // surface class: grass is rougher than asphalt, only open ground soaks water up, only paved ground has drains
      let pv = 1, vg = 0, so = 0;
      if (classes && !road[k]) { gs.classWeights(x, z, cw); pv = cw[0] || 0; vg = cw[1] || 0; so = cw[2] || 0; }
      let sum = pv + vg + so;
      if (!(sum > 0.05)) { pv = 1; vg = so = 0; sum = 1; }
      const n = (pv * 0.016 + vg * 0.045 + so * 0.028) / sum + cov * 0.004;
      this.rough[k] = G * n * n;
      this.pav[k] = pv / sum;
      this.soilw[k] = (vg + so) / sum;
    }

    // Lakes and rivers: the surface follows the lowest ground nearby (so a river on a slope is not one
    // flat pool) and always stays below its banks until it is raised.
    const list = [];
    const s = new Float32Array(n2), t = new Float32Array(n2);
    for (let k = 0; k < n2; k++) if (perm[k]) { list.push(k); s[k] = ground[k]; solid[k] = roof[k] = 0; open[k] = 1; }
    const sweep = (fn, passes) => {
      for (let p = 0; p < passes; p++) {
        for (const k of list) {
          const i = k % N, j = (k / N) | 0;
          let lo = s[k], sumv = s[k], cnt = 1;
          if (i > 0 && perm[k - 1]) { lo = Math.min(lo, s[k - 1]); sumv += s[k - 1]; cnt++; }
          if (i < N - 1 && perm[k + 1]) { lo = Math.min(lo, s[k + 1]); sumv += s[k + 1]; cnt++; }
          if (j > 0 && perm[k - N]) { lo = Math.min(lo, s[k - N]); sumv += s[k - N]; cnt++; }
          if (j < N - 1 && perm[k + N]) { lo = Math.min(lo, s[k + N]); sumv += s[k + N]; cnt++; }
          t[k] = fn ? lo : sumv / cnt;
        }
        for (const k of list) s[k] = t[k];
      }
    };
    sweep(true, 5);
    sweep(false, 6);
    const edge = [];
    let pr = 0, pg = 0, pb = 0, pn = 0;
    const pc = [0, 0, 0];
    for (const k of list) {
      const i = k % N, j = (k / N) | 0;
      let lv = s[k] - 0.35, shore = false;
      const bank = (q) => { if (!perm[q]) { shore = true; if (bed[q] - 0.12 < lv) lv = bed[q] - 0.12; } };
      if (i > 0) bank(k - 1);
      if (i < N - 1) bank(k + 1);
      if (j > 0) bank(k - N);
      if (j < N - 1) bank(k + N);
      this.lvl[k] = lv;
      if (shore) edge.push(k);
      else if (city.photo && city.photoColor) { city.photoColor(X(i), X(j), pc); pr += pc[0]; pg += pc[1]; pb += pc[2]; pn++; }
    }
    for (const k of list) { bed[k] = this.lvl[k] - 2.5; this.d[k] = 2.5; }
    this.permList = Int32Array.from(list);
    this.permEdge = Int32Array.from(edge);
    // open water takes its tint from the photo of this place (darker: it is seen through depth)
    if (pn > 8) {
      const f = (v) => Math.min(0.16, Math.max(0.012, (v / pn) * 0.5));
      this.uLake.value.setRGB(f(pr), f(pg), f(pb));
    }

    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const k = j * N + i;
      if (i < N - 1) this.cR[k] = Math.min(open[k], open[k + 1]);
      if (j < N - 1) this.cB[k] = Math.min(open[k], open[k + N]);
    }
  }

  // ---- what it looks like -------------------------------------------------------------------

  /** Shared look of open water. `lake`: calm decal over mapped water; otherwise the flood sheet. */
  _look(mat, lake, classTex) {
    const city = this.city, rip = rippleTexture();
    const xz = positionLocal.xz;
    const wa = lake ? null : attribute('wa', 'vec4');            // flood depth, flow x, flow z, foam
    const depth = lake ? float(3.0) : wa.x;
    const vel = lake ? null : wa.yz;
    const ph = this.uPhase, dr = this.uDrift;

    // two ripple layers that travel with the flow; each restarts while it is faded out (flow map)
    const p1 = vel ? xz.sub(vel.mul(ph.x.sub(0.5).mul(CYCLE * FLOWVIS))) : xz;
    const p2 = vel ? xz.sub(vel.mul(ph.y.sub(0.5).mul(CYCLE * FLOWVIS))) : xz;
    const s1 = texture(rip, p1.div(TILE).add(dr.xy));
    const s2 = texture(rip, vec2(p2.y.negate(), p2.x).mul(0.73 / TILE).add(dr.zw));     // turned 90 degrees
    const w1 = lake ? float(0.5) : ph.z, w2 = lake ? float(0.5) : ph.w;
    const slope = s1.rg.sub(0.5).mul(w1).add(vec2(s2.g.sub(0.5), s2.r.sub(0.5).negate()).mul(w2)).mul(2.0);
    const hgt = s1.b.mul(w1).add(s2.b.mul(w2));
    const streak = s1.a.mul(w1).add(s2.a.mul(w2));

    const w = texture(city.weatherTex, wuvLocal(city));
    const lit = w.g.mul(0.52).oneMinus();                         // cloud shadow
    const rainK = smoothstep(0.02, 0.2, w.r);
    const speedK = vel ? smoothstep(0.25, 2.2, length(vel)) : float(0.0);
    // fast water is rough, wind adds chop, rain dimples everything
    const chop = min(city.uWind.y.mul(0.014), 0.3).add(rainK.mul(0.12));
    const amp = lake ? chop.add(0.07) : chop.add(0.09).add(speedK.mul(0.32));
    const nrm = normalize(vec3(slope.x.mul(amp).negate(), 1.0, slope.y.mul(amp).negate()));
    const toCam = city.uCam.sub(positionLocal);
    const fres = pow(dot(nrm, normalize(toCam)).clamp(0.0, 1.0).oneMinus(), 3.0).mul(0.8).add(lake ? 0.14 : 0.06);
    // rain: rings of ripples racing across the surface (only resolved near the camera)
    const near = smoothstep(120.0, 420.0, length(toCam)).oneMinus();
    const drops = step(0.88, fract(s1.b.add(s2.b).mul(9.0).add(this.uT.mul(2.3)))).mul(rainK).mul(near).mul(0.3);
    const shade = hgt.mul(0.3).add(0.85);

    mat.normalNode = transformNormalToView(nrm);
    if (lake) {
      const body = this.uLake.mul(shade);
      mat.colorNode = body.mul(fres.oneMinus()).add(city.uSky.mul(fres.add(drops))).mul(lit);
      const inside = smoothstep(0.35, 0.65, texture(classTex, wuvLocal(city)).a);          // the mapped shoreline
      mat.opacityNode = min(fres.mul(0.4).add(0.6), 0.92).mul(inside);
      mat.specularNode = vec3(w.g.oneMinus().mul(0.55));
      mat.shininessNode = float(280.0);
      return;
    }
    // muddy brown where shallow or fast, dark green where deep and still
    const turbid = max(smoothstep(0.1, 1.5, depth).oneMinus(), speedK.mul(0.75));
    const body = mix(vec3(0.05, 0.08, 0.055), vec3(0.33, 0.235, 0.125), turbid).mul(shade);
    // foam: fast water, walls and the advancing front (from the CPU), plus a line of froth along the shore
    const edge = smoothstep(0.03, 0.22, depth).oneMinus();
    const fIn = wa.w.add(edge.mul(speedK.mul(0.6).add(0.1)));
    const foam = smoothstep(0.62, 0.9, streak.mul(0.6).add(fIn.mul(0.8))).mul(smoothstep(0.01, 0.06, depth));
    const refl = city.uSky.mul(fres.add(drops)).mul(foam.oneMinus());
    mat.colorNode = mix(body.mul(fres.oneMinus()), vec3(0.8, 0.78, 0.72), foam).add(refl).mul(lit);
    // A thin film lets the street show through. Shallow water first fills the hollows of the ground (the same
    // ones the puddles use), so the leading edge creeps forward as a lobed, soft line instead of a polygon edge.
    const lie = texture(smoothNoise(), xz.div(27.0));
    const bump = lie.r.mul(0.65).add(lie.g.mul(0.35)).sub(0.45).mul(0.09).mul(smoothstep(0.08, 0.35, depth).oneMinus());
    const dEff = depth.sub(bump);
    const shore = smoothstep(0.0, 0.025, dEff);
    const bodyA = pow(dEff.div(0.7).clamp(0.0, 1.0), 0.7).mul(0.86).add(0.06);
    mat.opacityNode = min(max(bodyA, foam.mul(0.92)).add(fres.mul(0.25)), 0.96).mul(shore);
    mat.specularNode = vec3(foam.oneMinus().mul(w.g.oneMinus()).mul(0.42));
    mat.shininessNode = mix(float(210.0), float(90.0), speedK);
  }

  _buildMesh() {
    const { N, L, half, city } = this, n2 = N * N;
    const pos = new Float32Array(n2 * 3), wa = new Float32Array(n2 * 4), nrm = new Float32Array(n2 * 3);
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const k = j * N + i;
      pos[k * 3] = -half + (i + 0.5) * L; pos[k * 3 + 2] = -half + (j + 0.5) * L; pos[k * 3 + 1] = this.ground[k] - 0.5;
      nrm[k * 3 + 1] = 1;
      wa[k * 4] = -0.2;
    }
    this.idx = new Uint32Array((N - 1) * (N - 1) * 6);
    const geo = this.geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.waAttr = new THREE.BufferAttribute(wa, 4).setUsage(THREE.DynamicDrawUsage);
    this.idxAttr = new THREE.BufferAttribute(this.idx, 1).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geo.setAttribute('wa', this.waAttr);
    geo.setIndex(this.idxAttr);
    geo.setDrawRange(0, 0);

    // the offset beats the road ribbons (-2) and their markings (-4), which lie in the same plane
    const mat = new THREE.MeshPhongNodeMaterial({ transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -5, polygonOffsetUnits: -10 });
    this._look(mat, false);
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 8;
    this.mesh.visible = false;
    city.group.add(this.mesh);
  }

  /**
   * Calm, reflective surface over mapped lakes, rivers and canals: a static decal on the terrain grid,
   * cut to the shoreline by the ground's class map. It lies under the road ribbons, so bridges stay visible.
   */
  _buildLakes() {
    const city = this.city, gs = city.groundSys, cd = gs?.classData, CN = gs?.classN, tex = gs?.classTex, dem = city.dem;
    this.lakes = null;
    if (!cd || !CN || !tex || !dem) return;
    const n = Math.round(Math.sqrt(dem.length)), m = n - 1, half = this.half, cell = (2 * half) / m;
    if (n < 2 || n * n !== dem.length) return;
    const waterAt = (x, z) => {
      const i = Math.min(CN - 1, Math.max(0, Math.floor(((x + half) / (2 * half)) * CN))), j = Math.min(CN - 1, Math.max(0, Math.floor(((z + half) / (2 * half)) * CN)));
      return cd[(j * CN + i) * 4 + 3];
    };
    const idx = [];
    for (let j = 0; j < m; j++) for (let i = 0; i < m; i++) {
      const x0 = -half + i * cell, z0 = -half + j * cell;
      let hit = false;
      for (let a = 0; a < 7 && !hit; a++) for (let b = 0; b < 7; b++) {
        if (waterAt(x0 + (a / 6 * 1.3 - 0.15) * cell, z0 + (b / 6 * 1.3 - 0.15) * cell) > 24) { hit = true; break; }
      }
      if (!hit) continue;
      // same diagonal as the ground mesh, so the decal is exactly parallel to it
      const a = j * n + i, b = a + 1, c = a + n, e = c + 1;
      idx.push(a, c, b, b, c, e);
    }
    if (!idx.length) return;
    const pos = new Float32Array(n * n * 3), nrm = new Float32Array(n * n * 3);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const k = j * n + i;
      pos[k * 3] = -half + i * cell; pos[k * 3 + 1] = dem[k] + 0.06; pos[k * 3 + 2] = -half + j * cell;
      nrm[k * 3 + 1] = 1;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geo.setIndex(idx);
    const mat = new THREE.MeshPhongNodeMaterial({ transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1.5, polygonOffsetUnits: -3 });
    this._look(mat, true, tex);
    this.lakes = new THREE.Mesh(geo, mat);
    this.lakes.frustumCulled = false;
    this.lakes.renderOrder = 7;
    city.group.add(this.lakes);
  }

  /** A burst source: a boiling mound of white water with a few jets, and rings running out from it. */
  _buildSources() {
    const city = this.city;
    const pos = [], nrm = [], phs = [], idx = [];
    const lump = (cx, cz, r, hgt, phase) => {
      const g = new THREE.SphereGeometry(1, 8, 4, 0, Math.PI * 2, 0, Math.PI / 2);
      const p = g.attributes.position.array, nn = g.attributes.normal.array, base = pos.length / 3;
      for (let i = 0; i < p.length; i += 3) { pos.push(cx + p[i] * r, p[i + 1] * hgt, cz + p[i + 2] * r); nrm.push(nn[i], nn[i + 1], nn[i + 2]); phs.push(phase); }
      for (const v of g.index.array) idx.push(base + v);
      g.dispose();
    };
    lump(0, 0, 1, 0.7, 0);
    for (let i = 0; i < 7; i++) { const a = i * 0.9 + 0.3, r = 0.55 + (i % 3) * 0.2; lump(Math.cos(a) * r, Math.sin(a) * r, 0.36 + (i % 2) * 0.16, 0.5 + (i % 4) * 0.2, 1 + i * 1.7); }
    for (let i = 0; i < 4; i++) { const a = i * 1.57 + 0.6; lump(Math.cos(a) * 0.28, Math.sin(a) * 0.28, 0.15, 1.3 + i * 0.25, 9 + i * 2.3); }
    const mg = new THREE.BufferGeometry();
    mg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    mg.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
    mg.setAttribute('ph', new THREE.Float32BufferAttribute(phs, 1));
    mg.setIndex(idx);
    const mm = new THREE.MeshLambertNodeMaterial();
    const seed = hash(instanceIndex).mul(6.28);
    const pulse = sin(this.uT.mul(7.0).add(attribute('ph', 'float').mul(2.1)).add(seed));
    const wide = pulse.mul(0.08).add(1.0);
    mm.positionNode = vec3(positionLocal.x.mul(wide), positionLocal.y.mul(pulse.mul(0.38).add(1.0)), positionLocal.z.mul(wide));
    mm.colorNode = vec3(0.86, 0.9, 0.93).mul(pulse.mul(0.07).add(0.93));
    this.srcMesh = this.sourceMesh = new THREE.InstancedMesh(mg, mm, 32);
    this.srcMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.srcMesh.count = 0;
    this.srcMesh.visible = false;
    this.srcMesh.frustumCulled = false;
    city.group.add(this.srcMesh);

    const rg = new THREE.PlaneGeometry(1, 1);
    rg.rotateX(-Math.PI / 2);
    const rm = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -12 });
    const dist = length(uv().sub(0.5)).mul(2.0);
    const wave = sin(dist.mul(26.0).sub(this.uT.mul(5.0)).add(seed)).mul(0.5).add(0.5);
    rm.colorNode = vec3(0.9, 0.94, 0.97).mul(this.uLight);
    rm.opacityNode = pow(wave, 3.0).mul(smoothstep(0.1, 0.28, dist)).mul(smoothstep(0.35, 1.0, dist).oneMinus()).mul(0.6);
    this.srcRings = new THREE.InstancedMesh(rg, rm, 32);
    this.srcRings.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.srcRings.count = 0;
    this.srcRings.visible = false;
    this.srcRings.frustumCulled = false;
    this.srcRings.renderOrder = 9;
    city.group.add(this.srcRings);
  }

  _buildFlotsam(q) {
    const k = q === 'low' ? 0.5 : q === 'medium' ? 1 : q === 'high' ? 1.5 : 2;
    const nB = Math.round(170 * k), nC = Math.round(130 * k), n = nB + nC;
    const f = () => new Float32Array(n);
    const F = this.flot = {
      n, nB, alive: 0, t: 0, cur: 0, frame: 0, on: new Uint8Array(n),
      x: f(), y: f(), z: f(), ty: f(), yo: f(), vx: f(), vz: f(), rot: f(), spin: f(), sx: f(), sy: f(), sz: f(), ph: f(), grow: f(),
    };
    const make = (geo, count) => {
      const m = new THREE.InstancedMesh(geo, new THREE.MeshLambertMaterial({ color: 0xffffff }), count);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.instanceMatrix.array.fill(0);
      m.setColorAt(0, new THREE.Color(1, 1, 1));
      m.frustumCulled = false;
      m.visible = false;
      this.city.group.add(m);
      return m;
    };
    const cyl = new THREE.CylinderGeometry(0.5, 0.5, 1, 8);
    cyl.rotateX(Math.PI / 2);                                   // lies on its side, along z
    F.boxes = make(new THREE.BoxGeometry(1, 1, 1), nB);         // planks, crates, pallets, foam board
    F.cyls = make(cyl, nC);                                     // drums, logs, jerrycans, mats of water weed
    this._col = new THREE.Color();
  }

  // ---- inputs ----------------------------------------------------------------------------

  _grow(i0, j0, i1, j1) {
    const n1 = this.N - 1;
    if (i0 < 0) i0 = 0; if (j0 < 0) j0 = 0; if (i1 > n1) i1 = n1; if (j1 > n1) j1 = n1;
    if (i0 < this.bi0) this.bi0 = i0; if (i1 > this.bi1) this.bi1 = i1;
    if (j0 < this.bj0) this.bj0 = j0; if (j1 > this.bj1) this.bj1 = j1;
  }

  _wake() { this.active = true; this.quiet = 0; this._slow = false; }

  _sfx(x, z, gain) { this.city.emit?.('sfx', { kind: 'splash', x, z, gain: clamp01(gain) }); }

  /** A burst pipe / breached embankment pouring `rate` m3/s at a point. */
  addSource(x, z, rate = 120) {
    const N = this.N, cell = this.cellOf(x, z), i = cell % N, j = (cell / N) | 0;
    // the jet lands on the cell and a little on its neighbours, which keeps the mound smooth
    // (a source opened in a lake or river adds nothing: that water is held at its level)
    const cells = [];
    let sum = 0;
    if (!this.perm[cell]) { cells.push(cell, 0.4); sum = 0.4; }
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const a = i + di, b = j + dj, k = b * N + a;
      if (a < 0 || b < 0 || a >= N || b >= N || this.roof[k] || this.perm[k]) continue;
      cells.push(k, 0.15); sum += 0.15;
    }
    for (let q = 1; q < cells.length; q += 2) cells[q] /= sum;
    const s = { x, z, rate, cell, i, j, cells, id: Math.random() };
    this.sources.push(s);
    this._wake();
    this.city.touched = true;
    this._refreshSources();
    this._sfx(x, z, 0.35 + rate / 500);
    return s;
  }

  removeSource(s) { this.sources = this.sources.filter((q) => q !== s); this._refreshSources(); }

  sourceNear(x, z, r = 25) { return this.sources.find((s) => Math.hypot(s.x - x, s.z - z) < r) || null; }

  _refreshSources() {
    const n = Math.min(32, this.sources.length);
    const a = this.srcMesh.instanceMatrix.array, b = this.srcRings.instanceMatrix.array;
    for (let i = 0; i < n; i++) {
      const s = this.sources[i], k = s.cell, o = i * 16;
      const surf = Math.max(this.bed[k] + this.d[k], this.ground[k]) + LIFT;
      const r = Math.min(8, 1.8 + Math.sqrt(Math.max(1, s.rate)) * 0.22);
      a.fill(0, o, o + 16); b.fill(0, o, o + 16);
      a[o] = r; a[o + 5] = r * 0.9; a[o + 10] = r; a[o + 12] = s.x; a[o + 13] = surf - 0.12; a[o + 14] = s.z; a[o + 15] = 1;
      b[o] = r * 7; b[o + 5] = 1; b[o + 10] = r * 7; b[o + 12] = s.x; b[o + 13] = surf + 0.06; b[o + 14] = s.z; b[o + 15] = 1;
    }
    this.srcMesh.count = this.srcRings.count = n;
    this.srcMesh.visible = this.srcRings.visible = n > 0;
    this.srcMesh.instanceMatrix.needsUpdate = true;
    this.srcRings.instanceMatrix.needsUpdate = true;
  }

  /** Dump a volume of water at once (m3), spread over a radius. */
  splash(x, z, volume, radius = 40) {
    const { N, L, half } = this;
    const cells = [];
    const r = Math.max(1, Math.round(radius / L));
    const ci = Math.round((x + half) / L - 0.5), cj = Math.round((z + half) / L - 0.5);
    for (let j = cj - r; j <= cj + r; j++) for (let i = ci - r; i <= ci + r; i++) {
      if (i < 0 || j < 0 || i >= N || j >= N || (i - ci) ** 2 + (j - cj) ** 2 > r * r) continue;
      const k = j * N + i;
      if (!this.solid[k] && !this.perm[k]) cells.push(k);
    }
    if (!cells.length) return;
    for (const k of cells) this.d[k] += volume / cells.length / (L * L);
    this._grow(ci - r, cj - r, ci + r, cj + r);
    this._wake();
    this.city.touched = true;
    this._sfx(x, z, 0.4 + volume / 80000);
  }

  /**
   * Storm surge / flash-flood wave. (dirX, dirZ) points from the middle of the map towards the edge the
   * water comes in from (+x east, +z south). The sea / river there rises `height` metres above normal and
   * dry edges take water up to that level; it builds, holds and ebbs over `seconds` of city time.
   */
  surge(dirX = 0, dirZ = 1, height = 2, seconds = 90) {
    const { N, L, perm, lvl, ground, roof, half } = this, n1 = N - 1;
    const len = Math.hypot(dirX, dirZ) || 1, dx = dirX / len, dz = dirZ / len;
    const cells = [], weights = [], seeds = [];
    const box = [N, N, -1, -1];
    let sea = Infinity, land = Infinity;
    const take = (i, j, w) => {
      const k = j * N + i;
      if (roof[k]) return;
      if (perm[k]) { seeds.push(k); if (lvl[k] < sea) sea = lvl[k]; }
      else { cells.push(k); weights.push(w); if (ground[k] < land) land = ground[k]; }
      if (i < box[0]) box[0] = i; if (j < box[1]) box[1] = j; if (i > box[2]) box[2] = i; if (j > box[3]) box[3] = j;
    };
    for (const [nx, nz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const w = nx * dx + nz * dz;
      if (w < 0.38) continue;
      for (let q = 0; q < N; q++) take(nx ? (nx > 0 ? n1 : 0) : q, nz ? (nz > 0 ? n1 : 0) : q, w);
    }
    // the open water that reaches that edge rises with the surge, a little later the further in it lies
    const body = [], delay = [];
    if (seeds.length) {
      const dist = new Int32Array(N * N).fill(-1);
      for (const k of seeds) { dist[k] = 0; body.push(k); }
      for (let q = 0; q < body.length; q++) {
        const k = body[q], i = k % N, j = (k / N) | 0, dd = dist[k] + 1;
        if (i > 0 && perm[k - 1] && dist[k - 1] < 0) { dist[k - 1] = dd; body.push(k - 1); }
        if (i < n1 && perm[k + 1] && dist[k + 1] < 0) { dist[k + 1] = dd; body.push(k + 1); }
        if (j > 0 && perm[k - N] && dist[k - N] < 0) { dist[k - N] = dd; body.push(k - N); }
        if (j < n1 && perm[k + N] && dist[k + N] < 0) { dist[k + N] = dd; body.push(k + N); }
      }
      const c = 12 * Math.max(1, this.timeScale);          // the wave runs ~12 m/s of water time
      for (const k of body) { delay.push((dist[k] * L) / c); const i = k % N, j = (k / N) | 0; if (i < box[0]) box[0] = i; if (j < box[1]) box[1] = j; if (i > box[2]) box[2] = i; if (j > box[3]) box[3] = j; }
    }
    const s = {
      dx, dz, h: Math.max(0, +height || 0), T: Math.max(2, +seconds || 0), t: 0,
      ref: seeds.length ? sea : land, cells: Int32Array.from(cells), w: Float32Array.from(weights),
      body: Int32Array.from(body), delay: Float32Array.from(delay), tail: delay.length ? Math.max(...delay.slice(-1), 0) : 0, box,
    };
    if (!cells.length && !body.length) return s;
    this.surges.push(s);
    this._wake();
    this.city.touched = true;
    this._sfx(dx * half * 0.9, dz * half * 0.9, 1);
    return s;
  }

  /**
   * Hold every permanent water body (rivers, lakes, canals) `metres` above its normal level, as in a
   * monsoon river rise. Banks lower than the new level overflow and keep being fed. 0 restores.
   */
  raiseLevel(metres = 0) {
    this.level = Math.min(12, Math.max(-2, +metres || 0));
    this._wake();
    if (this.level !== 0) this.city.touched = true;
  }

  /** Write the held level into the permanent cells. */
  _levels() {
    const d = this.d, r = 2.5 + this._raise;
    for (const k of this.permList) d[k] = r;
    this._full = true;
  }

  /** Remove all flood water (lakes and rivers return to their normal level). */
  clear() {
    const N = this.N;
    this.d.set(this.d0);
    for (const a of [this.fl, this.fr, this.ft, this.fb, this.vx, this.vz, this.speed, this.foam, this.sat, this.peak]) a.fill(0);
    this.sources = [];
    this.surges = [];
    this.level = 0; this._raise = 0;
    this._refreshSources();
    this.bi0 = this.bj0 = this.pi0 = this.pj0 = N; this.bi1 = this.bj1 = this.pi1 = this.pj1 = -1;
    this._mud.clear();
    this._drK.fill(1);
    // flood bookkeeping of the buildings: power comes back where only the water had cut it
    const B = this.city.buildings, list = B?.list || [];
    for (let i = 0; i < this._cut.length && i < list.length; i++) {
      if (this._cut[i] && !((list[i].damage || 0) > 0.3)) B.setPower?.(list[i], true);
      list[i].flood = 0;
    }
    this._hi.fill(0); this._cut.fill(0); this._fl.fill(0); this._nFlooded = 0;
    for (const e of this.city.roads?.edges || []) e.flood = 0;
    const st = this.stats;
    st.floodedPct = st.maxDepth = st.volume = st.floodedBuildings = st.floodedRoadsPct = 0;
    this._clearFlotsam();
    this._full = true;
    this._upload();
    this.active = false; this.quiet = 0; this._slow = false;
  }

  /** Reset city: pristine state, including the tide marks on the walls. */
  _reset() {
    this.clear();
    const B = this.city.buildings, list = B?.list || [];
    if (B?.setStain) for (let i = 0; i < this._stained.length && i < list.length; i++) if (this._stained[i]) B.setStain(list[i], 0);
    this._stained.fill(0);
  }

  // ---- simulation -----------------------------------------------------------------------

  update(dt, simDt) {
    const city = this.city, weather = city.weather;
    this._animate(dt, simDt);
    const raining = !!weather && weather.maxRain > 0.5 && !!weather.rain;
    const rising = this._raise !== this.level;
    const inputs = raining || this.sources.length > 0 || this.surges.length > 0 || rising;
    if (inputs) this._wake();

    if (this.active && simDt > 0) {
      const T = simDt * this.timeScale;
      if (rising) {
        // the river comes up over minutes of water time, not in one jump
        const r = 0.04 * T, dl = this.level - this._raise;
        this._raise += dl > r ? r : dl < -r ? -r : dl;
        this._levels();
      }
      if (this.surges.length) this._surgeTick(simDt);
      this._rb = raining ? this._rainBox(weather) : null;

      let moving = -1;
      if (this._slow) {
        // nothing is flowing: only drains and soil still work, so a step now and then is enough
        this._slowT += T;
        if (++this._slowN >= 6) {
          moving = this._step(Math.min(MAX_STEP, this._slowT), null, this._slowT);
          this._slowT = 0; this._slowN = 0; this._dirty = true;
        }
      } else {
        const t0 = performance.now();
        const ms = this._ms, cap = ms > 0.75 ? 1 : ms > 0.45 ? 2 : ms > 0.3 ? 3 : ms > 0.2 ? 4 : 6;
        const steps = Math.min(cap, Math.max(1, Math.ceil(T / MAX_STEP)));
        const h = Math.min(MAX_STEP, T / steps);
        for (let s = 0; s < steps; s++) moving = this._step(h, this._rb ? weather : null, h);
        this._ms += ((performance.now() - t0) / steps - this._ms) * 0.08;
        this._dirty = true;
      }
      if (moving >= 0) {
        if (moving < 0.004 && !inputs) {
          this.quiet += this._slow ? dt * 6 : dt;
          if (this.quiet > 4) this._slow = true;
          // go to sleep once the last of it has drained away
          if (this.quiet > 6 && this.bi0 > this.bi1) { this.active = false; this._upT = 1; this._statT = 1; }
        } else { this.quiet = 0; if (moving > 0.02) this._slow = false; }
      }
      this._upT += dt;
      if (this._dirty && this._upT > 0.03) { this._upT = 0; this._dirty = false; this._upload(); }
      this._statT += dt;
      if (this._statT > 0.6) { this._statT = 0; this._stats(); }
    }
    this._flotsam(dt, simDt);
  }

  /** Clocks of the ripple animation (a handful of uniforms; this is all that runs while the water sleeps). */
  _animate(dt, simDt) {
    const a = simDt > 0 ? Math.min(dt, 0.1) : 0;
    if (!a) return;
    const t = this._at = (this._at + a) % ANIM_WRAP;
    this.uT.value = t;
    const p1 = (t / CYCLE) % 1, p2 = (p1 + 0.5) % 1, w1 = 1 - Math.abs(2 * p1 - 1);
    this.uPhase.value.set(p1, p2, w1, 1 - w1);
    // ripples wander slowly, and are pushed along by the wind
    const wd = this.city.uWind?.value, wx = (wd?.x || 0) * 0.03, wz = (wd?.z || 0) * 0.03, dr = this.uDrift.value, k = a / TILE;
    dr.x = (dr.x - (0.2 + wx) * k) % 1; dr.y = (dr.y - (0.06 + wz) * k) % 1;
    dr.z = (dr.z - (0.09 - wz) * k * 0.73) % 1; dr.w = (dr.w - (-0.17 + wx) * k * 0.73) % 1;
    this.uLight.value = 0.1 + 0.9 * (this.city.day ?? 1);
  }

  /** Weather-map cell of every water cell. */
  _wcells(weather) {
    const len = (weather.rain || weather.wet)?.length || 0;
    if (!len) return null;
    if (this._wc && this._wcLen === len) return this._wc;
    const { N, L, half } = this, W = Math.round(Math.sqrt(len));
    const wc = this._wc = new Uint16Array(N * N), own = typeof weather._cell !== 'function';
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const x = -half + (i + 0.5) * L, z = -half + (j + 0.5) * L;
      let c = own ? Math.min(W - 1, (((z + half) / (2 * half)) * W) | 0) * W + Math.min(W - 1, (((x + half) / (2 * half)) * W) | 0) : weather._cell(x, z);
      if (!(c >= 0 && c < len)) c = 0;
      wc[j * N + i] = c;
    }
    this._wcLen = len; this._wW = W;
    return wc;
  }

  /** Box of water cells that it is raining on right now, or null. */
  _rainBox(weather) {
    const rain = weather.rain;
    if (!this._wcells(weather)) return null;
    const W = this._wW, N = this.N;
    let i0 = W, i1 = -1, j0 = W, j1 = -1;
    for (let j = 0; j < W; j++) {
      const row = j * W;
      for (let i = 0; i < W; i++) if (rain[row + i] > 0.3) { if (i < i0) i0 = i; if (i > i1) i1 = i; if (j < j0) j0 = j; j1 = j; }
    }
    if (i1 < 0) return null;
    const b = this._rbox ??= [0, 0, 0, 0], s = N / W;
    b[0] = Math.max(0, Math.floor(i0 * s) - 1); b[1] = Math.max(0, Math.floor(j0 * s) - 1);
    b[2] = Math.min(N - 1, Math.ceil((i1 + 1) * s)); b[3] = Math.min(N - 1, Math.ceil((j1 + 1) * s));
    return b;
  }

  _surgeTick(simDt) {
    let ended = false;
    for (const s of this.surges) { s.t += simDt; if (s.t >= s.T + s.tail) ended = true; }
    if (!ended) return;
    this.surges = this.surges.filter((s) => s.t < s.T + s.tail);
    this._levels();               // open water falls back to its held level
  }

  _surgeStep() {
    const { d, bed, perm } = this, keep = 2.5 + this._raise;
    for (const s of this.surges) {
      const up = surgeEnv(s.t / s.T) * s.h;
      if (up > 0) for (let q = 0; q < s.cells.length; q++) {
        const k = s.cells[q], target = s.ref + up * s.w[q] - bed[k];
        if (target > d[k]) d[k] = target;
      }
      for (let q = 0; q < s.body.length; q++) {
        const k = s.body[q], e = 2.5 + surgeEnv((s.t - s.delay[q]) / s.T) * s.h;
        if (perm[k]) d[k] = e > keep ? e : keep;
      }
      this._grow(s.box[0], s.box[1], s.box[2], s.box[3]);
    }
  }

  /** One step of `dt` seconds of water time. Returns the fastest flow speed (m/s). */
  _step(dt, weather, soakDt) {
    const { N, L, bed, d, fl, fr, ft, fb, perm, cR, cB, rough, speed: sp, vx: vxs, vz: vzs } = this;
    const cellA = L * L, n1 = N - 1, gdt = G * dt;

    // 1. inputs
    if (weather && this._rb) {
      const rain = weather.rain, wc = this._wc, rb = this._rb, toM = dt / 3.6e6;          // mm/h -> metres this step
      for (let j = rb[1]; j <= rb[3]; j++) {
        const row = j * N;
        for (let i = rb[0]; i <= rb[2]; i++) { const k = row + i, r = rain[wc[k]]; if (r > 0.3 && !perm[k]) d[k] += r * toM; }
      }
      this._grow(rb[0], rb[1], rb[2], rb[3]);
    }
    for (const s of this.sources) {
      const add = (s.rate * dt) / cellA, c = s.cells;
      for (let q = 0; q < c.length; q += 2) d[c[q]] += add * c[q + 1];
      this._grow(s.i - 1, s.j - 1, s.i + 1, s.j + 1);
    }
    if (this.surges.length) this._surgeStep();

    // 2a. permanent water is a reservoir: it only gives water where it stands above a bank
    const pe = this.permEdge;
    for (let q = 0; q < pe.length; q++) {
      const k = pe[q], lv = bed[k] + d[k], i = k % N, j = (k - i) / N;
      let any = 0, o, f;
      if (i > 0 && !perm[k - 1]) { o = lv - bed[k - 1]; f = 0; if (o > 0.01) { f = fl[k] * 0.9 + gdt * (o < 6 ? o : 6) * cR[k - 1] * (lv - bed[k - 1] - d[k - 1]); const m = 3 * L * o; f = f < 0 ? 0 : f > m ? m : f; } fl[k] = f; any += f; }
      if (i < n1 && !perm[k + 1]) { o = lv - bed[k + 1]; f = 0; if (o > 0.01) { f = fr[k] * 0.9 + gdt * (o < 6 ? o : 6) * cR[k] * (lv - bed[k + 1] - d[k + 1]); const m = 3 * L * o; f = f < 0 ? 0 : f > m ? m : f; } fr[k] = f; any += f; }
      if (j > 0 && !perm[k - N]) { o = lv - bed[k - N]; f = 0; if (o > 0.01) { f = ft[k] * 0.9 + gdt * (o < 6 ? o : 6) * cB[k - N] * (lv - bed[k - N] - d[k - N]); const m = 3 * L * o; f = f < 0 ? 0 : f > m ? m : f; } ft[k] = f; any += f; }
      if (j < n1 && !perm[k + N]) { o = lv - bed[k + N]; f = 0; if (o > 0.01) { f = fb[k] * 0.9 + gdt * (o < 6 ? o : 6) * cB[k] * (lv - bed[k + N] - d[k + N]); const m = 3 * L * o; f = f < 0 ? 0 : f > m ? m : f; } fb[k] = f; any += f; }
      if (any > 0) this._grow(i - 1, j - 1, i + 1, j + 1);
    }

    // Only the box around the water is worked on (plus last step's box, so cells that just dried get
    // their pipes closed).
    let i0 = Math.min(this.bi0, this.pi0) - 1, i1 = Math.max(this.bi1, this.pi1) + 1;
    let j0 = Math.min(this.bj0, this.pj0) - 1, j1 = Math.max(this.bj1, this.pj1) + 1;
    this.pi0 = this.bi0; this.pi1 = this.bi1; this.pj0 = this.bj0; this.pj1 = this.bj1;
    if (i0 > i1 || j0 > j1) return 0;
    if (i0 < 0) i0 = 0; if (j0 < 0) j0 = 0; if (i1 > n1) i1 = n1; if (j1 > n1) j1 = n1;

    // 2b. outflow through the four pipes of every wet cell
    for (let j = j0; j <= j1; j++) {
      const row = j * N;
      for (let i = i0; i <= i1; i++) {
        const k = row + i;
        if (perm[k]) continue;
        const dk = d[k];
        if (dk < 0.003) { fl[k] = fr[k] = ft[k] = fb[k] = 0; continue; }     // a film this thin clings to the ground
        const hk = bed[k] + dk;
        // A pipe is as deep as the water in it, so a thin sheet creeps and deep water surges. Friction:
        // Manning (rougher surface, shallower water, faster flow = more drag) plus a little viscosity.
        const A = gdt * (dk < 6 ? dk : 6);
        const fric = 1 / (1 + dt * (0.02 + (rough[k] * sp[k]) / (dk * Math.cbrt(dk) + 2e-3) + 0.012 / (dk + 0.03)));
        // off the edge of the map the land keeps falling away, so water can leave
        let a = fl[k] * fric + (i > 0 ? A * cR[k - 1] * (hk - bed[k - 1] - d[k - 1]) : A * 0.4);
        let b = fr[k] * fric + (i < n1 ? A * cR[k] * (hk - bed[k + 1] - d[k + 1]) : A * 0.4);
        let c = ft[k] * fric + (j > 0 ? A * cB[k - N] * (hk - bed[k - N] - d[k - N]) : A * 0.4);
        let e = fb[k] * fric + (j < n1 ? A * cB[k] * (hk - bed[k + N] - d[k + N]) : A * 0.4);
        // (flows that have died away are cut off: denormal numbers are very slow)
        if (a < 1e-7) a = 0; if (b < 1e-7) b = 0; if (c < 1e-7) c = 0; if (e < 1e-7) e = 0;
        // never send out more than the cell holds: depth cannot go negative and mass is conserved
        const out = (a + b + c + e) * dt, have = dk * cellA;
        if (out > have) { const s = have / out; a *= s; b *= s; c *= s; e *= s; }
        fl[k] = a; fr[k] = b; ft[k] = c; fb[k] = e;
      }
    }

    // 3. new depths from the net flow, then losses to drains and soil
    const { pav, soilw, sat, _drK: drK, _blk: blk } = this;
    const inv = dt / cellA, q2 = 1 / (2 * L);
    const drainM = (this.drain * soakDt) / 3.6e6, infM = ((6 + 0.5 * this.drain) * soakDt) / 3.6e6, evapM = (1.5 * soakDt) / 3.6e6;
    let moving = 0, bi0 = N, bi1 = -1, bj0 = N, bj1 = -1;
    for (let j = j0; j <= j1; j++) {
      const row = j * N;
      let wet = false;
      for (let i = i0; i <= i1; i++) {
        const k = row + i;
        if (perm[k]) continue;
        const inL = i > 0 ? fr[k - 1] : 0, inR = i < n1 ? fl[k + 1] : 0, inT = j > 0 ? fb[k - N] : 0, inB = j < n1 ? ft[k + N] : 0;
        const oL = fl[k], oR = fr[k], oT = ft[k], oB = fb[k];
        let nd = d[k] + (inL + inR + inT + inB - oL - oR - oT - oB) * inv;
        if (nd > 1e-6) {
          // storm drains back up once the neighbourhood is under water; soil takes less as it fills
          const soak = (soilw[k] * infM) / (1 + sat[k] * 16);
          let loss = pav[k] * drainM * drK[blk[k]] + soak + evapM;
          if (loss > nd) loss = nd;
          nd -= loss;
          if (soak > 0) sat[k] += soak < loss ? soak : loss;
        } else nd = 0;
        d[k] = nd;
        if (nd > 0.004) {
          const q = q2 / (nd > 0.05 ? nd : 0.05);
          let vx = (inL - oL + oR - inR) * q, vz = (inT - oT + oB - inB) * q;
          const m2 = vx * vx + vz * vz;
          if (m2 > 36) { const s = 6 / Math.sqrt(m2); vx *= s; vz *= s; }
          vx = vxs[k] + (vx - vxs[k]) * 0.4; vz = vzs[k] + (vz - vzs[k]) * 0.4;
          let v = Math.sqrt(vx * vx + vz * vz);
          if (v < 1e-4) vx = vz = v = 0;
          vxs[k] = vx; vzs[k] = vz; sp[k] = v;
          if (nd > 0.03 && v > moving) moving = v;
        } else { vxs[k] = 0; vzs[k] = 0; sp[k] = 0; }
        if (nd > 0) { wet = true; if (i < bi0) bi0 = i; if (i > bi1) bi1 = i; }
      }
      if (wet) { if (j < bj0) bj0 = j; bj1 = j; }
    }
    this.bi0 = bi0; this.bi1 = bi1; this.bj0 = bj0; this.bj1 = bj1;
    return moving;
  }

  // ---- drawing ------------------------------------------------------------------------------

  /** Push the water surface to the GPU: only the rows that changed, and only the quads that are wet. */
  _upload() {
    const { N, d, ground, bed, perm, solid, roof, speed, vx, vz, foam, _wf: wf, _sy: sy } = this;
    const pos = this.posAttr.array, wa = this.waAttr.array, n1 = N - 1;
    // raised lakes and surging seas are drawn by this sheet too, anywhere on the map
    const full = this._full || this._raise > 0.36 || this.surges.length > 0;
    let i0 = 0, i1 = n1, j0 = 0, j1 = n1;
    if (!full) {
      i0 = Math.max(0, Math.min(this.bi0, this.ui0) - 2); i1 = Math.min(n1, Math.max(this.bi1, this.ui1) + 2);
      j0 = Math.max(0, Math.min(this.bj0, this.uj0) - 2); j1 = Math.min(n1, Math.max(this.bj1, this.uj1) + 2);
    }
    this.ui0 = this.bi0; this.ui1 = this.bi1; this.uj0 = this.bj0; this.uj1 = this.bj1;
    this._full = false;
    if (i0 > i1 || j0 > j1) return;

    // which vertices carry water, and how high its surface is
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const k = j * N + i;
      let w = 0;
      if (perm[k]) {
        const s = bed[k] + d[k];
        if (s - ground[k] > WET) { w = 1; sy[k] = s + LIFT; }
      } else if (d[k] > WET && !roof[k]) {
        // flood water always shows above the road surface, however shallow
        const s = bed[k] + d[k];
        w = 1; sy[k] = (s > ground[k] ? s : ground[k]) + LIFT;
      }
      wf[k] = w;
    }

    let r0 = N, r1 = -1;
    for (let j = j0; j <= j1; j++) {
      let changed = false;
      for (let i = i0; i <= i1; i++) {
        const k = j * N + i;
        let y, dp, ux = 0, uz = 0, fo = 0;
        if (wf[k]) {
          y = sy[k]; ux = vx[k]; uz = vz[k];
          dp = perm[k] ? bed[k] + d[k] - ground[k] : d[k];
          const v = speed[k];
          let f = (v - 0.9) / 2.2;
          if (f < 0) f = 0; else if (f > 1) f = 1;
          if (v > 0.15 && !perm[k]) {
            // white water where the flow meets a wall, and along the advancing front
            const l = i > 0 ? k - 1 : k, r = i < n1 ? k + 1 : k, t = j > 0 ? k - N : k, b = j < n1 ? k + N : k;
            if (solid[l] | solid[r] | solid[t] | solid[b]) { const g = v * 0.45; if (g > f) f = g > 0.75 ? 0.75 : g; }
            if (!(wf[l] & wf[r] & wf[t] & wf[b])) { const g = 0.3 + v * 0.5; if (g > f) f = g > 0.85 ? 0.85 : g; }
          }
          if (dp < 0.2) f *= dp * 5;                                 // a film a few centimetres deep does not froth
          fo = foam[k] + (f - foam[k]) * 0.3;
          if (fo < 0.004) fo = 0;
          foam[k] = fo;
        } else {
          foam[k] = 0;
          let n = 0, S = 0, D = 0;
          for (let dj = -1; dj <= 1; dj++) {
            const jj = j + dj;
            if (jj < 0 || jj > n1) continue;
            for (let di = -1; di <= 1; di++) {
              const ii = i + di;
              if (ii < 0 || ii > n1) continue;
              const q = jj * N + ii;
              if (wf[q]) { n++; S += sy[q]; D += perm[q] ? bed[q] + d[q] - ground[q] : d[q]; }
            }
          }
          if (!n) { y = ground[k] - 0.5; dp = -0.2; }              // dry land: the sheet hides under the terrain
          else if (solid[k]) { y = S / n; dp = D / n; }            // the water runs on under the building, whose walls hide it
          else {
            // shore: the surface carries on level and the depth falls to nothing here, which fades the edge
            S /= n;
            const top = ground[k] + LIFT;
            y = S < top ? S : top;
            dp = S - top; if (dp > -0.03) dp = -0.03;
          }
        }
        const o = k * 3 + 1, a = k * 4;
        const y0 = pos[o], a0 = wa[a], a1 = wa[a + 1], a2 = wa[a + 2], a3 = wa[a + 3];
        pos[o] = y; wa[a] = dp; wa[a + 1] = ux; wa[a + 2] = uz; wa[a + 3] = fo;
        if (pos[o] !== y0 || wa[a] !== a0 || wa[a + 1] !== a1 || wa[a + 2] !== a2 || wa[a + 3] !== a3) changed = true;
      }
      if (changed) { if (j < r0) r0 = j; r1 = j; }
    }
    if (r1 >= 0) {
      markRange(this.posAttr, r0 * N * 3, (r1 - r0 + 1) * N * 3);
      markRange(this.waAttr, r0 * N * 4, (r1 - r0 + 1) * N * 4);
    }

    // index only the quads that touch water, so dry land costs nothing to draw
    const idx = this.idx;
    let t = 0, changed = false;
    for (let j = Math.max(0, j0 - 1); j <= j1 && j < n1; j++) for (let i = Math.max(0, i0 - 1); i <= i1 && i < n1; i++) {
      const a = j * N + i, b = a + 1, c = a + N, e = c + 1;
      if (!(wf[a] | wf[b] | wf[c] | wf[e])) continue;
      if (idx[t] !== a || idx[t + 2] !== b) { idx[t] = a; idx[t + 1] = c; idx[t + 2] = b; idx[t + 3] = b; idx[t + 4] = c; idx[t + 5] = e; changed = true; }
      t += 6;
    }
    if (t !== this._nIdx) changed = true;
    this._nIdx = t;
    this.geo.setDrawRange(0, t);
    if (changed && t) markRange(this.idxAttr, 0, t);
    this.mesh.visible = t > 0;
  }

  // ---- what the flood does to the city -----------------------------------------------------------

  _stats() {
    const { N, d, perm, solid, roof, road, peak, sat, _blk: blk, _blkS: bs, _blkN: bn, _drK: drK } = this;
    const city = this.city, weather = city.weather, wetArr = weather?.wet, wc = weather ? this._wcells(weather) : null;
    const mud = this._mud, cellA = this.L * this.L;
    let wet = 0, land = 0, max = 0, vol = 0, roads = 0, wetRoads = 0;
    bs.fill(0); bn.fill(0);
    for (let k = 0; k < N * N; k++) {
      if (perm[k]) continue;
      const dk = d[k];
      if (!solid[k]) land++;
      if (road[k]) roads++;
      if (dk > 0.1 && !solid[k]) { wet++; vol += dk * cellA; if (dk > max) max = dk; if (road[k]) wetRoads++; }
      if (roof[k]) continue;
      bs[blk[k]] += dk; bn[blk[k]]++;
      if (dk > 0.02) {
        if (dk > peak[k]) peak[k] = dk;
        if (wc && wetArr && wetArr[wc[k]] < 1) wetArr[wc[k]] = 1;            // the ground under the water is soaked
      } else {
        if (peak[k] > 0.15 && wc) {
          // the water has gone: it leaves silt, more of it where it stood deep
          const c = wc[k], a = Math.min(1, 0.25 + peak[k] * 0.75);
          if (!(mud.get(c) >= a)) mud.set(c, a);
          if (wetArr && wetArr[c] < 0.9) wetArr[c] = 0.9;
        }
        peak[k] = 0;
        if (sat[k] > 0) sat[k] *= 0.985;                                       // dry soil slowly takes water again
      }
    }
    for (let b = 0; b < bs.length; b++) { const m = bn[b] ? bs[b] / bn[b] : 0, r = m / 0.3; drK[b] = 1 / (1 + r * r); }
    if (mud.size) {
      const W = this._wW, cs = (2 * this.half) / W;
      let n = 0;
      for (const [c, a] of mud) {
        weather?.addMud?.(-this.half + ((c % W) + 0.5) * cs, -this.half + (((c / W) | 0) + 0.5) * cs, cs * 0.9, a);
        mud.delete(c);
        if (++n >= 24) break;
      }
    }
    const st = this.stats;
    st.floodedPct = land ? (wet / land) * 100 : 0;
    st.maxDepth = max; st.volume = vol;
    st.floodedRoadsPct = roads ? (wetRoads / roads) * 100 : 0;

    // buildings standing in water (half of them each pass): tide mark on the walls, ground-floor power
    const B = city.buildings, list = B?.list || [], hi = this._hi, half = this.half;
    let stains = 0;
    for (let i = this._bPass; i < list.length && i < hi.length; i += 2) {
      const b = list[i];
      let m = 0;
      for (let s = 0; s < 5; s++) {
        const ox = s === 1 ? 16 : s === 2 ? -16 : 0, oz = s === 3 ? 16 : s === 4 ? -16 : 0;
        const x = Math.max(b.minX - 3, Math.min(b.maxX + 3, b.cx + ox)), z = Math.max(b.minZ - 3, Math.min(b.maxZ + 3, b.cz + oz));
        if (Math.abs(x) > half || Math.abs(z) > half) continue;
        const k = this.cellOf(x, z);
        if (!solid[k] && !perm[k] && d[k] > m) m = d[k];
      }
      b.flood = m;
      const f = m > 0.3 ? 1 : 0;
      if (f !== this._fl[i]) { this._fl[i] = f; this._nFlooded += f ? 1 : -1; }
      if (m > hi[i] + 0.1 && stains < 60) { hi[i] = m; stains++; this._stained[i] = 1; B.setStain?.(b, m); }
      if (m > 0.5 && !this._cut[i] && b.power !== false) { this._cut[i] = 1; B.setPower?.(b, false); }
    }
    this._bPass ^= 1;
    st.floodedBuildings = this._nFlooded;

    // how flooded each street is (used by routing)
    for (const e of city.roads?.edges || []) {
      let m = 0;
      const last = e.cum.length - 1;
      for (let s = 1; s <= 3; s++) { const i = Math.min(last, Math.round(s * 0.25 * last)), dd = this.depthAt(e.pts[i * 2], e.pts[i * 2 + 1]); if (dd > m) m = dd; }
      e.flood = Math.min(1, m / 0.5);
    }
    if (this.sources.length) this._refreshSources();
  }

  // ---- things carried along by the flood ---------------------------------------------------------

  _clearFlotsam() {
    const F = this.flot;
    if (!F) return;
    F.on.fill(0); F.alive = 0;
    F.boxes.instanceMatrix.array.fill(0); F.cyls.instanceMatrix.array.fill(0);
    F.boxes.instanceMatrix.needsUpdate = F.cyls.instanceMatrix.needsUpdate = true;
    F.boxes.visible = F.cyls.visible = false;
    this.stats.floating = 0;
  }

  _spawnFlotsam(x, z, k) {
    const F = this.flot;
    let i = -1;
    for (let t = 0; t < 16; t++) { const c = (F.cur + t * 7) % F.n; if (!F.on[c]) { i = c; break; } }
    F.cur = (F.cur + 3) % F.n;
    if (i < 0) return;
    const r = Math.random(), u = Math.random(), c = this._col;
    let sx, sy, sz, ride = 0.15;
    if (i < F.nB) {
      if (r < 0.45) { sx = 0.2 + u * 0.12; sy = 0.06; sz = 1.6 + u * 1.8; c.setHSL(0.07 + u * 0.03, 0.4, 0.28 + Math.random() * 0.2); }                    // plank
      else if (r < 0.75) { sx = 0.5 + u * 0.5; sy = sx * 0.8; sz = sx * (0.9 + Math.random() * 0.4); if (u < 0.6) c.setHSL(0.08, 0.38, 0.36 + u * 0.2); else c.setHSL(Math.random(), 0.6, 0.42); }   // crate
      else if (r < 0.9) { sx = 1.0 + u * 0.3; sy = 0.13; sz = 1.2 + u * 0.9; c.setHSL(0.09, 0.3, 0.4 + u * 0.15); }                                         // pallet, door
      else { sx = 0.8 + u * 0.5; sy = 0.09; sz = 1.1 + u * 0.7; c.setHSL(0.14, 0.08, 0.82); ride = 0.35; }                                                  // foam board
    } else if (r < 0.3) { sx = sy = 0.58; sz = 0.9; c.setHSL(u < 0.5 ? 0.6 : u < 0.8 ? 0.03 : 0.33, 0.6, 0.32); ride = 0.2; }                               // oil drum
    else if (r < 0.55) { sx = sy = 0.16 + u * 0.16; sz = 2 + u * 2.6; c.setHSL(0.08 + u * 0.06, 0.35, 0.24 + u * 0.14); }                                   // log, bamboo
    else if (r < 0.82) { sx = 1.2 + u * 1.4; sy = 0.16; sz = 1 + Math.random() * 1.4; c.setHSL(0.25 + u * 0.07, 0.55, 0.17 + u * 0.1); ride = 0.3; }        // mat of water weed
    else { sx = sy = 0.26 + u * 0.1; sz = 0.45 + u * 0.2; c.setHSL(u < 0.4 ? 0.14 : u < 0.7 ? 0.58 : 0, u < 0.7 ? 0.7 : 0, 0.6); ride = 0.3; }             // jerrycan, bottle
    F.x[i] = x; F.z[i] = z; F.sx[i] = sx; F.sy[i] = sy; F.sz[i] = sz;
    F.yo[i] = sy * ride;
    const s = this.bed[k] + this.d[k];
    F.y[i] = F.ty[i] = (s > this.ground[k] ? s : this.ground[k]) + LIFT;
    F.vx[i] = this.vx[k]; F.vz[i] = this.vz[k];
    F.rot[i] = Math.random() * 6.283; F.spin[i] = (Math.random() - 0.5) * 0.5; F.ph[i] = Math.random() * 6.283; F.grow[i] = 0;
    F.on[i] = 1; F.alive++;
    const mesh = i < F.nB ? F.boxes : F.cyls;
    mesh.setColorAt(i < F.nB ? i : i - F.nB, c);
    mesh.instanceColor.needsUpdate = true;
  }

  _flotsam(dt, simDt) {
    const F = this.flot, city = this.city, f = city.focus;
    if (!F || !f) return;
    if ((city.camAlt ?? 0) > 1100) { if (F.boxes.visible) F.boxes.visible = F.cyls.visible = false; return; }
    const { half, d, bed, ground, perm, solid, vx, vz } = this;
    const R = Math.min(260, Math.max(90, (city.viewDist ?? 300) * 0.75));
    F.t += dt;
    if (F.t > 0.2 && simDt > 0 && this.stats.maxDepth > 0.3 && F.alive < F.n) {
      F.t = 0;
      for (let q = 0; q < 6; q++) {
        const a = Math.random() * 6.283, r = R * Math.sqrt(Math.random()), x = f.x + Math.cos(a) * r, z = f.z + Math.sin(a) * r;
        if (Math.abs(x) >= half || Math.abs(z) >= half) continue;
        const k = this.cellOf(x, z);
        if (perm[k] || solid[k] || d[k] < 0.3 || Math.random() < 0.45) continue;
        this._spawnFlotsam(x, z, k);
      }
    }
    if (!F.alive) { if (F.boxes.visible) F.boxes.visible = F.cyls.visible = false; this.stats.floating = 0; return; }

    // drift a little faster than real time so the current reads from high up; flow is looked up every 4th frame
    const adv = simDt > 0 ? Math.min(dt, 0.05) * 2.5 : 0, grow = Math.min(dt, 0.05) * 2.5;
    const turn = (F.frame = (F.frame + 1) & 3), t = this._at, nB = F.nB;
    const ab = F.boxes.instanceMatrix.array, ac = F.cyls.instanceMatrix.array, R2 = (R + 140) * (R + 140);
    for (let i = 0; i < F.n; i++) {
      if (!F.on[i]) continue;
      const a = i < nB ? ab : ac, o = (i < nB ? i : i - nB) * 16;
      let x = F.x[i], z = F.z[i];
      if ((i & 3) === turn) {
        let gone = Math.abs(x) >= half || Math.abs(z) >= half || (x - f.x) * (x - f.x) + (z - f.z) * (z - f.z) > R2;
        if (!gone) {
          const k = this.cellOf(x, z), dk = perm[k] ? 0 : d[k];
          if (dk < 0.08) gone = true;                                    // its cell dried out (or it reached the river)
          else {
            let ux = F.vx[i] + (vx[k] - F.vx[i]) * 0.5, uz = F.vz[i] + (vz[k] - F.vz[i]) * 0.5;
            const nx = x + ux * 1.5, nz = z + uz * 1.5;
            if (Math.abs(nx) < half && Math.abs(nz) < half && solid[this.cellOf(nx, nz)]) { ux *= -0.25; uz *= -0.25; }   // bumps off walls
            F.vx[i] = ux; F.vz[i] = uz;
            const s = bed[k] + dk;
            F.ty[i] = (s > ground[k] ? s : ground[k]) + LIFT;
          }
        }
        if (gone) { F.on[i] = 0; F.alive--; a.fill(0, o, o + 16); continue; }
      }
      x += F.vx[i] * adv; z += F.vz[i] * adv;
      F.x[i] = x; F.z[i] = z;
      F.y[i] += (F.ty[i] - F.y[i]) * 0.08;
      const rot = F.rot[i] += F.spin[i] * adv * (0.3 + Math.abs(F.vx[i]) + Math.abs(F.vz[i]));
      const g = F.grow[i] < 1 ? (F.grow[i] = Math.min(1, F.grow[i] + grow)) : 1;
      const c = Math.cos(rot) * g, s = Math.sin(rot) * g;
      a[o] = c * F.sx[i]; a[o + 1] = 0; a[o + 2] = -s * F.sx[i]; a[o + 3] = 0;
      a[o + 4] = 0; a[o + 5] = F.sy[i] * g; a[o + 6] = 0; a[o + 7] = 0;
      a[o + 8] = s * F.sz[i]; a[o + 9] = 0; a[o + 10] = c * F.sz[i]; a[o + 11] = 0;
      a[o + 12] = x; a[o + 13] = F.y[i] + F.yo[i] + Math.sin(t * 1.9 + F.ph[i]) * 0.035; a[o + 14] = z; a[o + 15] = 1;
    }
    this.stats.floating = F.alive;
    F.boxes.visible = F.cyls.visible = true;
    F.boxes.instanceMatrix.needsUpdate = F.cyls.instanceMatrix.needsUpdate = true;
  }

  dispose() {}
}
