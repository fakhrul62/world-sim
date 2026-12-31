// What stands proud of the walls: cornices and copings, storey ledges, sun shades, window frames with sills,
// balconies with railings and AC units. Real geometry, but only near the camera: every building's parts are worked
// out from the shared facade layout (buildings.js) when the camera first comes close, kept as plain matrices, and
// the nearest buildings are copied into one instanced mesh per part type whenever the camera has moved on.
//
// Buildings change under it: height edits, damage, collapse, repair and paint simply drop the kept matrices, so
// the parts are worked out again from the building as it now stands.
import * as THREE from 'three/webgpu';
import { attribute, vec3, float, mix, max, instanceColor } from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { weatherDim, wuvLocal } from './lib/surface.js';
import { FLOOR_H, PARAPET, LAYOUT, BALCONY_DOOR, STREET_DOOR, hasBalcony, hasDoor } from './buildings.js';

const STEP = 9;                       // metres the camera moves before the drawn set is refreshed
const HIDE_ALT = 260;                 // camera height (m above the ground) beyond which nothing is drawn
const BALCONY_D = 1.15;               // balcony depth

// per quality tier: instance budgets and draw distances (m) of [trim, frame, bars, solid front, ac, veil]
const TIER = {
  low: { max: [1800, 0, 200, 200, 200, 400], r: [90, 0, 22, 90, 60, 90] },
  medium: { max: [6000, 2600, 500, 500, 600, 1200], r: [170, 75, 38, 170, 90, 170] },
  high: { max: [11000, 6000, 1200, 1000, 1400, 2400], r: [240, 120, 70, 240, 140, 240] },
  ultra: { max: [17000, 10000, 2400, 1600, 2400, 4000], r: [320, 170, 100, 320, 200, 320] },
};
// VEIL replaces BARS farther out: bars thinner than a pixel would break up into dashes, a see-through panel does not
const TRIM = 0, FRAME = 1, BARS = 2, SOLID = 3, AC = 4, VEIL = 5;

// ---- part geometry: x along the wall, y up, z out of the wall ------------------------------------

/** A box with one colour; tint 1 = takes the building's colour, 0 = keeps its own. */
function box(w, h, d, x, y, z, color = 0xffffff, tint = 1) {
  const g = new THREE.BoxGeometry(w, h, d).toNonIndexed().translate(x, y, z), n = g.attributes.position.count, c = new THREE.Color(color);
  g.deleteAttribute('uv');
  g.setAttribute('color', new THREE.Float32BufferAttribute(Array.from({ length: n }, () => [c.r, c.g, c.b]).flat(), 3));
  g.setAttribute('tint', new THREE.Float32BufferAttribute(new Array(n).fill(tint), 1));
  return g;
}
/** A railing bar: front and back face only, there are thousands of them. */
function bar(w, h, x, y, z, color) {
  const c = new THREE.Color(color), a = w / 2, b = h / 2, P = [], N = [];
  for (const s of [1, -1]) { for (const [i, j] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]]) { P.push(x + i * a * s, y + j * b, z); N.push(0, 0, s); } }
  const g = new THREE.BufferGeometry(), n = P.length / 3;
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(Array.from({ length: n }, () => [c.r, c.g, c.b]).flat(), 3));
  g.setAttribute('tint', new THREE.Float32BufferAttribute(new Array(n).fill(0), 1));
  return g;
}
const GEOMETRY = [
  () => box(1, 1, 1, 0, 0, 0.5),                                              // trim: unit box, back face on the wall
  () => mergeGeometries([                                                     // frame around a 1 x 1 opening, origin at its lower middle
    box(0.07, 1, 0.07, -0.535, 0.5, 0.035), box(0.07, 1, 0.07, 0.535, 0.5, 0.035),
    box(1.2, 0.085, 0.1, 0, 1.042, 0.05), box(1.24, 0.06, 0.2, 0, -0.03, 0.1),
  ]),
  () => {                                                                     // railing with bars, 1 m wide (stretched to size)
    const m = 0x23262a, D = BALCONY_D, g = [];
    g.push(box(1, 0.05, 0.05, 0, 1.0, D - 0.05, m, 0), box(1, 0.03, 0.03, 0, 0.1, D - 0.05, m, 0));
    for (const s of [-1, 1]) g.push(box(0.016, 0.05, D - 0.05, s * 0.49, 1.0, D / 2, m, 0));
    for (let k = 0; k <= 14; k++) g.push(bar(k % 7 ? 0.008 : 0.016, 1, -0.49 + (0.98 * k) / 14, 0.5, D - 0.05, m));
    for (const s of [-1, 1]) for (let k = 1; k <= 6; k++) g.push(bar(0.022, 1, 0, 0.5, 0, m).rotateY(Math.PI / 2).translate(s * 0.49, 0, (D * k) / 7 - 0.03));
    return mergeGeometries(g);
  },
  () => {                                                                     // solid balcony front with a coping
    const D = BALCONY_D;
    return mergeGeometries([
      box(1, 0.9, 0.1, 0, 0.45, D - 0.05), box(0.035, 0.9, D - 0.1, -0.4825, 0.45, D / 2 - 0.05), box(0.035, 0.9, D - 0.1, 0.4825, 0.45, D / 2 - 0.05),
      box(1.02, 0.07, 0.16, 0, 0.935, D - 0.05, 0xf4f4f0), box(0.05, 0.07, D - 0.1, -0.4825, 0.935, D / 2 - 0.05, 0xf4f4f0), box(0.05, 0.07, D - 0.1, 0.4825, 0.935, D / 2 - 0.05, 0xf4f4f0),
    ]);
  },
  () => {                                                                     // split AC condenser on two brackets
    const fan = new THREE.CircleGeometry(0.2, 14).toNonIndexed().translate(-0.13, 0.3, 0.413), hub = new THREE.CircleGeometry(0.05, 8).toNonIndexed().translate(-0.13, 0.3, 0.418), parts = [];
    for (const [g, hex] of [[fan, 0x2b2e31], [hub, 0xa8abab]]) {
      const n = g.attributes.position.count, c = new THREE.Color(hex);
      g.deleteAttribute('uv');
      g.setAttribute('color', new THREE.Float32BufferAttribute(Array.from({ length: n }, () => [c.r, c.g, c.b]).flat(), 3));
      g.setAttribute('tint', new THREE.Float32BufferAttribute(new Array(n).fill(0), 1));
      parts.push(g);
    }
    return mergeGeometries([
      box(0.82, 0.56, 0.31, 0, 0.3, 0.255, 0xd9dad6, 0), box(0.16, 0.42, 0.01, 0.29, 0.3, 0.412, 0x9a9d9c, 0),
      box(0.04, 0.04, 0.42, -0.3, 0, 0.21, 0x4a4d50, 0), box(0.04, 0.04, 0.42, 0.3, 0, 0.21, 0x4a4d50, 0), ...parts,
    ]);
  },
  () => {                                                                     // the railing seen from afar: x, y on the front panel and the two sides
    const D = BALCONY_D, front = bar(1, 1.02, 0, 0.51, D - 0.05, 0x23262a), side = (s) => bar(D - 0.05, 1.02, 0, 0.51, 0, 0x23262a).rotateY(Math.PI / 2).translate(s * 0.49, 0, D / 2);
    return mergeGeometries([front, side(-1), side(1)]);
  },
];

function rnd(a, b, c) {
  const s = Math.sin(a * 12.9898 + b * 78.233 + c * 37.719) * 43758.5453;
  return s - Math.floor(s);
}

export class Facades {
  constructor(city) {
    this.city = city;
    this.hidden = false;               // set while photogrammetry stands in for the buildings
    this.disposed = false;
    const cfg = (this.cfg = TIER[city.app.quality.tier] || TIER.medium);
    this.parts = new Map();            // building -> one { m: Float32Array, c: Float32Array, n } per part type
    this.dirty = true;
    this._at = new THREE.Vector3(1e9, 0, 0);
    this.stats = { buildings: 0, parts: 0 };

    // signs already on the walls, by building: nothing may be hung in front of or behind them
    this.signs = new Map();
    for (const s of city.signs?.list ?? []) if (s.building) (this.signs.get(s.building) ?? this.signs.set(s.building, []).get(s.building)).push(s);

    const mat = (this.mat = new THREE.MeshLambertNodeMaterial());
    // the renderer multiplies by the instance colour afterwards; cancel it where tint = 0
    mat.colorNode = attribute('color', 'vec3').mul(mix(vec3(1.0).div(max(instanceColor, vec3(0.03))), vec3(1.0), attribute('tint', 'float'))).mul(weatherDim(city, wuvLocal(city), 0.2));
    const veil = (this.veil = new THREE.MeshLambertNodeMaterial({ transparent: true, depthWrite: false }));
    veil.colorNode = mat.colorNode;
    veil.opacityNode = float(0.3);
    this.meshes = GEOMETRY.map((make, t) => {
      if (!cfg.max[t]) return null;
      const mesh = new THREE.InstancedMesh(make(), t === VEIL ? veil : mat, cfg.max[t]);
      mesh.name = 'facade-' + ['trim', 'frames', 'railings', 'solid-railings', 'ac', 'far-railings'][t];
      mesh.setColorAt(0, new THREE.Color(1, 1, 1));
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage); mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = t !== FRAME && t !== VEIL && city.app.quality.tier !== 'low';
      mesh.receiveShadow = true;
      city.group.add(mesh);
      return mesh;
    });

    const changed = (e) => { if (e?.building && this.parts.delete(e.building)) this.dirty = true; };
    for (const ev of ['height', 'damage', 'collapse', 'repair', 'paint']) city.on(ev, changed);
  }

  /** All parts of one building as it stands now. */
  _make(b) {
    const out = GEOMETRY.map(() => ({ m: [], c: [], n: 0 }));
    const done = () => out.map((o) => ({ m: Float32Array.from(o.m), c: Float32Array.from(o.c), n: o.n }));
    if (b.state === 'destroyed' || b.state === 'gone' || b.kind === 'shed') return done();
    const L = LAYOUT[b.style], signs = this.signs.get(b), dmg = b.damage, soot = 1 - dmg * 0.5;
    const roof = b.top - (dmg > 0.18 ? b.h * 0.35 * dmg : 0);                 // lowest point of a jagged wall top
    const lost = (w, k) => dmg > 0.05 && rnd(w.ax + k, w.az, 3) < dmg * 1.5;    // shaken off
    const tone = [b.wall.r * soot, b.wall.g * soot, b.wall.b * soot];
    const pale = tone.map((v) => (v * 0.55 + 0.36 * soot) * 0.92);
    const metal = [0.13 * soot, 0.135 * soot, 0.145 * soot];
    const south = Math.abs(this.city.lat) < 36;

    const put = (t, w, s, y, sx, sy, sz, c) => {                              // s = metres along the wall
      const o = out[t], tx = w.tx, tz = w.tz;
      o.m.push(tx * sx, 0, tz * sx, 0, 0, sy, 0, 0, w.nx * sz, 0, w.nz * sz, 0, w.ax + tx * s, y, w.az + tz * s, 1);
      o.c.push(c[0], c[1], c[2]); o.n++;
    };
    const clear = (w, s, half, y0, y1) => {
      if (signs) for (const g of signs) {
        if (Math.abs((g.x - w.ax) * w.nx + (g.z - w.az) * w.nz) > 0.8) continue;
        const at = (g.x - w.ax) * w.tx + (g.z - w.az) * w.tz;
        if (Math.abs(at - s) < half + g.w / 2 && y0 < g.y + g.h / 2 && y1 > g.y - g.h / 2) return false;
      }
      return true;
    };
    /** A ledge along the whole wall; left out where a sign hangs. */
    const ledge = (w, y, h, d, c) => {
      if (y + h > roof + PARAPET || lost(w, y) || !clear(w, w.len / 2, w.len / 2, y, y + h)) return;
      put(TRIM, w, w.len / 2, y + h / 2, w.len + d * 2, h, d, c);
    };

    const rows = b.rows, glassy = !!L.curtain;
    for (const w of b.walls) {
      if (w.len < 1.2 || (w.blank && w.len >= 1.9)) continue;                 // nothing on party walls
      // ---- horizontal lines: cornice and coping, first floor, top storey ----
      if (b.parapet && dmg < 0.3) {
        ledge(w, b.top + b.parapet - 0.02, 0.09, 0.08, pale);
        if (!glassy) ledge(w, b.top - 0.12, 0.2, b.style === 1 || b.style === 4 ? 0.2 : 0.14, pale);
      }
      if (w.blank) continue;
      if (b.hasShop && w.s >= 0) ledge(w, b.vBase - 0.1, 0.2, 0.3, pale);
      else if (b.onGround && rows > 1 && !L.ribbon) ledge(w, b.vBase + FLOOR_H - 0.09, 0.18, 0.12, pale);
      if (rows > 3 && !L.ribbon) ledge(w, b.vBase + (rows - 1) * FLOOR_H - 0.07, 0.14, 0.09, pale);
      if (glassy) {
        // mullion fins from the first floor line to the roof
        const y0 = b.vBase, y1 = Math.min(b.vBase + rows * FLOOR_H, roof);
        if (y1 > y0 + 1) for (let k = 0; k <= w.bays; k++) if (!lost(w, k)) put(TRIM, w, k * w.bw, (y0 + y1) / 2, 0.07, y1 - y0, 0.14, metal);
        continue;
      }
      for (let row = 0; row < rows; row++) {
        const y = b.vBase + row * FLOOR_H;
        if (y + FLOOR_H * 0.8 > roof) break;
        if (L.ribbon) {
          ledge(w, y + L.head + 0.04, 0.09, 0.5, pale); ledge(w, y + L.sill - 0.1, 0.08, 0.1, pale);
          continue;
        }
        for (let bay = 0; bay < w.bays; bay++) {
          const id = row * 64 + bay, bal = hasBalcony(w, bay, row), isDoor = hasDoor(b, bay, row), O = isDoor ? STREET_DOOR : bal ? BALCONY_DOOR : L;
          const s = (bay + (O.x0 + O.x1) / 2) * w.bw, width = (O.x1 - O.x0) * w.bw;
          if (lost(w, id)) continue;
          if (isDoor) {
            if (clear(w, s, 1, y + 2.3, y + 2.6)) put(TRIM, w, s, y + 2.5, width + 0.7, 0.1, 0.75, pale);       // canopy
            continue;
          }
          if (clear(w, s, width / 2, y + O.sill, y + O.head)) put(FRAME, w, s, y + O.sill, width, O.head - O.sill, 1, pale);
          if (bal) {
            const bw = Math.min(w.bw * 0.94, 3.4);
            if (!clear(w, s, bw / 2, y - 0.2, y + 1.1)) continue;
            put(TRIM, w, s, y - 0.01, bw, 0.14, BALCONY_D, tone);                                              // slab
            if (rnd(b.cx, b.cz, 11) < 0.55) { put(BARS, w, s, y + 0.06, bw, 1, 1, tone); put(VEIL, w, s, y + 0.06, bw, 1, 1, tone); }
            else put(SOLID, w, s, y + 0.06, bw, 1, 1, tone);
          } else if (row + (b.hasShop ? 1 : 0) > 0 && rnd(w.ax * 3 + bay, w.az + row, 17) < (south ? 0.3 : 0.05)) {
            const at = s + (rnd(w.ax, bay, row) < 0.5 ? -1 : 1) * width * 0.22;
            if (clear(w, at, 0.45, y, y + 0.75)) put(AC, w, at, y + O.sill - 0.82, 1, 1, 1, pale);
          }
        }
      }
    }
    return done();
  }

  _refresh() {
    const { city, cfg } = this, cam = city.cam, B = city.buildings, reach = Math.max(...cfg.r);
    const list = [];
    if (city.camAlt < HIDE_ALT) for (const b of B.near(cam.x, cam.z, reach + 40)) {
      const dx = Math.max(b.minX - cam.x, 0, cam.x - b.maxX), dz = Math.max(b.minZ - cam.z, 0, cam.z - b.maxZ);
      const dy = Math.max(0, cam.y - b.top), d = Math.hypot(dx, dy, dz);
      if (d < reach) list.push([d, b]);
    }
    list.sort((p, q) => p[0] - q[0]);                                         // the nearest win when a budget runs out
    const n = this.meshes.map(() => 0);
    let shown = 0;
    for (const [d, b] of list) {
      let parts = this.parts.get(b);
      if (!parts) this.parts.set(b, (parts = this._make(b)));
      for (let t = 0; t < parts.length; t++) {
        const p = parts[t], mesh = this.meshes[t];
        if (!mesh || !p.n || d > cfg.r[t] || n[t] >= cfg.max[t] || (t === VEIL && d <= cfg.r[BARS])) continue;
        const k = Math.min(p.n, cfg.max[t] - n[t]);
        mesh.instanceMatrix.array.set(k < p.n ? p.m.subarray(0, k * 16) : p.m, n[t] * 16);
        mesh.instanceColor.array.set(k < p.n ? p.c.subarray(0, k * 3) : p.c, n[t] * 3);
        n[t] += k;
      }
      shown++;
    }
    this.meshes.forEach((mesh, t) => {
      if (!mesh) return;
      mesh.count = n[t];
      for (const at of [mesh.instanceMatrix, mesh.instanceColor]) {
        at.clearUpdateRanges();
        if (n[t]) { at.addUpdateRange(0, n[t] * at.itemSize); at.needsUpdate = true; }
      }
    });
    // forget buildings left far behind
    if (this.parts.size > 900) for (const b of this.parts.keys()) if (Math.hypot(b.cx - cam.x, b.cz - cam.z) > reach * 2) this.parts.delete(b);
    this.stats.buildings = shown; this.stats.parts = n.reduce((p, q) => p + q, 0);
    city.shadowDirty = true;
  }

  update() {
    if (this.disposed) return;
    const cam = this.city.cam, high = this.city.camAlt >= HIDE_ALT;
    if (!this.hidden && (this.dirty || high !== this._high || (!high && this._at.distanceToSquared(cam) > STEP * STEP))) {
      this.dirty = false; this._high = high;
      this._at.copy(cam);
      this._refresh();
    }
    for (const mesh of this.meshes) if (mesh) mesh.visible = !this.hidden && mesh.count > 0;
  }

  dispose() {
    this.disposed = true;
    for (const mesh of this.meshes) if (mesh) { this.city.group.remove(mesh); mesh.geometry.dispose(); mesh.dispose(); }
    this.mat.dispose(); this.veil.dispose();
    this.parts.clear(); this.signs.clear();
  }
}
