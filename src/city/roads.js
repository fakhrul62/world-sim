// Road network: turns raw OSM polylines into a routable graph (nodes, directed edges,
// lanes, signals). The streets themselves (asphalt, paint, kerbs, footpaths) are drawn by roadmesh.js.
//
// Extra fields for other modules:
//   seg.walk   { off, h, w, left, right }  where pedestrians walk: distance from the centre line and height
//              above the road surface (h = 0.15 on a raised footpath, 0 where there is none)
//   seg.median width (m) of the raised divider in the middle of a wide two-way road, 0 if none
//   seg.lift   height of the road surface above city.heightAt
//   seg.laneW  lane width used for edge.laneOff
// Events: city.emit('roadBlocked', { seg, on, by }) from setBlocked.
import * as THREE from 'three/webgpu';
import { RoadVisuals } from './roadmesh.js';

export const LANE_W = 3.2;
export const MEDIAN_W = 0.8;           // raised divider on two-way roads with two or more lanes each way
const Q = 0.8;                         // vertex snapping tolerance (m)
const CELL = 40;

const CLASS = {
  motorway: { rank: 6, speed: 25.0, two: 2, one: 3, grey: 0.16 },
  trunk: { rank: 5, speed: 19.4, two: 2, one: 3, grey: 0.165 },
  primary: { rank: 4, speed: 16.7, two: 2, one: 3, grey: 0.175 },
  secondary: { rank: 3, speed: 13.9, two: 1, one: 2, grey: 0.19 },
  tertiary: { rank: 2, speed: 11.1, two: 1, one: 2, grey: 0.2 },
  minor: { rank: 1, speed: 8.3, two: 1, one: 1, grey: 0.22 },
  service: { rank: 0, speed: 5.5, two: 1, one: 1, grey: 0.235 },
  path: { rank: -1, speed: 1.4, two: 1, one: 1, grey: 0.55 },
  track: { rank: -1, speed: 1.4, two: 1, one: 1, grey: 0.5 },
};

// countries that drive on the left
const LEFT_HAND = new Set(['BGD', 'IND', 'PAK', 'LKA', 'NPL', 'BTN', 'GBR', 'IRL', 'JPN', 'AUS', 'NZL', 'ZAF', 'THA', 'MYS', 'SGP', 'IDN', 'HKG', 'KEN', 'TZA', 'UGA', 'ZMB', 'ZWE', 'MOZ', 'NAM', 'BWA', 'MWI', 'CYP', 'MLT', 'JAM', 'TTO', 'GUY', 'SUR', 'FJI', 'PNG', 'BRN', 'MUS', 'MAC', 'TLS', 'LSO', 'SWZ', 'BHS', 'BRB']);

const qkey = (x, z) => (Math.round(x / Q) + 60000) * 131071 + (Math.round(z / Q) + 60000);

function noiseTexture() {
  const S = 128, c = document.createElement('canvas'); c.width = c.height = S;
  const g = c.getContext('2d'), img = g.createImageData(S, S);
  for (let i = 0; i < S * S; i++) {
    const v = 205 + Math.random() * 50;
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v; img.data[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

export class Roads {
  constructor(city, raw, names = []) {
    this.city = city;
    this.nodes = [];
    this.segs = [];          // undirected stretches between two nodes
    this.edges = [];         // directed, drivable
    this.grid = new Map();
    this.dirty = null;
    this.cell = CELL;
    const country = city.app.borders.countryAt(city.lat, city.lon);
    this.country = country?.iso3 || null;
    this.leftHand = !!country && LEFT_HAND.has(country.iso3);
    this.side = this.leftHand ? -1 : 1;

    this._buildGraph(raw);
    this._nameSegments(names);
    this._buildSignals();
    this._buildMesh();
  }

  // ---- graph ----------------------------------------------------------------------

  _buildGraph(raw) {
    const half = this.city.half;
    const use = new Map();
    const lines = [];
    for (const r of raw) {
      // drop repeated points
      const p = [];
      for (let i = 0; i < r.pts.length; i += 2) {
        const n = p.length;
        if (n && Math.hypot(r.pts[i] - p[n - 2], r.pts[i + 1] - p[n - 1]) < 0.3) continue;
        p.push(r.pts[i], r.pts[i + 1]);
      }
      if (p.length < 4 || !CLASS[r.cls]) continue;
      const keys = [];
      for (let i = 0; i < p.length; i += 2) keys.push(qkey(p[i], p[i + 1]));
      keys.forEach((k, i) => use.set(k, (use.get(k) || 0) + (i === 0 || i === keys.length - 1 ? 2 : 1)));
      lines.push({ r, p, keys });
    }

    const nodeOf = new Map();
    const getNode = (k, x, z) => {
      let n = nodeOf.get(k);
      if (!n) {
        n = { id: this.nodes.length, x, z, y: this.city.heightAt(x, z), out: [], in: [], segs: [], boundary: false, signal: null, lock: null };
        nodeOf.set(k, n); this.nodes.push(n);
      }
      return n;
    };

    for (const { r, p, keys } of lines) {
      let start = 0;
      for (let i = 1; i < keys.length; i++) {
        if (use.get(keys[i]) < 2 && i !== keys.length - 1) continue;
        const pts = p.slice(start * 2, i * 2 + 2);
        const a = getNode(keys[start], p[start * 2], p[start * 2 + 1]);
        const b = getNode(keys[i], p[i * 2], p[i * 2 + 1]);
        start = i;
        // snap the ends onto the shared node so neighbours meet exactly
        pts[0] = a.x; pts[1] = a.z; pts[pts.length - 2] = b.x; pts[pts.length - 1] = b.z;
        let len = 0;
        const cum = [0];
        for (let q = 2; q < pts.length; q += 2) { len += Math.hypot(pts[q] - pts[q - 2], pts[q + 1] - pts[q - 1]); cum.push(len); }
        if (len < 0.8 || (a === b && len < 8)) continue;
        const c = CLASS[r.cls];
        const lanes = !r.car ? 1 : r.oneway ? c.one : c.two;
        // a wide two-way road gets a raised divider; the carriageway grows by its width
        const median = r.car && !r.oneway && lanes >= 2 && c.rank >= 2 ? MEDIAN_W : 0;
        const width = !r.car ? 2.4 : c.rank <= 0 ? (c.rank === 0 ? 4.2 : 6) : c.rank === 1 ? 6.2 : (r.oneway ? lanes : lanes * 2) * LANE_W + 0.9 + median;
        const laneW = !r.car ? 0 : c.rank <= 1 ? Math.min(LANE_W, width / (r.oneway ? 1 : 2) - 0.2) : LANE_W;
        const seg = {
          id: this.segs.length, a, b, pts, cum, len, cls: r.cls, rank: c.rank, car: r.car, oneway: r.oneway,
          lanes, width, speed: c.speed, name: null, fwd: null, rev: null, blocked: false, closedBy: null,
          vStart: 0, vCount: 0, base: c.grey, brunnel: r.brunnel, surface: r.surface || null,
          unpaved: r.surface === 'unpaved' || r.cls === 'track', median, laneW, lift: 0.07 + (c.rank + 1) * 0.02,
          walk: { off: r.car ? width / 2 + 0.8 : 0.5, h: 0, w: 0, left: false, right: false },
        };
        this.segs.push(seg);
        a.segs.push(seg); b.segs.push(seg);
      }
    }

    // directed edges for vehicles
    const mkEdge = (seg, dir) => {
      const from = dir > 0 ? seg.a : seg.b, to = dir > 0 ? seg.b : seg.a;
      let pts = seg.pts, cum = seg.cum;
      if (dir < 0) {
        pts = [];
        for (let i = seg.pts.length - 2; i >= 0; i -= 2) pts.push(seg.pts[i], seg.pts[i + 1]);
        cum = seg.cum.map((c) => seg.len - c).reverse();
      }
      const twoWay = !seg.oneway;
      const lw = seg.laneW, m = seg.median / 2;
      const e = {
        id: this.edges.length, seg, dir, from, to, pts, cum, len: seg.len, lanes: seg.lanes, speed: seg.speed,
        // lateral offset of each lane centre, measured to the right of the travel direction (clear of the median)
        laneOff: Array.from({ length: seg.lanes }, (_, k) => (twoWay ? ((k + 0.5) * lw + m) * this.side : (k - (seg.lanes - 1) / 2) * lw)),
        cars: Array.from({ length: seg.lanes }, () => []),
        avgSpeed: seg.speed, flow: 0, count: 0, blockAt: -1, obstacles: [], revEdge: null, flood: 0,
      };
      this.edges.push(e);
      from.out.push(e); to.in.push(e);
      return e;
    };
    for (const s of this.segs) {
      if (!s.car) continue;
      if (s.oneway >= 0) s.fwd = mkEdge(s, 1);
      if (s.oneway <= 0) s.rev = mkEdge(s, -1);
      if (s.fwd && s.rev) { s.fwd.revEdge = s.rev; s.rev.revEdge = s.fwd; }
    }

    for (const n of this.nodes) {
      const carSegs = n.segs.filter((s) => s.car).length;
      n.boundary = carSegs === 1 && (Math.abs(n.x) > half - 9 || Math.abs(n.z) > half - 9);
      n.deadEnd = carSegs === 1 && !n.boundary;
    }
    this.boundaryNodes = this.nodes.filter((n) => n.boundary && (n.out.length || n.in.length));
    this.sources = this.boundaryNodes.filter((n) => n.out.length);
    this.sinks = this.boundaryNodes.filter((n) => n.in.length);
    this.interior = this.nodes.filter((n) => !n.boundary && n.out.length && n.in.length);

    // spatial index of road spans
    for (const s of this.segs) {
      for (let i = 0; i + 3 < s.pts.length; i += 2) {
        const x0 = Math.min(s.pts[i], s.pts[i + 2]) - 8, x1 = Math.max(s.pts[i], s.pts[i + 2]) + 8;
        const z0 = Math.min(s.pts[i + 1], s.pts[i + 3]) - 8, z1 = Math.max(s.pts[i + 1], s.pts[i + 3]) + 8;
        for (let gx = Math.floor(x0 / CELL); gx <= Math.floor(x1 / CELL); gx++) for (let gz = Math.floor(z0 / CELL); gz <= Math.floor(z1 / CELL); gz++) {
          const k = gx * 4096 + gz;
          let c = this.grid.get(k);
          if (!c) this.grid.set(k, c = []);
          c.push({ seg: s, i: i / 2 });
        }
      }
    }
    this.totalLaneKm = this.edges.reduce((t, e) => t + e.len * e.lanes, 0) / 1000;
  }

  _nameSegments(names) {
    if (!names.length) return;
    const g = new Map();
    for (const n of names) {
      const k = Math.floor(n.x / 30) * 4096 + Math.floor(n.z / 30);
      if (!g.has(k)) g.set(k, []);
      g.get(k).push(n);
    }
    for (const s of this.segs) {
      const mid = this.pointOnSeg(s, s.len / 2);
      let best = null, bd = 18;
      for (let gx = -1; gx <= 1; gx++) for (let gz = -1; gz <= 1; gz++) {
        for (const n of g.get((Math.floor(mid.x / 30) + gx) * 4096 + Math.floor(mid.z / 30) + gz) || []) {
          const d = Math.hypot(n.x - mid.x, n.z - mid.z);
          if (d < bd) { bd = d; best = n; }
        }
      }
      if (best) s.name = best.name;
    }
  }

  _buildSignals() {
    for (const n of this.nodes) {
      const ins = n.in;
      if (ins.length < 3) continue;
      const major = ins.filter((e) => e.seg.rank >= 2).length;
      if (major < 2 || n.segs.filter((s) => s.car).length < 3) continue;
      // two phases: approaches roughly parallel to the busiest road, and everything else
      const head = (e) => { const p = e.pts, m = p.length; return Math.atan2(p[m - 1] - p[m - 3], p[m - 2] - p[m - 4]); };
      const ref = head(ins.slice().sort((a, b) => b.seg.rank - a.seg.rank)[0]);
      const phaseOf = new Map();
      for (const e of ins) {
        let d = Math.abs(head(e) - ref) % Math.PI;
        if (d > Math.PI / 2) d = Math.PI - d;
        phaseOf.set(e.id, d < Math.PI / 4 ? 0 : 1);
      }
      if (![...phaseOf.values()].includes(1)) continue;
      n.signal = { phaseOf, green: 24 + (n.id % 5) * 2, offset: (n.id * 7.3) % 60 };
    }
    this.signals = this.nodes.filter((n) => n.signal);
  }

  /** Which phase is green at a signalised node right now (-1 = all red). */
  static greenPhase(node, t) {
    const s = node.signal, cycle = (s.green + 3) * 2;
    const u = (t + s.offset) % cycle;
    if (u < s.green) return 0;
    if (u < s.green + 3) return -1;
    if (u < s.green * 2 + 3) return 1;
    return -1;
  }

  // ---- geometry helpers ------------------------------------------------------------

  pointOnSeg(seg, s, out = { x: 0, z: 0, dx: 1, dz: 0 }) { return Roads.pointOn(seg.pts, seg.cum, s, out); }

  static pointOn(pts, cum, s, out = { x: 0, z: 0, dx: 1, dz: 0 }, hint = 0) {
    const n = cum.length;
    let i = Math.min(hint, n - 2);
    if (cum[i] > s) i = 0;
    while (i < n - 2 && cum[i + 1] < s) i++;
    const L = cum[i + 1] - cum[i] || 1;
    const t = Math.min(1, Math.max(0, (s - cum[i]) / L));
    const ax = pts[i * 2], az = pts[i * 2 + 1], bx = pts[i * 2 + 2], bz = pts[i * 2 + 3];
    out.x = ax + (bx - ax) * t; out.z = az + (bz - az) * t;
    out.dx = (bx - ax) / L; out.dz = (bz - az) / L;
    out.i = i;
    return out;
  }

  /** Closest road stretch to a point. */
  nearest(x, z, maxDist = 30, carOnly = false) {
    let best = null, bd = maxDist;
    const r = Math.ceil(maxDist / CELL);
    const gx0 = Math.floor(x / CELL), gz0 = Math.floor(z / CELL);
    for (let gx = gx0 - r; gx <= gx0 + r; gx++) for (let gz = gz0 - r; gz <= gz0 + r; gz++) {
      const c = this.grid.get(gx * 4096 + gz);
      if (!c) continue;
      for (const { seg, i } of c) {
        if (carOnly && !seg.car) continue;
        const ax = seg.pts[i * 2], az = seg.pts[i * 2 + 1], bx = seg.pts[i * 2 + 2], bz = seg.pts[i * 2 + 3];
        const dx = bx - ax, dz = bz - az, L2 = dx * dx + dz * dz || 1;
        const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / L2));
        const px = ax + dx * t, pz = az + dz * t, d = Math.hypot(x - px, z - pz);
        if (d < bd) { bd = d; best = { seg, s: seg.cum[i] + Math.sqrt(L2) * t, dist: d, x: px, z: pz, side: (x - ax) * -dz + (z - az) * dx }; }
      }
    }
    return best;
  }

  // ---- routing -------------------------------------------------------------------------

  /** A* over directed edges using current travel times. Returns an array of edges or null. */
  route(from, to, avoid = null) {
    if (from === to) return [];
    const N = this.nodes.length;
    if (!this._g || this._g.length !== N) { this._g = new Float64Array(N); this._came = new Array(N); this._stamp = new Uint32Array(N); this._closed = new Uint32Array(N); this._tick = 0; }
    const g = this._g, came = this._came, stamp = this._stamp, closed = this._closed;
    const tick = ++this._tick;
    const open = [];                   // binary heap of [f, nodeId]
    const push = (f, id) => { open.push([f, id]); let i = open.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (open[p][0] <= open[i][0]) break; [open[p], open[i]] = [open[i], open[p]]; i = p; } };
    const pop = () => { const top = open[0], last = open.pop(); if (open.length) { open[0] = last; let i = 0; for (;;) { const l = i * 2 + 1, r = l + 1; let m = i; if (l < open.length && open[l][0] < open[m][0]) m = l; if (r < open.length && open[r][0] < open[m][0]) m = r; if (m === i) break; [open[m], open[i]] = [open[i], open[m]]; i = m; } } return top; };
    const hx = to.x, hz = to.z;
    g[from.id] = 0; stamp[from.id] = tick; came[from.id] = null;
    push(Math.hypot(from.x - hx, from.z - hz) / 26, from.id);
    while (open.length) {
      const [, id] = pop();
      if (closed[id] === tick) continue;
      closed[id] = tick;
      const n = this.nodes[id];
      if (n === to) {
        const path = [];
        for (let e = came[id]; e; e = came[e.from.id]) path.push(e);
        return path.reverse();
      }
      for (const e of n.out) {
        if (e.seg.blocked || e === avoid) continue;
        const v = Math.max(0.6, Math.min(e.speed, e.avgSpeed)) * (1 - Math.min(0.95, e.flood));
        const cost = g[id] + e.len / v + 2;
        const t = e.to.id;
        if (stamp[t] === tick && g[t] <= cost) continue;
        g[t] = cost; stamp[t] = tick; came[t] = e;
        push(cost + Math.hypot(e.to.x - hx, e.to.z - hz) / 26, t);
      }
    }
    return null;
  }

  // ---- mesh ----------------------------------------------------------------------------

  _buildMesh() {
    this.noise = noiseTexture();                 // also used by the water shader
    this.visuals = new RoadVisuals(this);
    // one colour buffer serves every asphalt mesh; tint() / flush() write into it
    this.mesh = this.visuals.mesh;
    this.marks = this.visuals.marks;
    this.barriers = this.visuals.barriers;
    this.baseColors = this.visuals.baseColors;
  }

  // ---- dynamic state -------------------------------------------------------------------

  /** Tint a road stretch (congestion overlay); pass null to restore asphalt. */
  tint(seg, r, g, b, k = 1) {
    const c = this.mesh.geometry.attributes.color.array, base = this.baseColors;
    for (let v = seg.vStart; v < seg.vStart + seg.vCount; v++) {
      c[v * 3] = base[v * 3] + (r - base[v * 3]) * k;
      c[v * 3 + 1] = base[v * 3 + 1] + (g - base[v * 3 + 1]) * k;
      c[v * 3 + 2] = base[v * 3 + 2] + (b - base[v * 3 + 2]) * k;
    }
    if (!this.dirty) this.dirty = { a: seg.vStart, b: seg.vStart + seg.vCount };
    else { this.dirty.a = Math.min(this.dirty.a, seg.vStart); this.dirty.b = Math.max(this.dirty.b, seg.vStart + seg.vCount); }
  }

  flush() {
    if (!this.dirty) return;
    const at = this.mesh.geometry.attributes.color;
    at.clearUpdateRanges?.();
    at.addUpdateRange(this.dirty.a * 3, (this.dirty.b - this.dirty.a) * 3);
    at.needsUpdate = true;
    this.dirty = null;
  }

  /** Close or reopen a road stretch at arc position s. */
  setBlocked(seg, on, s = seg.len / 2, by = 'user') {
    if (on === seg.blocked) return;
    seg.blocked = on;
    seg.closedBy = on ? by : null;
    seg.blockS = s;
    for (const e of [seg.fwd, seg.rev]) if (e) e.blockAt = on ? (e.dir > 0 ? s : seg.len - s) : -1;
    this._refreshBarriers();
    this.city.emit?.('roadBlocked', { seg, on, by });
  }

  _refreshBarriers() { this.visuals?.refreshBarriers(); }

  dispose() { this.noise.dispose(); }
}
