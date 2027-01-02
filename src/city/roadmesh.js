// Street surfaces for the road graph (see roads.js): asphalt ribbons that stop at clean junction
// polygons, worn paint, kerbed footpaths, medians, small street detail and the barricades of
// closed roads. Everything is baked into a handful of merged meshes; nothing here runs per frame.
//
// Lateral positions are measured in the frame of a stretch: +1 = right of the direction a -> b.
import * as THREE from 'three/webgpu';
import {
  attribute, texture, positionLocal, normalLocal, vec2, vec3, float, dot, mix, smoothstep, step, fract, floor, abs, hash,
  normalize, transformNormalToView,
} from 'three/tsl';
import { pbr, smoothNoise } from './lib/textures.js';
import { weatherSurface } from './lib/surface.js';

export const KERB_H = 0.15;            // footpath height above the road surface
const MEDIAN_H = 0.3;
const MARK_LIFT = 0.035;               // paint above the asphalt (as before, cars sit at +0.03)
const LANE_W = 3.2;
const WHITE = [0.78, 0.78, 0.75], YELLOW = [0.8, 0.6, 0.1], DARK = [0.06, 0.06, 0.065];
const SOUTH_ASIA = new Set(['BGD', 'IND', 'PAK', 'LKA', 'NPL', 'BTN']);
const YELLOW_CENTRE = new Set(['USA', 'CAN', 'MEX', 'BRA', 'ARG', 'CHL', 'COL', 'PER', 'VEN', 'ECU', 'BOL', 'PRY', 'URY', 'GTM', 'HND', 'SLV', 'NIC', 'CRI', 'PAN', 'CUB', 'DOM', 'PRI']);
// mean brightness (linear) of the surface materials, so a texture only adds relative detail
const MEAN = { asphalt_02: 0.101, asphalt_04: 0.226, park_dirt: 0.139, concrete_pavers: 0.118 };
const LUM = vec3(0.3, 0.59, 0.11);

const rnd01 = (i, k = 0) => { const v = Math.sin(i * 12.9898 + k * 78.233 + 1.7) * 43758.5453; return v - Math.floor(v); };
function mulberry(a) {
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Pushes triangle a-b-c so that it faces up, whatever order the corners came in. Slivers (< 20 cm2 in plan) are dropped. */
function triUp(P, idx, a, b, c) {
  const ax = P[a * 3], az = P[a * 3 + 2];
  const ny = (P[b * 3 + 2] - az) * (P[c * 3] - ax) - (P[b * 3] - ax) * (P[c * 3 + 2] - az);
  if (ny > 4e-3) idx.push(a, b, c); else if (ny < -4e-3) idx.push(a, c, b);
}
const quadUp = (P, idx, a, b, c, d) => { triUp(P, idx, a, b, c); triUp(P, idx, b, d, c); };

/** Pushes the upright quad a-b-c-d (a loop) so that it faces the horizontal direction (nx, nz). */
function quadFacing(P, idx, a, b, c, d, nx, nz) {
  const ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2];
  const vx = P[c * 3] - P[a * 3], vy = P[c * 3 + 1] - P[a * 3 + 1], vz = P[c * 3 + 2] - P[a * 3 + 2];
  if ((uy * vz - uz * vy) * nx + (ux * vy - uy * vx) * nz >= 0) idx.push(a, b, c, a, c, d); else idx.push(a, c, b, a, d, c);
}

// ---- materials ---------------------------------------------------------------------------------

const turned = (xz, angle, tile) => {
  const c = Math.cos(angle) / tile, s = Math.sin(angle) / tile;
  return vec2(xz.x.mul(c).sub(xz.y.mul(s)), xz.x.mul(s).add(xz.y.mul(c)));
};
const nearCam = (city) => smoothstep(220.0, 620.0, positionLocal.sub(city.uCam).length()).oneMinus();

/** Carriageway. The vertex colour is the albedo (so the congestion tint shows as written); the photo adds detail. */
function surfaceMaterial(city, kind) {
  const low = city.app.quality.tier === 'low', dirt = kind === 'dirt';
  const name = kind === 'major' ? 'asphalt_02' : kind === 'minor' ? 'asphalt_04' : 'park_dirt';
  const tx = pbr(name, { normal: !low, arm: !low });
  const xz = positionLocal.xz;
  // turned so the repeat never lines up with a street; tighter tiling for street-level sharpness
  const tuv = turned(xz, kind === 'major' ? 0.47 : kind === 'minor' ? -0.83 : 0.31, dirt ? 2.6 : 3.2);
  const tuvMicro = tuv.mul(3.7);
  const tuvGrain = tuv.mul(10.5);
  const tone = attribute('color', 'vec3');
  const road = attribute('aRoad', 'vec4');         // lateral position, half width, 1 / lane width, lane origin
  const surf = attribute('aSurf', 'vec2');         // distance along the stretch (+ a random start), wear 0..1
  const near = nearCam(city);
  const camD = positionLocal.sub(city.uCam).length();
  const close = smoothstep(30.0, 140.0, camD).oneMinus();
  const walkClose = smoothstep(5.0, 35.0, camD).oneMinus();

  const detail = dot(texture(tx.map, tuv).rgb, LUM).div(MEAN[name]).clamp(0.42, 1.9);
  const micro = dot(texture(tx.map, tuvMicro).rgb, LUM).div(MEAN[name]).clamp(0.65, 1.45);
  const grain = dot(texture(tx.map, tuvGrain).rgb, LUM).div(MEAN[name]).clamp(0.72, 1.35);
  const combinedDetail = detail.mul(mix(float(1.0), micro, close.mul(0.55))).mul(mix(float(1.0), grain, walkClose.mul(0.5)));
  const n = texture(smoothNoise(), xz.div(53.0));  // r: 13 m blobs, g: 4 m, b: 1.3 m
  let alb = tone.mul(dirt ? 1.0 : 0.84).mul(mix(float(1.0), combinedDetail, near.mul(dirt ? 0.82 : 0.85).add(0.18)));
  alb = alb.mul(n.r.sub(0.5).mul(0.32).add(1.0)).mul(n.g.sub(0.5).mul(0.16).add(1.0));

  const al = abs(road.x), wear = surf.y;
  if (!dirt) {
    // tyres polish two dark paths per lane and oil drips between them
    const lane = fract(al.sub(road.w).mul(road.z));
    const has = step(0.001, road.z).mul(wear);
    const track = smoothstep(0.04, 0.17, abs(abs(lane.sub(0.5)).sub(0.23))).oneMinus();
    const oil = smoothstep(0.0, 0.11, abs(lane.sub(0.5))).oneMinus();
    alb = alb.mul(track.mul(has).mul(n.g.mul(0.6).add(0.45)).mul(0.2).oneMinus()).mul(oil.mul(has).mul(0.09).oneMinus());
    // dust and sand collect along the kerb
    const edge = smoothstep(road.y.sub(1.5), road.y.sub(0.1), al).mul(n.b.mul(0.8).add(0.5));
    alb = mix(alb, alb.mul(1.2).add(vec3(0.032, 0.027, 0.018)), edge.mul(0.6));
    // utility cuts: rectangles of newer or older asphalt
    const cell = floor(surf.x.div(5.5)).mul(17.0).add(floor(road.x.add(road.y).div(1.9)).mul(3.0)).add(11.0);
    const patch = step(wear.mul(0.085).oneMinus(), hash(cell));
    alb = alb.mul(mix(float(1.0), mix(float(0.74), float(1.13), hash(cell.add(7919.0))), patch));
  } else {
    // the middle of a trodden path is paler than its edges
    alb = alb.mul(smoothstep(road.y.mul(0.25), road.y, al).mul(0.22).oneMinus());
  }

  const arm = !low && tx.armMap ? texture(tx.armMap, tuv) : null;
  if (arm) alb = alb.mul(mix(float(1.0), arm.r.mul(0.55).add(0.45), near));

  const s = weatherSurface(city, alb.max(0.0), { puddles: dirt ? 0.8 : 1, wetDark: dirt ? 0.55 : 0.5, gloss: dirt ? 0.03 : 0.13 });
  const mat = new THREE.MeshPhongNodeMaterial({ polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  mat.colorNode = s.color;
  mat.specularNode = arm ? s.specular.mul(arm.g.oneMinus().mul(0.85).add(0.35)) : s.specular;
  mat.shininessNode = arm ? s.shininess.mul(arm.g.oneMinus().mul(0.75).add(0.5)) : s.shininess;
  if (!low) {
    const tilt1 = texture(tx.normalMap, tuv).rg.sub(0.502).mul(near.mul(dirt ? 2.6 : 2.5));
    const tilt2 = texture(tx.normalMap, tuvMicro).rg.sub(0.502).mul(close.mul(dirt ? 1.2 : 1.4));
    const tilt3 = texture(tx.normalMap, tuvGrain).rg.sub(0.502).mul(walkClose.mul(1.1));
    const tilt = tilt1.add(tilt2).add(tilt3);
    mat.normalNode = transformNormalToView(normalize(vec3(normalLocal.x.add(tilt.x), normalLocal.y, normalLocal.z.add(tilt.y))));
  }
  return mat;
}

/** Paint and small flat detail. `mk` = colour + wear: worn paint lets the asphalt show through in patches. */
function marksMaterial(city) {
  const xz = positionLocal.xz;
  const mk = attribute('mk', 'vec4');
  const n = texture(smoothNoise(), xz.div(8.3));   // r: 2 m, g: 0.7 m, b: 0.2 m
  const lo = mk.w.mul(0.45).sub(0.12);
  const cover = smoothstep(lo, lo.add(0.2), n.g.mul(0.55).add(n.b.mul(0.45)));
  const alb = mix(vec3(0.14, 0.14, 0.135), mk.rgb.mul(1.12), cover).mul(n.r.mul(0.18).add(0.9));
  const s = weatherSurface(city, alb, { puddles: 1, wetDark: 0.28, gloss: 0.18 });
  const mat = new THREE.MeshPhongNodeMaterial({ polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8 });
  mat.colorNode = s.color;
  mat.specularNode = s.specular;
  mat.shininessNode = s.shininess;
  return mat;
}

/** Footpaths, kerbs and medians. `fp` = distance from the kerb line, distance along, painted kerb 0/1, tone. */
function pavementMaterial(city, paintColor) {
  const low = city.app.quality.tier === 'low';
  const tx = pbr('concrete_pavers', { normal: !low, arm: !low });
  const xz = positionLocal.xz;
  const fp = attribute('fp', 'vec4');
  const near = nearCam(city);
  const puv = turned(xz, 0.35, 2.1);
  const t = texture(tx.map, puv).rgb.div(MEAN.concrete_pavers);
  const pArm = !low && tx.armMap ? texture(tx.armMap, puv) : null;
  const tl = dot(t, LUM);
  const n = texture(smoothNoise(), xz.div(31.0));
  const fade = near.mul(0.82).add(0.2);
  // Dhaka lays its footpaths in red brick, under a film of dust
  const ground = city.dhaka ? mix(vec3(0.36, 0.2, 0.135), vec3(0.34, 0.3, 0.25), smoothstep(0.35, 0.7, n.g.mul(0.6).add(n.r.mul(0.4)))) : vec3(0.32, 0.305, 0.285);
  const pave = ground.mul(mix(vec3(1.0), mix(vec3(tl), t, 0.55), fade));
  // kerb stones: plain concrete, or painted in blocks where that is the custom
  const kerb = step(fp.x, float(0.3));
  const block = step(0.5, fract(fp.y.div(2.4)));
  const paint = mix(vec3(0.04, 0.04, 0.045), vec3(paintColor[0], paintColor[1], paintColor[2]), block);
  const kept = smoothstep(0.22, 0.5, n.g.mul(0.5).add(n.b.mul(0.5))).mul(fp.z);
  const stone = mix(vec3(0.38, 0.37, 0.35).mul(mix(float(1.0), tl, fade.mul(0.65))), paint, kept);
  let alb = mix(pave, stone, kerb).mul(fp.w).mul(n.r.mul(0.28).add(0.86));
  if (pArm) alb = alb.mul(mix(float(1.0), pArm.r.mul(0.55).add(0.45), near));
  const s = weatherSurface(city, alb, { puddles: 0, wetDark: 0.32, gloss: 0.09 });
  const mat = new THREE.MeshPhongNodeMaterial({ polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
  mat.colorNode = s.color;
  mat.specularNode = pArm ? s.specular.mul(pArm.g.oneMinus().mul(0.8).add(0.4)) : s.specular;
  mat.shininessNode = s.shininess;
  if (!low) {
    const tilt = texture(tx.normalMap, puv).rg.sub(0.502).mul(near.mul(2.1));
    mat.normalNode = transformNormalToView(normalize(vec3(normalLocal.x.add(tilt.x), normalLocal.y, normalLocal.z.add(tilt.y))));
  }
  return mat;
}

// ---- barricade model -----------------------------------------------------------------------------

/** One 2.2 m unit: striped boards on two posts, with a traffic cone in front and behind. Faces +z. */
function barricadeGeometry() {
  const pos = [], nrm = [], col = [], idx = [];
  const add = (g, c) => {
    const base = pos.length / 3, p = g.attributes.position, n = g.attributes.normal;
    for (let i = 0; i < p.count; i++) { pos.push(p.getX(i), p.getY(i), p.getZ(i)); nrm.push(n.getX(i), n.getY(i), n.getZ(i)); col.push(c[0], c[1], c[2]); }
    for (let i = 0; i < g.index.count; i++) idx.push(base + g.index.getX(i));
    g.dispose();
  };
  const box = (w, h, d, x, y, z, c) => { const g = new THREE.BoxGeometry(w, h, d); g.translate(x, y, z); add(g, c); };
  const RED = [0.72, 0.05, 0.04], WH = [0.86, 0.86, 0.83], STEEL = [0.2, 0.2, 0.21], ORANGE = [0.9, 0.27, 0.03];
  for (const y of [0.98, 0.62]) for (let k = 0; k < 6; k++) box(2.0 / 6, 0.22, 0.045, -1 + (k + 0.5) * (2.0 / 6), y, 0, (k + (y > 0.8 ? 0 : 1)) % 2 ? WH : RED);
  for (const x of [-0.84, 0.84]) { box(0.07, 1.12, 0.07, x, 0.56, -0.05, STEEL); box(0.09, 0.06, 0.8, x, 0.03, -0.05, STEEL); }
  for (const [x, z] of [[-0.55, 1.4], [0.6, -1.5]]) {
    box(0.4, 0.035, 0.4, x, 0.018, z, ORANGE);
    let y = 0.035;
    for (const [r0, r1, h, c] of [[0.15, 0.11, 0.2, ORANGE], [0.11, 0.08, 0.14, WH], [0.08, 0.035, 0.2, ORANGE]]) {
      const g = new THREE.CylinderGeometry(r1, r0, h, 8, 1, true);
      g.translate(x, y + h / 2, z);
      add(g, c);
      y += h;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  return g;
}

// ---- the builder ---------------------------------------------------------------------------------

export class RoadVisuals {
  constructor(roads) {
    this.roads = roads;
    this.city = roads.city;
    const tier = this.tier = this.city.app.quality.tier;
    this.step = tier === 'low' ? 16 : tier === 'medium' ? 12 : 10;      // longest stretch between cross-sections (m)
    this.southAsia = SOUTH_ASIA.has(roads.country);
    this.centre = YELLOW_CENTRE.has(roads.country) ? YELLOW : WHITE;
    this.junctions = [];
    this.nodeCross = [];               // mapped footways that cross a street at a shared node
    this.stats = { asphalt: 0, pavement: 0, marks: 0 };
    this._P = { x: 0, z: 0, dx: 1, dz: 0 };
    this._S = { x: 0, z: 0, rx: 0, rz: 1 };

    this._plan();
    this._buildAsphalt();
    // the rest is decoration: a failure there must not take the streets (or the city) down
    try { this._planPavements(); this._buildPavements(); } catch (e) { console.warn('roads: footpaths failed', e); }
    try { this._buildMarks(); } catch (e) { console.warn('roads: markings failed', e); }
    this._buildBarriers();
    // mapped pedestrian crossings arrive later with the detailed map data
    this.city.on?.('realdata', () => { try { this._buildMarks(); } catch (e) { console.warn('roads: markings failed', e); } });
  }

  // ---- layout: where every stretch ends and what its end looks like ---------------------------

  _plan() {
    const R = this.roads, P = this._P;
    for (const s of R.segs) {
      s.vis = {
        d: [0, 0],                       // setback from each end node (the junction surface covers it)
        end: ['end', 'end'],             // 'end' | 'under' | 'pass' | 'junction' | 'through' | 'signal'
        mit: [null, null],               // mitred right vector where the street just continues
        xs: null, fw: null, jit: (s.id % 5) * 0.003, rnd: rnd01(s.id) * 900,
        ov: [[null, null], [null, null]], cap: [[true, true], [true, true]], zebra: [],
      };
      // a footway of unknown surface: paved between buildings, trodden earth across grass
      if (!s.car && !s.unpaved && s.surface !== 'paved') s.unpaved = this._looksUnpaved(s);
    }
    for (const n of R.nodes) {
      const arms = [], seen = new Set();
      for (const seg of n.segs) {
        let e = seg.a === n ? 0 : 1;
        if (seg.a === n && seg.b === n) { e = seen.has(seg) ? 1 : 0; seen.add(seg); }
        const q = Math.min(seg.len * 0.5, 6);
        R.pointOnSeg(seg, e === 0 ? q : seg.len - q, P);
        let ux = P.x - n.x, uz = P.z - n.z;
        const L = Math.hypot(ux, uz);
        if (L > 0.05) { ux /= L; uz /= L; } else { ux = e === 0 ? P.dx : -P.dx; uz = e === 0 ? P.dz : -P.dz; }
        arms.push({ seg, e, ux, uz, ang: Math.atan2(uz, ux), hw: seg.width / 2, d: 0, tp: 0, tm: 0 });
      }
      // a footpath that meets a street simply runs underneath it
      const car = arms.filter((a) => a.seg.car);
      const use = car.length ? car : arms;
      for (const a of arms) if (use.indexOf(a) < 0) a.seg.vis.end[a.e] = 'under';
      if (use.length < 2) continue;

      if (use.length === 2) {
        const [A, B] = use;
        // two footway arms leaving a street to either side: a pedestrian crossing
        const side = arms.filter((a) => !a.seg.car && Math.abs(a.ux * A.ux + a.uz * A.uz) < 0.6);
        if (car.length === 2 && side.some((a) => side.some((b) => a.ux * b.ux + a.uz * b.uz < -0.5))) this.nodeCross.push([A, B]);
        for (const [me, ot] of [[A, B], [B, A]]) {
          const sg = me.e === 0 ? 1 : -1;
          const d1x = sg * me.ux, d1z = sg * me.uz, d2x = -sg * ot.ux, d2z = -sg * ot.uz;
          let rx = -d1z - d2z, rz = d1x + d2x;
          const L = Math.hypot(rx, rz);
          me.seg.vis.end[me.e] = 'pass';
          if (L < 0.35) continue;                                   // a hairpin: leave the end square
          rx /= L; rz /= L;
          const k = 1 / Math.max(0.55, rx * -d1z + rz * d1x);
          me.seg.vis.mit[me.e] = [rx * k, rz * k];
        }
        continue;
      }

      use.sort((a, b) => a.ang - b.ang);
      const m = use.length, pairs = [];
      for (let k = 0; k < m; k++) {
        const i = use[k], j = use[(k + 1) % m];
        let phi = j.ang - i.ang;
        if (k === m - 1) phi += Math.PI * 2;
        const sn = Math.sin(phi), cs = Math.cos(phi);
        const pr = { i, j, phi, sn, cs, t: -1, s: -1, ok: false };
        // where the facing edges of two neighbouring arms cross
        if (sn > 0.05) {
          const t = (j.hw + i.hw * cs) / sn, s = (i.hw + j.hw * cs) / sn;
          if (t > 0 && s > 0) { pr.t = t; pr.s = s; i.tp = t; j.tm = s; }
        }
        pairs.push(pr);
      }
      const sig = !!n.signal;
      let through = null;
      if (!sig && car.length) {
        const top = Math.max(...use.map((a) => a.seg.rank));
        const tops = use.filter((a) => a.seg.rank === top);
        if (tops.length === 2 && top >= 2 && tops[0].ux * tops[1].ux + tops[0].uz * tops[1].uz < -0.85
          && tops[0].seg.lanes === tops[1].seg.lanes && !tops[0].seg.oneway === !tops[1].seg.oneway) through = tops;
      }
      for (const a of use) {
        a.d = Math.min(0.45 * a.seg.len, 16, Math.max(1, a.tp, a.tm));
        a.seg.vis.d[a.e] = a.d;
        a.seg.vis.end[a.e] = sig ? 'signal' : through && through.indexOf(a) >= 0 ? 'through' : 'junction';
      }
      for (const pr of pairs) pr.ok = pr.t > 0 && pr.t <= pr.i.d + 0.02 && pr.s <= pr.j.d + 0.02;
      this.junctions.push({ n, arms: use, pairs });
    }
    for (const s of R.segs) this._sections(s);
  }

  /** Cross-sections of a stretch between its setbacks: position, (mitred) right vector, arc position. */
  _sections(seg) {
    const V = seg.vis, pts = seg.pts, cum = seg.cum, nv = cum.length, P = this._P, R = this.roads;
    const s0 = V.d[0], s1 = Math.max(s0 + 0.05, seg.len - V.d[1]);
    const list = [[s0, -1]];
    // polyline vertices that barely bend the line are left out (cars and paint stay within a hand's width)
    const tol = seg.car ? 0.1 : 0.3;
    let last = 0;
    for (let v = 1; v < nv - 1; v++) {
      if (cum[v] <= s0 + 0.4) { last = v; continue; }
      if (cum[v] >= s1 - 0.4) break;
      const ax = pts[last * 2], az = pts[last * 2 + 1], dx = pts[v * 2 + 2] - ax, dz = pts[v * 2 + 3] - az, L = Math.hypot(dx, dz) || 1;
      let keep = false;
      for (let q = last + 1; q <= v && !keep; q++) keep = Math.abs((pts[q * 2] - ax) * dz - (pts[q * 2 + 1] - az) * dx) > tol * L;
      if (keep) { list.push([cum[v], v]); last = v; }
    }
    list.push([s1, -1]);
    const all = [];
    for (let k = 0; k < list.length; k++) {
      all.push(list[k]);
      if (k + 1 === list.length) break;
      const gap = list[k + 1][0] - list[k][0], m = Math.ceil(gap / this.step);
      for (let q = 1; q < m; q++) all.push([list[k][0] + (gap * q) / m, -1]);
    }
    const n = all.length;
    const X = V.xs = { n, s: new Float32Array(n), x: new Float32Array(n), z: new Float32Array(n), rx: new Float32Array(n), rz: new Float32Array(n) };
    for (let i = 0; i < n; i++) {
      const [s, v] = all[i];
      X.s[i] = s;
      if (v < 0) {
        R.pointOnSeg(seg, s, P);
        X.x[i] = P.x; X.z[i] = P.z; X.rx[i] = -P.dz; X.rz[i] = P.dx;
        continue;
      }
      // a bend of the polyline: mitre the two spans
      const x = pts[v * 2], z = pts[v * 2 + 1];
      let ax = x - pts[v * 2 - 2], az = z - pts[v * 2 - 1], bx = pts[v * 2 + 2] - x, bz = pts[v * 2 + 3] - z;
      const la = Math.hypot(ax, az) || 1, lb = Math.hypot(bx, bz) || 1;
      ax /= la; az /= la; bx /= lb; bz /= lb;
      let mx = ax + bx, mz = az + bz;
      const lm = Math.hypot(mx, mz);
      if (lm < 0.35) { mx = bx; mz = bz; } else { mx /= lm; mz /= lm; }
      const k = 1 / Math.max(0.55, mx * bx + mz * bz);
      X.x[i] = x; X.z[i] = z; X.rx[i] = -mz * k; X.rz[i] = mx * k;
    }
    if (V.mit[0]) { X.rx[0] = V.mit[0][0]; X.rz[0] = V.mit[0][1]; }
    if (V.mit[1]) { X.rx[n - 1] = V.mit[1][0]; X.rz[n - 1] = V.mit[1][1]; }
  }

  /** Centre point and right vector of a stretch at arc position s (also inside the setbacks). */
  _at(seg, s, o = this._S) {
    const X = seg.vis.xs, n = X.n;
    if (s < X.s[0] - 1e-3 || s > X.s[n - 1] + 1e-3) {
      const P = this.roads.pointOnSeg(seg, Math.min(seg.len, Math.max(0, s)), this._P);
      o.x = P.x; o.z = P.z; o.rx = -P.dz; o.rz = P.dx;
      return o;
    }
    let i = 0;
    while (i < n - 2 && X.s[i + 1] < s) i++;
    const t = Math.min(1, Math.max(0, (s - X.s[i]) / (X.s[i + 1] - X.s[i] || 1)));
    o.x = X.x[i] + (X.x[i + 1] - X.x[i]) * t; o.z = X.z[i] + (X.z[i + 1] - X.z[i]) * t;
    o.rx = X.rx[i] + (X.rx[i + 1] - X.rx[i]) * t; o.rz = X.rz[i] + (X.rz[i + 1] - X.rz[i]) * t;
    return o;
  }

  /** Does the ground beside a footway look like grass or soil? (from the ground's material map) */
  _looksUnpaved(seg) {
    const G = this.city.groundSys;
    if (!G?.classAt) return false;
    let soft = 0;
    for (const f of [0.25, 0.5, 0.75]) {
      const P = this.roads.pointOnSeg(seg, seg.len * f, this._P);
      for (const sg of [-3, 3]) { const c = G.classAt(P.x - P.dz * sg, P.z + P.dx * sg); if (c === 'grass' || c === 'soil') soft++; }
    }
    return soft >= 4;
  }

  _kind(seg) { return seg.unpaved ? 'dirt' : seg.rank >= 3 ? 'major' : 'minor'; }

  _tone(seg) {
    const k = 0.94 + rnd01(seg.id, 1) * 0.12;
    if (!seg.car) return seg.cls === 'track' ? [0.34 * k, 0.285 * k, 0.21 * k] : seg.unpaved ? [0.4 * k, 0.36 * k, 0.295 * k] : [0.33 * k, 0.315 * k, 0.29 * k];
    if (seg.unpaved) return [0.37 * k, 0.315 * k, 0.24 * k];
    // now and then a stretch has been resurfaced
    const g = seg.base * k * (seg.rank <= 2 && rnd01(seg.id, 2) < 0.1 ? 0.8 : 1);
    return seg.rank >= 3 ? [g, g, g * 1.02] : [g * 1.02, g, g * 0.96];
  }

  // ---- asphalt -----------------------------------------------------------------------------------

  _buildAsphalt() {
    const city = this.city, R = this.roads;
    const H = (x, z) => city.heightAt(x, z);
    const pos = [], col = [], road = [], surf = [];
    const idx = { major: [], minor: [], dirt: [] };
    let nv = 0;
    const av = (x, y, z, c, lat, hw, ilw, shift, s, wear) => { pos.push(x, y, z); col.push(c[0], c[1], c[2]); road.push(lat, hw, ilw, shift); surf.push(s, wear); return nv++; };

    for (const seg of R.segs.slice().sort((a, b) => a.rank - b.rank)) {
      const V = seg.vis, X = V.xs, hw = seg.width / 2, lift = seg.lift + V.jit, c = this._tone(seg), ix = idx[this._kind(seg)];
      let ilw = 0, shift = 0;
      if (seg.car && !seg.unpaved && seg.laneW > 0.5) { ilw = 1 / seg.laneW; shift = !seg.oneway ? seg.median / 2 : seg.lanes % 2 ? seg.laneW / 2 : 0; }
      const wear = !seg.car ? 0 : seg.rank >= 4 ? 0.55 : seg.rank === 3 ? 0.65 : seg.rank === 2 ? 0.8 : 1;
      seg.vStart = nv;
      for (let i = 0; i < X.n; i++) {
        const rx = X.rx[i] * hw, rz = X.rz[i] * hw, lx = X.x[i] - rx, lz = X.z[i] - rz, qx = X.x[i] + rx, qz = X.z[i] + rz;
        const a = av(lx, H(lx, lz) + lift, lz, c, -hw, hw, ilw, shift, X.s[i] + V.rnd, wear);
        av(qx, H(qx, qz) + lift, qz, c, hw, hw, ilw, shift, X.s[i] + V.rnd, wear);
        if (i) quadUp(pos, ix, a - 2, a - 1, a, a + 1);
      }
      seg.vCount = nv - seg.vStart;
    }

    // junction surfaces: a fan from the node over the ends of its arms and the corners between them
    for (const J of this.junctions) {
      const { n, arms, pairs } = J;
      const top = arms.reduce((a, b) => (b.seg.rank > a.seg.rank ? b : a)).seg;
      const ix = idx[this._kind(top)], ct = this._tone(top), sv = rnd01(n.id, 3) * 900;
      const ring = [];
      for (let k = 0; k < arms.length; k++) {
        const a = arms[k], seg = a.seg, X = seg.vis.xs, i = a.e === 0 ? 0 : X.n - 1, sg = a.e === 0 ? 1 : -1;
        const lift = seg.lift + seg.vis.jit, c = this._kind(seg) === this._kind(top) ? this._tone(seg) : ct;
        // unit vector to the arm's right as seen from the node, and its two corners
        a.rx = X.rx[i] * sg; a.rz = X.rz[i] * sg; a.lift = lift;
        a.mx = X.x[i] - a.rx * a.hw; a.mz = X.z[i] - a.rz * a.hw;
        a.qx = X.x[i] + a.rx * a.hw; a.qz = X.z[i] + a.rz * a.hw;
        ring.push(av(a.mx, H(a.mx, a.mz) + lift, a.mz, c, 0, 50, 0, 0, sv, 0));
        ring.push(av(a.qx, H(a.qx, a.qz) + lift, a.qz, c, 0, 50, 0, 0, sv, 0));
        const pr = pairs[k];
        if (pr.ok) {
          pr.x = n.x - a.uz * a.hw + a.ux * pr.t; pr.z = n.z + a.ux * a.hw + a.uz * pr.t;
          // as high as the nearer of the two arm ends, so no step opens next to it
          const far = Math.max(0, a.d - pr.t) > Math.max(0, pr.j.d - pr.s);
          pr.lift = far ? pr.j.seg.lift + pr.j.seg.vis.jit : lift;
          // usually the arm ends right at this corner: then its own vertex already is the corner
          if (Math.hypot(pr.x - a.qx, pr.z - a.qz) > 0.15) ring.push(av(pr.x, H(pr.x, pr.z) + pr.lift, pr.z, ct, 0, 50, 0, 0, sv, 0));
        }
      }
      const cv = av(n.x, H(n.x, n.z) + top.lift + 0.012, n.z, ct, 0, 50, 0, 0, sv, 0);
      for (let q = 0; q < ring.length; q++) triUp(pos, ix, cv, ring[q], ring[(q + 1) % ring.length]);
    }

    if (!nv) { for (let k = 0; k < 3; k++) av(0, -500, 0, [0, 0, 0], 0, 1, 0, 0, 0, 0); idx.minor.push(0, 1, 2); }   // an empty patch still needs a buffer
    const nrm = new Float32Array(nv * 3);
    for (let i = 1; i < nrm.length; i += 3) nrm[i] = 1;
    const attrs = {
      position: new THREE.Float32BufferAttribute(pos, 3), normal: new THREE.BufferAttribute(nrm, 3),
      color: new THREE.Float32BufferAttribute(col, 3), aRoad: new THREE.Float32BufferAttribute(road, 4), aSurf: new THREE.Float32BufferAttribute(surf, 2),
    };
    // three index lists over one vertex pool: each surface type samples only its own photo
    this.surfaces = [];
    for (const kind of ['minor', 'major', 'dirt']) {
      if (!idx[kind].length) continue;
      const g = new THREE.BufferGeometry();
      for (const k in attrs) g.setAttribute(k, attrs[k]);
      g.setIndex(idx[kind]);
      const mesh = new THREE.Mesh(g, surfaceMaterial(city, kind));
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.renderOrder = 1;
      city.group.add(mesh);
      this.surfaces.push(mesh);
      this.stats.asphalt += idx[kind].length / 3;
    }
    this.mesh = this.surfaces[0];
    this.baseColors = Float32Array.from(col);
  }

  // ---- footpaths, kerbs, medians ----------------------------------------------------------------------

  /** True where a footpath cannot go: off the map, inside a building, or on another carriageway. */
  _blocked(x, z, seg) {
    const city = this.city, R = this.roads;
    if (!city.inside(x, z, 0.5)) return true;
    if (city.buildings?.at?.(x, z)) return true;
    // spans are indexed with 8 m of padding, so the point's own cell holds every carriageway that can cover it
    const cell = R.grid.get(Math.floor(x / R.cell) * 4096 + Math.floor(z / R.cell));
    if (!cell) return false;
    for (const { seg: o, i } of cell) {
      if (o === seg || !o.car) continue;
      const ax = o.pts[i * 2], az = o.pts[i * 2 + 1], dx = o.pts[i * 2 + 2] - ax, dz = o.pts[i * 2 + 3] - az, L2 = dx * dx + dz * dz || 1;
      const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / L2));
      if (Math.hypot(x - ax - dx * t, z - az - dz * t) < o.width / 2 - 0.3) return true;
    }
    return false;
  }

  /**
   * A mapped footway (a sidewalk drawn as its own line) running along the street: returns how far from the
   * street's centre line it lies, or 0. (x, z) = centre point, (rx, rz) = unit vector towards that side.
   */
  _pathAlong(x, z, rx, rz, from) {
    const R = this.roads;
    for (let lat = from + 0.8; lat < from + 7.5; lat += 1.3) {
      const px = x + rx * lat, pz = z + rz * lat;
      const cell = R.grid.get(Math.floor(px / R.cell) * 4096 + Math.floor(pz / R.cell));
      if (!cell) continue;
      for (const { seg: o, i } of cell) {
        if (o.car || o.unpaved) continue;
        const ax = o.pts[i * 2], az = o.pts[i * 2 + 1], ox = o.pts[i * 2 + 2] - ax, oz = o.pts[i * 2 + 3] - az, L2 = ox * ox + oz * oz || 1;
        const t = Math.min(1, Math.max(0, ((px - ax) * ox + (pz - az) * oz) / L2));
        const qx = ax + ox * t - x, qz = az + oz * t - z;
        // close to this sample and running the same way as the street (rx, rz is across it)
        if (Math.hypot(qx - rx * lat, qz - rz * lat) < 0.9 && Math.abs(ox * rx + oz * rz) < 0.5 * Math.sqrt(L2)) return qx * rx + qz * rz;
      }
    }
    return 0;
  }

  _hasPavement(seg) {
    return seg.car && !seg.unpaved && seg.brunnel !== 'tunnel' && seg.rank >= (this.tier === 'low' ? 2 : 1) && seg.len > 3;
  }

  /** Footpath width at every cross-section and side (0 = left, 1 = right), and seg.walk for the pedestrians. */
  _planPavements() {
    const R = this.roads;
    for (const seg of R.segs) {
      if (!this._hasPavement(seg)) continue;
      const V = seg.vis, X = V.xs, n = X.n, hw = seg.width / 2;
      const F = seg.rank >= 4 ? 2.4 : seg.rank >= 2 ? 2.0 : 1.5;
      V.fw = [new Float32Array(n), new Float32Array(n)];
      for (let side = 0; side < 2; side++) {
        const sg = side ? 1 : -1, w = V.fw[side];
        for (let i = 0; i < n; i++) {
          const x = X.x[i], z = X.z[i], rx = X.rx[i] * sg, rz = X.rz[i] * sg;
          const free = (lat) => !this._blocked(x + rx * lat, z + rz * lat, seg);
          w[i] = !free(hw + 0.6) ? 0 : free(hw + F + 0.3) ? F : free(hw + 1.3) ? 1 : 0;
          if (!w[i]) continue;
          // where the sidewalk is mapped as a line of its own, pave from the kerb out to it
          const rl = Math.hypot(rx, rz) || 1, at = this._pathAlong(x, z, rx / rl, rz / rl, hw) / rl;
          if (at > hw + 1 && free((hw + at) / 2)) w[i] = free(at + 0.7) ? at + 1 - hw : free(at) ? at + 0.3 - hw : w[i];
        }
        // something may stick out between two free cross-sections
        for (let i = 0; i + 1 < n; i++) {
          if (!(w[i] > 0 && w[i + 1] > 0) || X.s[i + 1] - X.s[i] < 5) continue;
          const mx = (X.x[i] + X.x[i + 1]) / 2, mz = (X.z[i] + X.z[i + 1]) / 2, rx = (X.rx[i] + X.rx[i + 1]) / 2 * sg, rz = (X.rz[i] + X.rz[i + 1]) / 2 * sg;
          const lat = hw + Math.min(w[i], w[i + 1]) * 0.6;
          if (this._blocked(mx + rx * lat, mz + rz * lat, seg)) w[i] = w[i + 1] = 0;
        }
      }
    }
    // where a street simply continues, both stretches end with the same width
    for (const n of R.nodes) {
      const arms = [];
      for (const seg of n.segs) {
        if (!seg.vis.fw) continue;
        if (seg.a === n && seg.vis.end[0] === 'pass') arms.push([seg, 0]);
        if (seg.b === n && seg.vis.end[1] === 'pass') arms.push([seg, 1]);
      }
      if (arms.length !== 2) continue;
      const [[sa, ea], [sb, eb]] = arms;
      const ia = ea === 0 ? 0 : sa.vis.xs.n - 1, ib = eb === 0 ? 0 : sb.vis.xs.n - 1;
      for (let side = 0; side < 2; side++) {
        // the same side of the street is the other side of a stretch that runs the opposite way
        const sideB = ea !== eb ? side : 1 - side;
        const w = Math.min(sa.vis.fw[side][ia], sb.vis.fw[sideB][ib]);
        sa.vis.fw[side][ia] = w; sb.vis.fw[sideB][ib] = w;
        sa.vis.cap[ea][side] = false; sb.vis.cap[eb][sideB] = false;
      }
    }
    for (const seg of R.segs) {
      const fw = seg.vis.fw;
      if (!fw) continue;
      let sum = 0, cnt = 0;
      const share = [0, 0];
      for (let side = 0; side < 2; side++) {
        for (const w of fw[side]) if (w > 0) { sum += w; cnt++; share[side]++; }
        share[side] /= fw[side].length;
      }
      if (cnt < fw[0].length) continue;                                   // less than half of both sides: walk beside the road
      const w = sum / cnt;
      seg.walk = { off: seg.width / 2 + w / 2, h: KERB_H, w, left: share[0] >= 0.6, right: share[1] >= 0.6 };
    }
  }

  _buildPavements() {
    const city = this.city, R = this.roads;
    const H = (x, z) => city.heightAt(x, z);
    const pos = [], nrm = [], fp = [], idx = [];
    let nv = 0;
    const fv = (x, y, z, nx, ny, nz, across, along, paint, tone) => { pos.push(x, y, z); nrm.push(nx, ny, nz); fp.push(across, along, paint, tone); return nv++; };
    const DROP = KERB_H + 0.04;
    /** Kerb face between two points on the kerb line (given at footpath height), facing (nx, nz). */
    const kerbFace = (ax, ay, az, bx, by, bz, nx, nz, along, paint, tone) => {
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.05) return;
      const a = fv(ax, ay, az, nx, 0, nz, 0, along, paint, tone), b = fv(bx, by, bz, nx, 0, nz, 0, along + len, paint, tone);
      const c = fv(bx, by - DROP, bz, nx, 0, nz, 0, along + len, paint, tone), d = fv(ax, ay - DROP, az, nx, 0, nz, 0, along, paint, tone);
      quadFacing(pos, idx, a, b, c, d, nx, nz);
    };

    // corners: where two arms of a junction meet, their footpaths are mitred (or bridged where the street runs straight on)
    for (const J of this.junctions) {
      const { n, pairs } = J;
      for (const pr of pairs) {
        const { i, j } = pr, si = i.seg, sj = j.seg;
        if (!si.vis.fw || !sj.vis.fw) continue;
        // the arm's right-hand side is the stretch's right side only when the stretch starts here
        const sideI = i.e === 0 ? 1 : 0, sideJ = j.e === 0 ? 0 : 1;
        const ii = i.e === 0 ? 0 : si.vis.xs.n - 1, ij = j.e === 0 ? 0 : sj.vis.xs.n - 1;
        const fi = si.vis.fw[sideI][ii], fj = sj.vis.fw[sideJ][ij];
        if (!(fi > 0 && fj > 0)) continue;
        const paint = this.southAsia && Math.max(si.rank, sj.rank) >= 3 ? 1 : 0, tone = 1;
        const li = i.lift + KERB_H, lj = j.lift + KERB_H, lx = (pr.ok ? pr.lift : li) + KERB_H;
        // square ends of the two strips
        let oix = i.qx + i.rx * fi, oiz = i.qz + i.rz * fi, ojx = j.mx - j.rx * fj, ojz = j.mz - j.rz * fj;
        if (pr.ok) {
          const wi = i.hw + fi, wj = j.hw + fj;
          const t = (wj + wi * pr.cs) / pr.sn, s = (wi + wj * pr.cs) / pr.sn;
          if (t > 0 && s > 0 && t < pr.t + 3 * Math.max(fi, fj) + 2) {
            // the outer edges cross here: both strips end in this point
            const ox = n.x - i.uz * wi + i.ux * t, oz = n.z + i.ux * wi + i.uz * t;
            if (!this._blocked(ox, oz, null) || Math.hypot(ox - pr.x, oz - pr.z) < 3.5) {
              oix = ojx = ox; oiz = ojz = oz;
              si.vis.ov[i.e][sideI] = [ox, oz]; sj.vis.ov[j.e][sideJ] = [ox, oz];
            }
          }
          si.vis.cap[i.e][sideI] = false; sj.vis.cap[j.e][sideJ] = false;
          const c = fv(pr.x, H(pr.x, pr.z) + lx, pr.z, 0, 1, 0, 0, 0, paint, tone);
          const a = fv(i.qx, H(i.qx, i.qz) + li, i.qz, 0, 1, 0, 0, 0, paint, tone);
          const oi = fv(oix, H(oix, oiz) + li, oiz, 0, 1, 0, Math.hypot(oix - i.qx, oiz - i.qz), 0, paint, tone);
          const oj = fv(ojx, H(ojx, ojz) + lj, ojz, 0, 1, 0, Math.hypot(ojx - j.mx, ojz - j.mz), 0, paint, tone);
          const b = fv(j.mx, H(j.mx, j.mz) + lj, j.mz, 0, 1, 0, 0, 0, paint, tone);
          triUp(pos, idx, c, a, oi); triUp(pos, idx, c, oi, oj); triUp(pos, idx, c, oj, b);
          // kerb round the corner, facing the junction
          const f1x = n.x - (i.qx + pr.x) / 2, f1z = n.z - (i.qz + pr.z) / 2, f2x = n.x - (j.mx + pr.x) / 2, f2z = n.z - (j.mz + pr.z) / 2;
          const l1 = Math.hypot(f1x, f1z) || 1, l2 = Math.hypot(f2x, f2z) || 1;
          kerbFace(i.qx, H(i.qx, i.qz) + li, i.qz, pr.x, H(pr.x, pr.z) + lx, pr.z, f1x / l1, f1z / l1, 0, paint, tone);
          kerbFace(pr.x, H(pr.x, pr.z) + lx, pr.z, j.mx, H(j.mx, j.mz) + lj, j.mz, f2x / l2, f2z / l2, 0.7, paint, tone);
        } else if (pr.phi > 2.6 && pr.phi < 3.75) {
          // the far side of a T: carry the footpath straight across
          si.vis.cap[i.e][sideI] = false; sj.vis.cap[j.e][sideJ] = false;
          const a = fv(i.qx, H(i.qx, i.qz) + li, i.qz, 0, 1, 0, 0, 0, paint, tone);
          const oi = fv(oix, H(oix, oiz) + li, oiz, 0, 1, 0, fi, 0, paint, tone);
          const oj = fv(ojx, H(ojx, ojz) + lj, ojz, 0, 1, 0, fj, 0, paint, tone);
          const b = fv(j.mx, H(j.mx, j.mz) + lj, j.mz, 0, 1, 0, 0, 0, paint, tone);
          triUp(pos, idx, a, oi, oj); triUp(pos, idx, a, oj, b);
          const fx = n.x - (i.qx + j.mx) / 2, fz = n.z - (i.qz + j.mz) / 2, l = Math.hypot(fx, fz) || 1;
          kerbFace(i.qx, H(i.qx, i.qz) + li, i.qz, j.mx, H(j.mx, j.mz) + lj, j.mz, fx / l, fz / l, 0, paint, tone);
        }
      }
    }

    // strips along the stretches
    for (const seg of R.segs) {
      const V = seg.vis, fw = V.fw;
      if (!fw) continue;
      const X = V.xs, n = X.n, hw = seg.width / 2, top = seg.lift + V.jit + KERB_H;
      const paint = this.southAsia && seg.rank >= 3 ? 1 : 0, tone = 0.92 + rnd01(seg.id, 5) * 0.16;
      for (let side = 0; side < 2; side++) {
        const sg = side ? 1 : -1, w = fw[side];
        let prev = -1;
        for (let i = 0; i < n; i++) {
          if (!(w[i] > 0 || (i > 0 && w[i - 1] > 0) || (i < n - 1 && w[i + 1] > 0))) { prev = -1; continue; }
          const rl = Math.hypot(X.rx[i], X.rz[i]) || 1, ux = (X.rx[i] / rl) * sg, uz = (X.rz[i] / rl) * sg;
          const ix = X.x[i] + X.rx[i] * sg * hw, iz = X.z[i] + X.rz[i] * sg * hw;
          let ox = X.x[i] + X.rx[i] * sg * (hw + w[i]), oz = X.z[i] + X.rz[i] * sg * (hw + w[i]);
          const ov = w[i] > 0 && (i === 0 ? V.ov[0][side] : i === n - 1 ? V.ov[1][side] : null);
          if (ov) { ox = ov[0]; oz = ov[1]; }
          const yi = H(ix, iz) + top, s = X.s[i];
          const v = fv(ix, yi, iz, 0, 1, 0, 0, s, paint, tone);
          fv(ox, H(ox, oz) + top, oz, 0, 1, 0, Math.hypot(ox - ix, oz - iz), s, paint, tone);
          fv(ix, yi, iz, -ux, 0, -uz, 0, s, paint, tone);
          fv(ix, yi - DROP, iz, -ux, 0, -uz, 0, s, paint, tone);
          if (prev >= 0 && (w[i] > 0 || w[i - 1] > 0)) {
            quadUp(pos, idx, prev, prev + 1, v, v + 1);
            quadFacing(pos, idx, prev + 2, v + 2, v + 3, prev + 3, -ux, -uz);
          }
          // a strip that starts or stops without a corner piece shows its end
          const e = i === 0 ? 0 : i === n - 1 ? 1 : -1;
          if (e >= 0 && w[i] > 0 && V.cap[e][side]) {
            const dx = (X.rz[i] / rl) * (e ? 1 : -1), dz = (-X.rx[i] / rl) * (e ? 1 : -1);
            const a = fv(ix, yi, iz, dx, 0, dz, 0, s, paint, tone), b = fv(ox, H(ox, oz) + top, oz, dx, 0, dz, 0, s, paint, tone);
            const c = fv(ox, H(ox, oz) + top - DROP, oz, dx, 0, dz, 0, s, paint, tone), d = fv(ix, yi - DROP, iz, dx, 0, dz, 0, s, paint, tone);
            quadFacing(pos, idx, a, b, c, d, dx, dz);
          }
          prev = v;
        }
      }
    }

    // medians: a raised, kerbed divider with gaps at the junctions
    const S = this._S;
    for (const seg of R.segs) {
      if (!seg.median || seg.brunnel === 'tunnel') continue;
      const V = seg.vis, X = V.xs, hm = seg.median / 2 - 0.06, top = seg.lift + V.jit + MEDIAN_H;
      const trim = (e) => (V.end[e] === 'pass' ? 0 : V.end[e] === 'end' ? 0.6 : V.end[e] === 'signal' ? V.d[e] + 7.5 : V.d[e] + 4);
      const a = trim(0), b = seg.len - trim(1);
      V.med = null;
      if (b - a < 8) continue;
      V.med = [a, b];
      const paint = this.southAsia ? 1 : 0, tone = 0.95 + rnd01(seg.id, 6) * 0.1;
      const stops = [a];
      for (let i = 0; i < X.n; i++) if (X.s[i] > a + 0.3 && X.s[i] < b - 0.3) stops.push(X.s[i]);
      stops.push(b);
      let prev = -1;
      for (let k = 0; k < stops.length; k++) {
        const s = stops[k];
        this._at(seg, s, S);
        const rl = Math.hypot(S.rx, S.rz) || 1, ux = S.rx / rl, uz = S.rz / rl;
        const lx = S.x - S.rx * hm, lz = S.z - S.rz * hm, qx = S.x + S.rx * hm, qz = S.z + S.rz * hm;
        const yl = H(lx, lz) + top, yq = H(qx, qz) + top, drop = MEDIAN_H + 0.04;
        const v = fv(lx, yl, lz, 0, 1, 0, 0, s, paint, tone);
        fv(qx, yq, qz, 0, 1, 0, 0, s, paint, tone);
        fv(lx, yl, lz, -ux, 0, -uz, 0, s, paint, tone); fv(lx, yl - drop, lz, -ux, 0, -uz, 0, s, paint, tone);
        fv(qx, yq, qz, ux, 0, uz, 0, s, paint, tone); fv(qx, yq - drop, qz, ux, 0, uz, 0, s, paint, tone);
        if (prev >= 0) {
          quadUp(pos, idx, prev, prev + 1, v, v + 1);
          quadFacing(pos, idx, prev + 2, v + 2, v + 3, prev + 3, -ux, -uz);
          quadFacing(pos, idx, prev + 4, v + 4, v + 5, prev + 5, ux, uz);
        }
        const e = k === 0 ? 0 : k === stops.length - 1 ? 1 : -1;
        if (e >= 0 && V.end[e] !== 'pass') {
          const dx = uz * (e ? 1 : -1), dz = -ux * (e ? 1 : -1);
          const c0 = fv(lx, yl, lz, dx, 0, dz, 0, s, paint, tone), c1 = fv(qx, yq, qz, dx, 0, dz, 0, s, paint, tone);
          const c2 = fv(qx, yq - drop, qz, dx, 0, dz, 0, s, paint, tone), c3 = fv(lx, yl - drop, lz, dx, 0, dz, 0, s, paint, tone);
          quadFacing(pos, idx, c0, c1, c2, c3, dx, dz);
        }
        prev = v;
      }
    }

    if (!idx.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
    g.setAttribute('fp', new THREE.Float32BufferAttribute(fp, 4));
    g.setIndex(idx);
    this.pavement = new THREE.Mesh(g, pavementMaterial(city, this.southAsia ? [0.62, 0.47, 0.05] : [0.7, 0.7, 0.68]));
    this.pavement.receiveShadow = true;
    this.pavement.frustumCulled = false;
    this.pavement.renderOrder = 3;
    city.group.add(this.pavement);
    this.stats.pavement = idx.length / 3;
  }

  // ---- paint and small detail ---------------------------------------------------------------------

  /** Where pedestrians cross away from the signals: bus stops, schools and (later) mapped crossings. */
  _crossings() {
    const city = this.city, R = this.roads, out = [];
    const want = [];
    for (const p of city.osm?.pois || []) {
      const school = p.cls === 'school' || p.cls === 'college' || p.sub === 'school' || p.sub === 'kindergarten';
      const bus = p.cls === 'bus' || p.sub === 'bus_stop' || p.sub === 'bus_station';
      if (school || bus) want.push({ x: p.x, z: p.z, r: school ? 70 : 30, school });
    }
    for (const p of city.realdata?.busStops || []) want.push({ x: p.x, z: p.z, r: 25, school: false });
    for (const p of city.realdata?.crossings || []) want.push({ x: p.x, z: p.z, r: 12, school: false, real: true });
    for (const w of want) {
      const hit = R.nearest(w.x, w.z, w.r, true);
      if (!hit) continue;
      const seg = hit.seg, V = seg.vis;
      if (seg.unpaved || seg.rank < 1 || seg.rank > 5 || seg.brunnel === 'tunnel') continue;
      const lo = V.d[0] + (V.end[0] === 'signal' ? 14 : 6), hi = seg.len - V.d[1] - (V.end[1] === 'signal' ? 14 : 6);
      if (hi - lo < 1) continue;
      const s = Math.min(hi, Math.max(lo, hit.s));
      if (!w.real && Math.abs(s - hit.s) > 25) continue;
      if (V.zebra.some(([a, b]) => s > a - 22 && s < b + 22)) continue;
      V.zebra.push([s - 1.8, s + 1.8]);
      // speed bumps either side of a school crossing on the quieter streets
      const bumps = [];
      if (w.school && seg.rank <= 2) for (const sb of [s - 14, s + 14]) if (sb > V.d[0] + 4 && sb < seg.len - V.d[1] - 4) { bumps.push(sb); V.zebra.push([sb - 0.6, sb + 0.6]); }
      out.push({ seg, s, bumps });
      if (!seg.oneway) continue;
      // a divided road: the crossing carries on over the other carriageways
      const P = R.pointOnSeg(seg, s, { x: 0, z: 0, dx: 1, dz: 0 }), done = new Set([seg]);
      for (const sg of [-1, 1]) for (let off = 4; off < 36; off += 2.5) {
        const o = R.nearest(P.x - P.dz * off * sg, P.z + P.dx * off * sg, 2.5, true);
        if (!o || done.has(o.seg)) continue;
        done.add(o.seg);
        const os = o.seg, OV = os.vis, Q = R.pointOnSeg(os, o.s, this._P);
        if (os.unpaved || os.rank < 2 || os.brunnel !== seg.brunnel || Math.abs(Q.dx * P.dx + Q.dz * P.dz) < 0.9) continue;
        if (o.s < OV.d[0] + 4 || o.s > os.len - OV.d[1] - 4 || OV.zebra.some(([a, b]) => o.s > a - 12 && o.s < b + 12)) continue;
        OV.zebra.push([o.s - 1.8, o.s + 1.8]);
        out.push({ seg: os, s: o.s, bumps: [] });
      }
    }
    return out;
  }

  _buildMarks() {
    const city = this.city, R = this.roads, S = this._S, tier = this.tier;
    const H = (x, z) => city.heightAt(x, z);
    const pos = [], mk = [], idx = [];
    let nv = 0;
    const mv = (x, z, y, c, wear) => { pos.push(x, y, z); mk.push(c[0], c[1], c[2], wear); return nv++; };
    const yOf = (seg, x, z, lift) => H(x, z) + seg.lift + seg.vis.jit + lift;

    /** Two vertices across a painted line at arc position s. */
    const pair = (seg, s, off, w, c, wear, lift) => {
      this._at(seg, s, S);
      const ax = S.x + S.rx * (off - w / 2), az = S.z + S.rz * (off - w / 2), bx = S.x + S.rx * (off + w / 2), bz = S.z + S.rz * (off + w / 2);
      const v = mv(ax, az, yOf(seg, ax, az, lift), c, wear);
      mv(bx, bz, yOf(seg, bx, bz, lift), c, wear);
      return v;
    };
    /** A strip from u to v along the stretch, bending with it. */
    const strip = (seg, off, w, u, v, c, wear, lift) => {
      const X = seg.vis.xs;
      let prev = pair(seg, u, off, w, c, wear, lift);
      for (let i = 0; i < X.n; i++) {
        const s = X.s[i];
        if (s <= u + 0.05) continue;
        if (s >= v - 0.05) break;
        const cur = pair(seg, s, off, w, c, wear, lift);
        quadUp(pos, idx, prev, prev + 1, cur, cur + 1);
        prev = cur;
      }
      const cur = pair(seg, v, off, w, c, wear, lift);
      quadUp(pos, idx, prev, prev + 1, cur, cur + 1);
    };
    /** A solid or dashed line from a to b, interrupted at pedestrian crossings. */
    const line = (seg, off, w, a, b, dash, gap, c, wear, lift = MARK_LIFT) => {
      if (b - a < 1) return;
      const cuts = seg.vis.zebra;
      const emit = (u, v) => {
        for (const [c0, c1] of cuts) {
          if (c1 <= u || c0 >= v) continue;
          if (c0 - u > 0.4) strip(seg, off, w, u, c0, c, wear, lift);
          u = c1;
          if (u >= v) return;
        }
        if (v - u > 0.4) strip(seg, off, w, u, v, c, wear, lift);
      };
      if (!dash) emit(a, b);
      else for (let s = a; s + dash <= b; s += dash + gap) emit(s, s + dash);
    };
    /** A rectangle: s0..s1 along, lat0..lat1 across. */
    const bar = (seg, s0, s1, lat0, lat1, c, wear, lift = MARK_LIFT) => {
      this._at(seg, s0, S);
      const ax = S.x + S.rx * lat0, az = S.z + S.rz * lat0, bx = S.x + S.rx * lat1, bz = S.z + S.rz * lat1;
      this._at(seg, s1, S);
      const cx = S.x + S.rx * lat0, cz = S.z + S.rz * lat0, dx = S.x + S.rx * lat1, dz = S.z + S.rz * lat1;
      const v = mv(ax, az, yOf(seg, ax, az, lift), c, wear);
      mv(bx, bz, yOf(seg, bx, bz, lift), c, wear); mv(cx, cz, yOf(seg, cx, cz, lift), c, wear); mv(dx, dz, yOf(seg, dx, dz, lift), c, wear);
      quadUp(pos, idx, v, v + 1, v + 2, v + 3);
    };
    /** A convex outline given as [forward, right-of-travel, ...] metres around (s, lat); dir = +1 along a -> b. */
    const poly = (seg, s, lat, dir, pts, c, wear, lift = MARK_LIFT) => {
      this._at(seg, s, S);
      const rl = Math.hypot(S.rx, S.rz) || 1, rx = S.rx / rl, rz = S.rz / rl;
      const ox = S.x + S.rx * lat, oz = S.z + S.rz * lat, fx = rz * dir, fz = -rx * dir, tx = rx * dir, tz = rz * dir;
      const v0 = nv;
      for (let k = 0; k < pts.length; k += 2) {
        const x = ox + fx * pts[k] + tx * pts[k + 1], z = oz + fz * pts[k] + tz * pts[k + 1];
        mv(x, z, yOf(seg, x, z, lift), c, wear);
      }
      for (let k = 1; k + 1 < pts.length / 2; k++) triUp(pos, idx, v0, v0 + k, v0 + k + 1);
    };
    const zebra = (seg, s0, s1, wear) => {
      // bars sit symmetrically about the centre line, so two stretches meeting at a node agree
      const hw = seg.width / 2 - 0.3, m = seg.median / 2;
      for (let k = -Math.ceil(hw); k < hw; k++) {
        const lat = k + 0.25;
        if (lat < -hw || lat + 0.5 > hw || (m && lat < m + 0.1 && lat + 0.5 > -m - 0.1)) continue;
        bar(seg, s0, s1, lat, lat + 0.5, WHITE, wear);
      }
    };

    // crossings first: every line is cut where one lies
    const sigZebra = [];
    for (const seg of R.segs) {
      const V = seg.vis;
      V.zebra = [];
      V.mk = [0, 0];
      const free = seg.len - V.d[0] - V.d[1];
      for (let e = 0; e < 2; e++) {
        const kind = V.end[e], d = V.d[e];
        let trim = 0;
        if (kind === 'signal') {
          if (seg.car && !seg.unpaved && seg.rank >= 1 && free > 20) {
            const band = e === 0 ? [d + 0.8, d + 3.8] : [seg.len - d - 3.8, seg.len - d - 0.8];
            V.zebra.push([band[0] - 0.4, band[1] + 0.4]);
            sigZebra.push({ seg, band, e });
            trim = d + 5.7;
          } else trim = d + 1;
        } else if (kind === 'junction') trim = d + 1.2;
        else if (kind === 'end') trim = (e === 0 ? seg.a : seg.b).boundary ? 0 : 1.5;
        V.mk[e] = Math.min(trim, seg.len * 0.5);
      }
    }
    // mapped footways crossing at a node: half of the zebra lies on each of the two stretches
    const nodeZebra = [];
    for (const pairAB of this.nodeCross) {
      for (const a of pairAB) {
        const seg = a.seg, V = seg.vis;
        if (seg.unpaved || seg.rank < 1 || seg.rank > 5 || seg.brunnel === 'tunnel' || seg.len - V.d[0] - V.d[1] < 8) continue;
        const band = a.e === 0 ? [0, 1.6] : [seg.len - 1.6, seg.len];
        V.zebra.push([band[0] - 0.5, band[1] + 0.5]);
        nodeZebra.push({ seg, band });
      }
    }
    const cross = this._crossings();

    for (const seg of R.segs) {
      if (!seg.car || seg.unpaved || seg.brunnel === 'tunnel') continue;
      const V = seg.vis, hw = seg.width / 2, m = seg.median / 2;
      const a = V.mk[0], b = seg.len - V.mk[1];
      const wear = Math.min(0.9, (seg.rank >= 5 ? 0.25 : seg.rank === 4 ? 0.35 : seg.rank === 3 ? 0.45 : 0.55) + rnd01(seg.id, 7) * 0.2);
      if (seg.rank >= 2 && b - a > 6) {
        if (!seg.oneway) {
          if (m) {
            // yellow or white line along each side of the divider
            const ma = V.med ? Math.max(a, V.med[0] - 1) : a, mb = V.med ? Math.min(b, V.med[1] + 1) : b;
            if (V.med) { line(seg, -m - 0.22, 0.13, ma, mb, 0, 0, this.centre, wear); line(seg, m + 0.22, 0.13, ma, mb, 0, 0, this.centre, wear); }
          } else if (seg.lanes === 1) line(seg, 0, 0.15, a, b, 3, 6, this.centre, wear);
          else { line(seg, -0.15, 0.12, a, b, 0, 0, this.centre, wear); line(seg, 0.15, 0.12, a, b, 0, 0, this.centre, wear); }
          for (let k = 1; k < seg.lanes; k++) { line(seg, m + k * LANE_W, 0.13, a, b, 3, 6, WHITE, wear); line(seg, -m - k * LANE_W, 0.13, a, b, 3, 6, WHITE, wear); }
        } else for (let k = 1; k < seg.lanes; k++) line(seg, (k - seg.lanes / 2) * LANE_W, 0.13, a, b, 3, 6, WHITE, wear);
        if (seg.rank >= 3) {
          // edge lines stop at every side street
          const ea = Math.max(a, V.end[0] === 'through' ? V.d[0] + 0.3 : 0), eb = Math.min(b, seg.len - (V.end[1] === 'through' ? V.d[1] + 0.3 : 0));
          line(seg, -hw + 0.3, 0.13, ea, eb, 0, 0, WHITE, wear);
          line(seg, hw - 0.3, 0.13, ea, eb, 0, 0, WHITE, wear);
        }
      } else if (seg.rank === 1 && !seg.oneway && seg.len > 45 && rnd01(seg.id, 8) < 0.3) {
        line(seg, 0, 0.13, a + 2, b - 2, 2.5, 7, WHITE, 0.82);                // what is left of an old centre line
      }
    }

    // signalised junctions: zebra, stop line on the approaching side, lane arrows
    for (const { seg, band, e } of sigZebra) {
      const V = seg.vis, hw = seg.width / 2, m = seg.median / 2, d = V.d[e];
      const wear = 0.35 + rnd01(seg.id, 9) * 0.25;
      zebra(seg, band[0], band[1], wear);
      const edge = e === 1 ? seg.fwd : seg.rev;
      if (!edge) continue;
      const dir = e === 1 ? 1 : -1, near = e === 0 ? d + 4.7 : seg.len - d - 5.1;
      if (seg.oneway) bar(seg, near, near + 0.4, -hw + 0.3, hw - 0.3, WHITE, wear);
      else {
        const sgn = dir * R.side;                                             // side of the stretch the approaching lanes are on
        bar(seg, near, near + 0.4, sgn * (m + 0.1), sgn * (hw - 0.3), WHITE, wear);
      }
      if (seg.lanes < 2 || seg.rank < 3 || seg.len - V.d[0] - V.d[1] < 45) continue;
      const sa = e === 0 ? d + 13 : seg.len - d - 13;
      for (let k = 0; k < edge.laneOff.length; k++) {
        const off = edge.laneOff[k], lat = dir * off;
        poly(seg, sa, lat, dir, [-2, -0.07, 0.7, -0.07, 0.7, 0.07, -2, 0.07], WHITE, wear);
        poly(seg, sa, lat, dir, [0.7, -0.4, 2, 0, 0.7, 0.4], WHITE, wear);
        // outer lanes may also turn
        let q = 0;
        if (seg.oneway) q = k === 0 ? -1 : k === edge.laneOff.length - 1 ? 1 : 0;
        else q = k === edge.laneOff.length - 1 ? Math.sign(off) : k === 0 ? -Math.sign(off) : 0;
        if (!q) continue;
        const vx = 0.747, vz = 0.664 * q, nx = -vz * 0.065, nz = vx * 0.065, p0 = [-0.6, 0], p1 = [0.3, 0.8 * q];
        poly(seg, sa, lat, dir, [p0[0] - nx, p0[1] - nz, p1[0] - nx, p1[1] - nz, p1[0] + nx, p1[1] + nz, p0[0] + nx, p0[1] + nz], WHITE, wear);
        poly(seg, sa, lat, dir, [p1[0] - nx * 4.4, p1[1] - nz * 4.4, p1[0] + vx * 0.75, p1[1] + vz * 0.75, p1[0] + nx * 4.4, p1[1] + nz * 4.4], WHITE, wear);
      }
    }

    for (const { seg, band } of nodeZebra) zebra(seg, band[0], band[1], 0.4 + rnd01(seg.id, 10) * 0.3);
    // crossings at bus stops and schools, with their speed bumps
    for (const { seg, s, bumps } of cross) {
      zebra(seg, s - 1.5, s + 1.5, 0.4 + rnd01(seg.id, 10) * 0.3);
      const hw = seg.width / 2 - 0.25;
      for (const sb of bumps) {
        const nb = Math.max(2, Math.round((hw * 2) / 0.7)), wb = (hw * 2) / nb;
        for (let k = 0; k < nb; k++) bar(seg, sb - 0.25, sb + 0.25, -hw + k * wb, -hw + (k + 1) * wb, k % 2 ? [0.09, 0.09, 0.09] : YELLOW, 0.35, 0.07);
      }
    }

    // manhole covers and drain grates
    if (tier !== 'low') {
      const HEX = [];
      for (let k = 0; k < 6; k++) HEX.push(Math.cos(k * Math.PI / 3) * 0.33, Math.sin(k * Math.PI / 3) * 0.33);
      for (const seg of R.segs) {
        if (!seg.car || seg.unpaved || seg.brunnel || seg.len < 30) continue;
        const V = seg.vis, hw = seg.width / 2, m = seg.median / 2, rng = mulberry(seg.id * 2654435761 + 17);
        const lo = V.d[0] + 5, hi = seg.len - V.d[1] - 5;
        const clear = (s) => !V.zebra.some(([a, b]) => s > a - 1 && s < b + 1);
        for (let s = lo + rng() * 45; s < hi; s += 38 + rng() * 55) {
          const lat = seg.oneway ? (rng() - 0.5) * (seg.width - 2) : (rng() < 0.5 ? -1 : 1) * (m + seg.laneW * (0.3 + rng() * 0.4));
          if (!clear(s)) continue;
          bar(seg, s - 0.48, s + 0.48, lat - 0.48, lat + 0.48, [0.27, 0.265, 0.25], 0, 0.02);
          poly(seg, s, lat, 1, HEX, [0.075, 0.07, 0.065], 0, 0.03);
        }
        if (!V.fw) continue;
        for (let side = 0; side < 2; side++) {
          const w = V.fw[side], X = V.xs, lat = (side ? 1 : -1) * (hw - 0.27);
          for (let s = lo + rng() * 30; s < hi; s += 26 + rng() * 18) {
            let i = 0;
            while (i < X.n - 1 && X.s[i + 1] < s) i++;
            if (!(w[i] > 0 && w[Math.min(X.n - 1, i + 1)] > 0) || !clear(s)) continue;
            bar(seg, s - 0.28, s + 0.28, lat - 0.17, lat + 0.17, DARK, 0, 0.02);
          }
        }
      }
    }

    const old = this.marks;
    if (old) { city.group.remove(old); old.geometry.dispose(); this.marks = null; }
    this.stats.marks = idx.length / 3;
    if (!idx.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const nrm = new Float32Array(pos.length);
    for (let i = 1; i < nrm.length; i += 3) nrm[i] = 1;
    g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    g.setAttribute('mk', new THREE.Float32BufferAttribute(mk, 4));
    g.setIndex(idx);
    this._marksMat ??= marksMaterial(city);
    this.marks = new THREE.Mesh(g, this._marksMat);
    this.marks.receiveShadow = true;
    this.marks.frustumCulled = false;
    this.marks.renderOrder = 2;
    city.group.add(this.marks);
    this.roads.marks = this.marks;
  }

  // ---- closed roads ---------------------------------------------------------------------------------

  _buildBarriers() {
    this.barrierMax = 384;
    this.barriers = new THREE.InstancedMesh(barricadeGeometry(), new THREE.MeshLambertNodeMaterial({ vertexColors: true }), this.barrierMax);
    this.barriers.count = 0;
    this.barriers.frustumCulled = false;
    this.city.group.add(this.barriers);
  }

  /** A row of barricades across every closed stretch. */
  refreshBarriers() {
    const mesh = this.barriers;
    if (!mesh) return;
    const city = this.city, R = this.roads, p = this._P;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), v = new THREE.Vector3(), sc = new THREE.Vector3();
    let n = 0;
    for (const seg of R.segs) {
      if (!seg.blocked) continue;
      R.pointOnSeg(seg, seg.blockS ?? seg.len / 2, p);
      const units = Math.min(6, Math.max(1, Math.round(seg.width / 2.4))), span = seg.width / units;
      q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, Math.atan2(p.dx, p.dz));
      for (let u = 0; u < units && n < this.barrierMax; u++) {
        const lat = (u + 0.5) * span - seg.width / 2, x = p.x - p.dz * lat, z = p.z + p.dx * lat;
        const k = Math.min(1.25, Math.max(0.6, span / 2.3));
        m.compose(v.set(x, city.heightAt(x, z) + seg.lift, z), q, sc.set(k, 1, 1));
        mesh.setMatrixAt(n++, m);
      }
    }
    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
  }
}
