// What stands proud of the walls: cornices and copings, storey ledges, sun shades, window frames with sills,
// balconies with railings and AC units; in Bangladesh also iron cages, washing, concrete sunshades, columns, drainpipes,
// shop awnings, steps and signboards. Real geometry, but only near the camera: every building's parts are worked
// out from the shared facade layout (buildings.js) when the camera first comes close, kept as plain matrices, and
// the nearest buildings are copied into one instanced mesh per part type whenever the camera has moved on.
//
// Buildings change under it: height edits, damage, collapse, repair and paint simply drop the kept matrices, so
// the parts are worked out again from the building as it now stands.
import * as THREE from 'three/webgpu';
import { attribute, vec2, vec3, float, mix, max, smoothstep, instanceColor, positionLocal, texture, uv } from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { weatherDim, wuvLocal } from './lib/surface.js';
import { smoothNoise } from './lib/textures.js';
import { boardAtlas, COLS, ROWS } from './lib/shopboards.js';
import { FLOOR_H, SHOP_H, PARAPET, LAYOUT, LOGGIA, BALCONY_DOOR, STREET_DOOR, hasBalcony, hasDoor, isFlush } from './buildings.js';

const STEP = 9;                       // metres the camera moves before the drawn set is refreshed
const HIDE_ALT = 260;                 // camera height (m above the ground) beyond which nothing is drawn
const BALCONY_D = 1.15;               // balcony depth

// per quality tier: instance budgets and draw distances (m) of
// [trim, frame, bars, solid front, ac, veil, cage, washing, awning, signboard, pipe]
const TIER = {
  low: { max: [1800, 0, 200, 200, 200, 400, 0, 100, 100, 150, 0], r: [90, 0, 22, 90, 60, 90, 0, 40, 90, 90, 0] },
  medium: { max: [6500, 2600, 400, 500, 600, 1600, 260, 260, 260, 360, 500], r: [150, 75, 34, 150, 80, 170, 34, 70, 130, 150, 80] },
  high: { max: [13000, 6000, 1000, 1000, 1400, 3200, 700, 700, 600, 800, 1200], r: [240, 120, 65, 240, 140, 240, 60, 120, 200, 220, 130] },
  ultra: { max: [20000, 10000, 2000, 1600, 2400, 5000, 1500, 1400, 1000, 1400, 2400], r: [320, 170, 90, 320, 200, 320, 85, 170, 280, 320, 190] },
};
// VEIL replaces BARS and CAGE farther out: bars thinner than a pixel would break up into dashes, a see-through panel does not
const TRIM = 0, FRAME = 1, BARS = 2, SOLID = 3, AC = 4, VEIL = 5, CAGE = 6, WASH = 7, AWNING = 8, SIGN = 9, PIPE = 10;
const NAMES = ['trim', 'frames', 'railings', 'solid-railings', 'ac', 'far-railings', 'cages', 'washing', 'awnings', 'signboards', 'pipes'];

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
/** Flat shape with one colour, seen from both sides: triangles as [x, y, z] corners. */
function sheet(tris, color, tint = 0) {
  const P = [], N = [], c = new THREE.Color(color), a = new THREE.Vector3(), b = new THREE.Vector3(), n = new THREE.Vector3();
  for (const [p, q, r] of tris) {
    n.crossVectors(a.fromArray(q).sub(b.fromArray(p)), new THREE.Vector3().fromArray(r).sub(b)).normalize();
    P.push(...p, ...q, ...r, ...p, ...r, ...q);
    for (let k = 0; k < 6; k++) { const s = k < 3 ? 1 : -1; N.push(n.x * s, n.y * s, n.z * s); }
  }
  const g = new THREE.BufferGeometry(), m = P.length / 3;
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(Array.from({ length: m }, () => [c.r, c.g, c.b]).flat(), 3));
  g.setAttribute('tint', new THREE.Float32BufferAttribute(new Array(m).fill(tint), 1));
  return g;
}
/** A piece of washing: outline widths (share of w) from the line down, hanging in folds. */
function garment(x, w, h, rows, color, tint) {
  const tris = [], n = 6, at = (i, j) => { const [hw, drop] = rows[j], u = i / n - 0.5; return [x + u * w * hw, -drop * h, Math.sin(u * 15 + x * 7) * 0.035 * (0.3 + drop) + drop * 0.03]; };
  for (let j = 0; j + 1 < rows.length; j++) for (let i = 0; i < n; i++) tris.push([at(i, j + 1), at(i + 1, j + 1), at(i + 1, j)], [at(i, j + 1), at(i + 1, j), at(i, j)]);
  return sheet(tris, color, tint);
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
  () => {                                                                     // iron cage from slab to slab, 1 m wide, 2.72 m high: bars, rails and a row of diamonds
    const m = 0x2b2624, D = BALCONY_D, H = 2.72, z = D - 0.05, g = [];
    for (const y of [0.05, 0.95, 1.45, H - 0.04]) { g.push(box(1, 0.035, 0.035, 0, y, z, m, 0)); for (const s of [-1, 1]) g.push(box(0.012, 0.035, D, s * 0.49, y, D / 2, m, 0)); }
    for (let k = 0; k <= 16; k++) g.push(bar(k % 8 ? 0.0055 : 0.012, H, -0.49 + (0.98 * k) / 16, H / 2, z, m));
    for (const s of [-1, 1]) for (let k = 1; k <= 7; k++) g.push(bar(0.018, H, 0, H / 2, 0, m).rotateY(Math.PI / 2).translate(s * 0.49, 0, (D * k) / 8 - 0.03));
    for (let k = 0; k < 8; k++) { const x = -0.42875 + k * 0.1225; for (const s of [-1, 1]) for (const e of [-1, 1]) g.push(sheet([[[x + s * 0.058, 1.2 - 0.008, z], [x + s * 0.058, 1.2 + 0.008, z], [x, 1.2 + e * 0.235, z]]], m)); }
    return mergeGeometries(g);
  },
  () => mergeGeometries([                                                     // a line of washing, 2.5 m
    box(2.5, 0.008, 0.008, 0, 0, 0, 0xd8d4c8, 0),
    garment(-0.98, 0.5, 0.72, [[0.5, 0], [1, 0.06], [1.02, 0.2], [0.68, 0.24], [0.66, 0.9], [0.7, 1]], 0xe9e6dc, 0),
    garment(-0.42, 0.42, 1.05, [[1, 0], [1, 0.5], [0.96, 1]], 0xffffff, 1),
    garment(0.12, 0.5, 0.66, [[0.5, 0], [1, 0.06], [1.02, 0.2], [0.68, 0.24], [0.66, 0.9], [0.7, 1]], 0x2f4a78, 0),
    garment(0.82, 0.74, 1.3, [[1, 0], [0.98, 0.5], [1, 1]], 0xffffff, 1),
  ]),
  () => {                                                                     // awning over a shop front, 1 m wide: striped cloth on two stays
    const g = [], n = 10, D = 1.15, drop = 0.42;
    for (let k = 0; k < n; k++) {
      const a = -0.5 + k / n, b = a + 1 / n, c = (a + b) / 2, sag = 0.05, own = k & 1;
      g.push(sheet([[[a, -sag - drop / 2, D / 2], [b, -sag - drop / 2, D / 2], [b, 0, 0]], [[a, -sag - drop / 2, D / 2], [b, 0, 0], [a, 0, 0]], [[a, -drop, D], [b, -drop, D], [b, -sag - drop / 2, D / 2]], [[a, -drop, D], [b, -sag - drop / 2, D / 2], [a, -sag - drop / 2, D / 2]],
        [[a, -drop - 0.13, D + 0.01], [b, -drop - 0.13, D + 0.01], [b, -drop, D]], [[a, -drop - 0.13, D + 0.01], [b, -drop, D], [a, -drop, D]], [[a, -drop - 0.13, D + 0.01], [c, -drop - 0.19, D + 0.01], [b, -drop - 0.13, D + 0.01]]], own ? 0xe8e2d0 : 0xffffff, own ? 0 : 1));
    }
    for (const s of [-0.48, 0.48]) g.push(sheet([[[s, -0.75, 0.02], [s, -0.79, 0.02], [s, -drop, D]], [[s - 0.005, -0.77, 0.02], [s + 0.005, -0.77, 0.02], [s, -drop, D]]], 0x3a3a3a));
    return mergeGeometries(g);
  },
  () => {                                                                     // signboard: unit face with an edge, 0.1 m deep
    const g = new THREE.BoxGeometry(1, 1, 1).translate(0, 0, 0.5), t = g.attributes.uv, n = g.attributes.normal;
    for (let i = 0; i < t.count; i++) if (n.getZ(i) < 0.5) t.setXY(i, 0.01, 0.5);        // the edges take the ground colour
    return g;
  },
  () => {                                                                     // plastic drainpipe with couplings, 1 m tall (stretched to size), a floor trap at the foot
    const g = [];
    for (const [r, h, y] of [[0.055, 1, 0.5], [0.07, 0.012, 0.12], [0.07, 0.012, 0.37], [0.07, 0.012, 0.62], [0.07, 0.012, 0.87]]) {
      const c = new THREE.CylinderGeometry(r, r, h, 7, 1, true).toNonIndexed().translate(0, y, 0.09), n = c.attributes.position.count;
      c.deleteAttribute('uv');
      c.setAttribute('color', new THREE.Float32BufferAttribute(new Array(n * 3).fill(1), 3)); c.setAttribute('tint', new THREE.Float32BufferAttribute(new Array(n).fill(1), 1));
      g.push(c);
    }
    return mergeGeometries(g);
  },
];
// colours of cloth, awnings and pipes
const DYES = [0xb5302a, 0x2c6a9c, 0xd9a02b, 0x3c7d52, 0xa83f6e, 0xd8cfb8, 0x6a4a8c, 0xd06a2e].map((h) => new THREE.Color(h).toArray());
const TARPS = [0x2f6fb0, 0xb5302a, 0x2f7d4a, 0xc98a22, 0x8a3b2a, 0x2b8c8c].map((h) => new THREE.Color(h).toArray());
const PIPES = [0x8d8a80, 0x6b4a36, 0xa9a596].map((h) => new THREE.Color(h).toArray());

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
    const at = vec2(positionLocal.x.add(positionLocal.z), positionLocal.y), runs = texture(smoothNoise(), vec2(at.x.div(2.1), at.y.div(15.0))), spots = texture(smoothNoise(), at.div(4.7));
    const own = attribute('tint', 'float'), grime = mix(float(1), runs.g.mul(0.62).add(spots.b.mul(0.5)).add(0.4).min(1.05).mul(mix(float(1), float(0.42), smoothstep(0.52, 0.74, runs.g.mul(0.6).add(spots.r.mul(0.4))))), own.mul(city.dhaka ? 1 : 0.45));
    mat.colorNode = attribute('color', 'vec3').mul(mix(vec3(1.0).div(max(instanceColor, vec3(0.03))), vec3(1.0), own)).mul(grime).mul(weatherDim(city, wuvLocal(city), 0.2));
    const veil = (this.veil = new THREE.MeshLambertNodeMaterial({ transparent: true, depthWrite: false }));
    veil.colorNode = mat.colorNode;
    veil.opacityNode = float(0.3);
    // signboards: the instance colour carries the cell of the atlas in its red channel, so it is divided out again
    let board = null;
    if (city.dhaka) {
      board = this.board = new THREE.MeshLambertNodeMaterial();
      this.atlas = boardAtlas(city.app.quality.tier === 'high' || city.app.quality.tier === 'ultra');
      const id = instanceColor.r.mul(64.0).sub(1.0).round(), cell = vec2(id.mod(COLS), id.div(COLS).floor()), t = uv().mul(vec2(0.97, 0.94)).add(vec2(0.015, 0.03));
      const paint = texture(this.atlas, vec2(cell.x.add(t.x).div(COLS), float(1).sub(cell.y.add(t.y.oneMinus()).div(ROWS)))).rgb;
      board.colorNode = paint.div(max(instanceColor, vec3(0.01))).mul(weatherDim(city, wuvLocal(city), 0.15));
      board.emissiveNode = paint.mul(city.uNight).mul(0.55);
    }
    this.meshes = GEOMETRY.map((make, t) => {
      if (!cfg.max[t] || (t > VEIL && !city.dhaka)) return null;
      const mesh = new THREE.InstancedMesh(make(), t === VEIL ? veil : t === SIGN ? board : mat, cfg.max[t]);
      mesh.name = 'facade-' + NAMES[t];
      mesh.setColorAt(0, new THREE.Color(1, 1, 1));
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = t !== FRAME && t !== VEIL && t !== PIPE && t !== SIGN && city.app.quality.tier !== 'low';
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

    const rows = b.rows, glassy = !!L.curtain, dhaka = !!this.city.dhaka, lived = dhaka && (b.style === 0 || b.style === 1 || b.style === 4);
    const any = (list, x, y, z) => list[(rnd(x, y, z) * list.length) | 0];
    const solidFront = rnd(b.cx, b.cz, 11) >= (dhaka ? 0.68 : 0.55), grey = [0.34 * soot, 0.325 * soot, 0.3 * soot];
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
        if (y1 > y0 + 1) {
          for (let k = 0; k <= w.bays; k++) if (!lost(w, k)) put(TRIM, w, k * w.bw, (y0 + y1) / 2, 0.075, y1 - y0, k % 3 ? 0.2 : 0.34, metal);
          for (let row = 0; row < rows; row++) for (const at of [L.sill, L.head]) { const y = y0 + row * FLOOR_H + at; if (y < y1) ledge(w, y - 0.03, 0.06, 0.13, metal); }
        }
        continue;
      }
      if (dhaka && !L.ribbon) this._frame(b, w, { put, lived, roof, tone, pale, grey, soot, any });
      if (dhaka && b.hasShop && w.s >= 0) this._shopfront(b, w, { put, clear, grey, pale, soot, any });
      for (let row = 0; row < rows; row++) {
        const y = b.vBase + row * FLOOR_H;
        if (y + FLOOR_H * 0.8 > roof) break;
        if (lived && row > 0) ledge(w, y - 0.1, 0.17, 0.06, b.style === 1 ? grey : pale);        // the edge of the floor slab
        if (L.ribbon) {
          ledge(w, y + L.head + 0.04, 0.09, 0.5, pale); ledge(w, y + L.sill - 0.1, 0.08, 0.1, pale);
          continue;
        }
        for (let bay = 0; bay < w.bays; bay++) {
          const id = row * 64 + bay, bal = hasBalcony(w, bay, row), isDoor = hasDoor(b, bay, row), O = isDoor ? STREET_DOOR : bal ? BALCONY_DOOR : L;
          const s = (bay + (O.x0 + O.x1) / 2) * w.bw, width = (O.x1 - O.x0) * w.bw;
          if (lost(w, id) || (b.park && row === 0)) continue;
          if (L.arch && !isDoor) continue;                                     // arches have their own surround
          if (lived && !isDoor) {
            this._flat(b, w, bay, row, y, { put, clear, bal, O, s, width, solidFront, tone, pale, grey, any, south });
            continue;
          }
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

  /** Columns, drainpipes: the concrete frame shows in the walls of a Dhaka house. */
  _frame(b, w, { put, lived, roof, tone, pale, grey, any }) {
    const y0 = b.hasShop ? b.vBase : b.vBase - 0.2, top = Math.min(b.top, roof), h = top - y0, raw = lived && (b.style === 1 || rnd(b.cx, b.cz, 23) < 0.3);
    if (h < 2) return;
    const every = b.mosque ? 1 : 2;
    for (let k = 0; k <= w.bays; k++) if (k === 0 || k === w.bays || (k % every === 0 && w.bays > 3)) {
      const s = Math.min(w.len - 0.17, Math.max(0.17, k * w.bw));
      put(TRIM, w, s, y0 + h / 2, 0.34, h, 0.075, raw ? grey : b.mosque ? pale : tone);
    }
    if (b.park) for (let k = 0; k <= w.bays; k++) put(TRIM, w, Math.min(w.len - 0.19, Math.max(0.19, k * w.bw)), b.vBase + 1.3, 0.38, 2.9, 0.12, grey);
    if (lived) for (let k = 1; k < w.bays; k += 3) if (rnd(w.ax + k, w.az, 29) < 0.7) put(PIPE, w, k * w.bw + 0.28, b.vBase, 1, top - b.vBase, 1, any(PIPES, w.ax, k, 30));
  }

  /** One bay of one flat: window with its concrete sunshade, or a balcony with iron, washing and all. */
  _flat(b, w, bay, row, y, { put, clear, bal, O, s, width, solidFront, tone, pale, grey, any }) {
    const q = (k) => rnd(w.ax * 1.7 + bay * 3.1, w.az + row * 5.3, k);
    if (!bal) {
      if (clear(w, s, width / 2 + 0.2, y + O.sill - 0.1, y + O.head + 0.3)) {
        put(TRIM, w, s, y + O.head + 0.15, width + 0.55, 0.075, 0.52, b.style === 1 ? grey : pale);      // sunshade
        put(TRIM, w, s, y + O.sill - 0.05, width + 0.24, 0.07, 0.13, pale);                               // sill
      }
      if (row + (b.hasShop ? 1 : 0) > 0 && q(17) < 0.3) {
        const at = s + (q(18) < 0.5 ? -1 : 1) * width * 0.22;
        if (clear(w, at, 0.45, y, y + 0.75)) put(AC, w, at, y + O.sill - 0.82, 1, 1, 1, pale);
      }
      return;
    }
    const wide = Math.min(w.bw * 0.94, 3.4), mid = (bay + 0.5) * w.bw;
    if (!clear(w, mid, wide / 2, y - 0.2, y + 1.1)) return;
    if (isFlush(w)) {
      // the iron is drawn by the wall itself; a sill, and now and then a sheet hung over it to dry
      put(TRIM, w, mid, y + LOGGIA.sill - 0.05, wide, 0.12, 0.14, pale);
      if (q(31) < 0.28) put(WASH, w, mid, y + 1.06, (wide * 0.8) / 2.5, 0.8, 1, any(DYES, w.ax + bay, row, 32));
      return;
    }
    const deep = LOGGIA.depth[0] / BALCONY_D, iron = [1, 1, 1], caged = q(33) < (solidFront ? 0.3 : 0.5);
    put(TRIM, w, mid, y - 0.01, wide + 0.06, 0.15, LOGGIA.depth[0] + 0.02, b.style === 1 ? grey : tone);              // slab
    if (solidFront) put(SOLID, w, mid, y + 0.06, wide, 1, deep, tone);
    if (caged) { put(CAGE, w, mid, y + 0.06, wide, 1, deep, iron); put(VEIL, w, mid, y + 0.06, wide, 2.66, deep, iron); }
    else if (!solidFront) { put(BARS, w, mid, y + 0.06, wide, 1, deep, iron); put(VEIL, w, mid, y + 0.06, wide, 1, deep, iron); }
    if (q(34) < 0.42) {
      const o = { ...w, ax: w.ax + w.nx * 0.42, az: w.az + w.nz * 0.42 };
      put(WASH, o, mid, y + 2.3, (wide * 0.88) / 2.5, 1, 1, any(DYES, w.ax + bay, row, 35));
    }
  }

  /** Street side of a shop storey: pillars, steps, signboards and awnings. */
  _shopfront(b, w, { put, clear, grey, pale, soot, any }) {
    const y = b.vBase - SHOP_H;
    for (let k = 0; k <= w.bays; k++) put(TRIM, w, Math.min(w.len - 0.15, Math.max(0.15, k * w.bw)), y + SHOP_H / 2 - 0.1, 0.3, SHOP_H - 0.2, 0.13, pale);
    for (let bay = 0; bay < w.bays; bay++) {
      const s = (bay + 0.5) * w.bw, q = (k) => rnd(w.ax + bay * 2.3, w.az, k), wide = w.bw - 0.36;
      put(TRIM, w, s, y + 0.02, wide, 0.2, 0.42, grey);                                                      // two steps up from the street
      put(TRIM, w, s, y - 0.1, wide, 0.2, 0.78, grey);
      const shown = clear(w, s, wide / 2, y + 2.6, y + 3.5);
      if (shown && q(41) < 0.86) { const cell = (((rnd(w.ax, w.az, 42) * COLS * ROWS) | 0) + bay * 7) % (COLS * ROWS); put(SIGN, w, s, y + 3.06, w.bw * 0.97, 0.76, 0.16 + q(43) * 0.1, [(cell + 1) / 64, 1, 1]); }
      else if (shown) put(TRIM, w, s, y + 2.82, wide, 0.3, 0.3, [0.3 * soot, 0.31 * soot, 0.32 * soot]);       // housing of the roller shutter
      if (q(44) < 0.42 && clear(w, s, wide / 2, y + 2.1, y + 2.7)) put(AWNING, w, s, y + 2.64, w.bw * 0.98, 1, 0.9 + q(45) * 0.35, any(TARPS, w.ax, bay, 46));
    }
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
    this.mat.dispose(); this.veil.dispose(); this.board?.dispose(); this.atlas?.dispose();
    this.parts.clear(); this.signs.clear();
  }
}
