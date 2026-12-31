// Vegetation. Trees stand where the satellite photo is actually green (plus mapped woods and
// parks). Three species shapes per climate (lib/foliage.js), each in three levels of detail; every tree
// leans with the wind at its own position, loses leaves in storms, can be uprooted, recoloured, resized,
// removed or planted.
import * as THREE from 'three/webgpu';
import { ChunkedInstances } from './lib/chunked.js';
import { TREE_H, barkMaterial, foliageMaterial, shrubGeometry, treeModel } from './lib/foliage.js';

const CELL = 30;
const HERO_R = 40, NEAR_R = 180;    // metres around the view centre that get the finest and the detailed models
// natural leaf colours (linear), blended with what the satellite saw
const LEAF = { broadleaf: [0.064, 0.102, 0.029], tall: [0.078, 0.112, 0.036], conifer: [0.036, 0.064, 0.029], palm: [0.076, 0.11, 0.03] };

// ---- the system -----------------------------------------------------------------------------

export class Trees {
  constructor(city) {
    this.city = city;
    const q = this.tier = city.app.quality.tier;
    this.capacity = q === 'low' ? 3000 : q === 'medium' ? 6000 : q === 'high' ? 11000 : 16000;
    this.nearCap = q === 'low' ? 220 : q === 'medium' ? 420 : q === 'high' ? 700 : 1000;
    this.heroCap = q === 'low' ? 8 : q === 'medium' ? 20 : q === 'high' ? 44 : 90;
    this.list = [];
    this.grid = new Map();
    this.stats = { total: 0, fallen: 0, stripped: 0 };
    this.falling = [];
    this._focus = { x: 1e9, z: 1e9 };
    this._windT = 0;

    const lat = Math.abs(city.lat);
    this.climate = lat < 30 ? 'tropical' : lat < 50 ? 'temperate' : 'boreal';
    const conifer = this.climate === 'boreal';
    // species mix: [broadleaf, tall, palm]
    this.mix = this.climate === 'tropical' ? [0.6, 0.24, 0.16] : this.climate === 'temperate' ? [0.7, 0.3, 0] : [0.3, 0.7, 0];

    this.species = ['broadleaf', conifer ? 'conifer' : 'tall', this.mix[2] ? 'palm' : null];
    const cap = this.capacity + 2400;                          // room for trees planted later
    const leaves = foliageMaterial(city), bark = barkMaterial(city);
    // levels[species][detail] = the instanced meshes of that model; they share their per-tree data:
    // tint, and base = (x, y, z, scale) of the foot, so the shader knows each vertex's height on ITS tree
    this.levels = this.species.map((name, sp) => name && [this.heroCap, this.nearCap, sp === 2 ? Math.ceil(cap * 0.3) : cap].map((n, lod) => {
      const dyn = (k) => new THREE.InstancedBufferAttribute(new Float32Array(n * k), k);
      const matrix = dyn(16), base = dyn(4), tint = dyn(3), model = treeModel(name, lod);
      const meshes = Object.entries(model).map(([part, geo]) => {
        geo.setAttribute('base', base);
        if (part === 'leaf') geo.setAttribute('tint', tint);
        const mesh = new THREE.InstancedMesh(geo, part === 'leaf' ? leaves : bark, n);
        mesh.instanceMatrix = matrix;
        mesh.castShadow = true;
        mesh.frustumCulled = false;
        mesh.count = 0;
        city.group.add(mesh);
        return mesh;
      });
      return { meshes, matrix, base, tint, cap: n, n: 0 };
    }));

    // understory: shrubs and hedges, drawn only close to the camera
    this.shrubs = new ChunkedInstances(city, { geometry: shrubGeometry(), material: foliageMaterial(city, { still: true }), cell: 48, radius: 200, max: q === 'low' ? 700 : q === 'medium' ? 1500 : 3000, hideAbove: 700 });

    this._plant();
    this._partition(true);
    city.on('reset', () => this.restoreAll());
  }

  _plant() {
    const city = this.city, half = city.half;
    // mapped vegetation and water rasterised into a coarse mask (red = woodland, green = grass / park, blue = water)
    const N = 256, cv = document.createElement('canvas');
    cv.width = cv.height = N;
    const g = cv.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, N, N);
    g.globalCompositeOperation = 'lighter';
    const sc = N / (2 * half);
    const fill = (polys, style, pick) => {
      for (const poly of polys) {
        g.fillStyle = pick ? pick(poly) : style;
        g.beginPath();
        for (const ring of [poly.ring, ...poly.holes]) {
          for (let i = 0; i < ring.length; i += 2) { const x = (ring[i] + half) * sc, y = (ring[i + 1] + half) * sc; i ? g.lineTo(x, y) : g.moveTo(x, y); }
          g.closePath();
        }
        g.fill('evenodd');
      }
    };
    fill(city.osm.green, null, (p) => (p.cls === 'wood' ? '#ff0000' : '#00ff00'));
    fill(city.osm.water, '#0000ff');
    const mask = g.getImageData(0, 0, N, N).data;

    const cand = [], bushes = [], col = [0, 0, 0];
    const step = 6.5;
    for (let z = -half + 4; z < half - 4; z += step) for (let x = -half + 4; x < half - 4; x += step) {
      const px = x + (Math.random() - 0.5) * step, pz = z + (Math.random() - 0.5) * step;
      const mi = (Math.min(N - 1, ((pz + half) * sc) | 0) * N + Math.min(N - 1, ((px + half) * sc) | 0)) * 4;
      if (mask[mi + 2] > 128) continue;                 // open water
      const wood = mask[mi] > 128, grass = mask[mi + 1] > 128;
      city.photoColor(px, pz, col);
      const [r, gg, b] = col;
      const leafy = gg > r * 1.04 && gg > b * 1.1 && gg > 0.1 && gg < 0.62;
      const p = wood ? 0.85 : leafy ? 0.7 : grass ? 0.1 : 0;
      const roll = Math.random();
      if (roll >= p && !(leafy || grass)) continue;
      if (city.buildings.at(px, pz)) continue;
      const road = city.roads.nearest(px, pz, 14);
      if (road && road.dist < road.seg.width / 2 + 1.6) continue;
      if (roll < p) cand.push([px, pz, r, gg, b, road ? road.dist : 30]);
      else if (Math.random() < 0.35) bushes.push([px, pz, r, gg, b]);
    }
    const keep = Math.min(1, this.capacity / Math.max(1, cand.length));
    for (const c of cand) if (Math.random() < keep) this.add(c[0], c[1], [c[2], c[3], c[4]], false, c[5]);
    const c = new THREE.Color();
    for (const [x, z, r, gg, b] of bushes) {
      leafColor(c, 'broadleaf', [r, gg, b]);
      const s = 0.7 + Math.random() * 0.9;
      this.shrubs.add(x, city.heightAt(x, z), z, Math.random() * 6.28, s, s * (0.7 + Math.random() * 0.6), s, c.clone());
    }
  }

  add(x, z, photo = null, upload = true, room = 12) {
    if (this.list.length >= this.capacity + 2400) return null;
    const c = new THREE.Color();
    let r = Math.random(), sp = r < this.mix[0] ? 0 : r < this.mix[0] + this.mix[1] ? 1 : 2;
    if (!this.species[sp]) sp = 0;
    leafColor(c, this.species[sp], photo);
    // bigger where there is room to spread, smaller squeezed between buildings
    const s = (sp === 2 ? 1.1 : 0.75) + Math.random() * (room > 9 ? 1.05 : 0.5);
    const t = {
      id: this.list.length, x, z, y: this.city.heightAt(x, z), s, sx: s * (0.85 + Math.random() * 0.4), color: c, color0: c.clone(), species: sp,
      fallen: false, removed: false, strength: (sp === 2 ? 34 : 24) + Math.random() * 30, fx: 0, fz: 0, tilt: 0, strip: 0, rot: Math.random() * 6.283,
    };
    this.list.push(t);
    const key = Math.floor(x / CELL) * 4096 + Math.floor(z / CELL);
    let cell = this.grid.get(key);
    if (!cell) this.grid.set(key, cell = []);
    cell.push(t);
    this.stats.total++;
    if (upload) this._partition(true);
    return t;
  }

  // ---- drawing --------------------------------------------------------------------------------

  /** Sort trees into levels of detail, nearest first, and rewrite the instance buffers. */
  _partition(force = false) {
    const f = this.city.focus, alt = this.city.camAlt;
    if (!force && Math.hypot(f.x - this._focus.x, f.z - this._focus.z) < (alt < 80 ? 18 : 40)) return;
    this._focus.x = f.x; this._focus.z = f.z;
    for (const sp of this.levels) if (sp) for (const l of sp) l.n = 0;
    const near = this._near ??= [];
    near.length = 0;
    for (const t of this.list) {
      if (t.removed) continue;
      t.dist = Math.hypot(t.x - f.x, t.z - f.z);
      if (alt < 1400 && t.dist < NEAR_R) near.push(t); else this._put(t, 2);
    }
    near.sort((a, b) => a.dist - b.dist);
    for (const t of near) this._put(t, t.dist < HERO_R && alt < 150 ? 0 : 1);
    for (const sp of this.levels) if (sp) for (const l of sp) {
      for (const m of l.meshes) { m.count = l.n; m.visible = l.n > 0; }
      if (l.n) for (const a of [l.matrix, l.base, l.tint]) { a.clearUpdateRanges(); a.addUpdateRange(0, l.n * a.itemSize); a.needsUpdate = true; }
    }
    this.city.shadowDirty = true;
  }

  /** Append a tree to a level of detail, or to the next simpler one that has room. */
  _put(t, lod) {
    const sp = this.levels[t.species];
    while (lod < 2 && sp[lod].n >= sp[lod].cap) lod++;
    const l = sp[lod], i = l.n;
    if (i >= l.cap) return;
    l.n++;
    _qy.setFromAxisAngle(_up, t.rot);
    if (t.tilt > 0) _q.setFromAxisAngle(_ax.set(t.fz, 0, -t.fx).normalize(), t.tilt).multiply(_qy); else _q.copy(_qy);
    const leaf = 1 - t.strip * 0.3;
    _m.compose(_p.set(t.x, t.y - 0.05, t.z), _q, _sc.set(t.sx * leaf, t.s, t.sx * leaf)).toArray(l.matrix.array, i * 16);
    const a = l.base.array, c = l.tint.array;
    a[i * 4] = t.x; a[i * 4 + 1] = t.y; a[i * 4 + 2] = t.z; a[i * 4 + 3] = t.fallen ? 1e4 : t.s;        // a felled tree no longer sways
    c[i * 3] = t.color.r; c[i * 3 + 1] = t.color.g; c[i * 3 + 2] = t.color.b;
  }

  _upload() { this._partition(true); }

  /** Uproot a tree so it lies along the wind. Returns true when it just went down. */
  fell(t, dx, dz) {
    if (t.fallen || t.removed) return false;
    const L = Math.hypot(dx, dz) || 1;
    t.fallen = true; t.fx = dx / L; t.fz = dz / L; t.falling = 0.001;
    this.stats.fallen++;
    this.falling.push(t);
    this.city.emit('treeFell', { tree: t, dx: t.fx, dz: t.fz });
    this.city.emit('sfx', { kind: 'tree', x: t.x, z: t.z, gain: 0.5 });
    return true;
  }

  update(dt, simDt) {
    this.shrubs.update();
    // from the street the shadow map ends well inside NEAR_R: thousands of distant trees need not be drawn into it
    const far = this.city.viewDist > 110;
    if (far !== this._farShadows) {
      this._farShadows = far;
      for (const sp of this.levels) if (sp) for (const m of sp[2].meshes) m.castShadow = far;
      this.city.shadowDirty = true;
    }
    let dirty = false;
    if (this.falling.length) {
      for (const t of this.falling) {
        t.falling = Math.min(1, t.falling + simDt * 1.3);
        t.tilt = (1 - (1 - t.falling) ** 2) * 1.48;       // accelerate, then hit the ground
      }
      this.falling = this.falling.filter((t) => t.falling < 1);
      dirty = true;
    }
    // storms strip leaves before they uproot: check trees around the view centre a few times a second
    this._windT += simDt;
    const wx = this.city.weather;
    if (this._windT > 0.35 && wx && wx.peakWind > 17) {
      const f = this.city.focus, debris = this.city.debris;
      for (const t of this.near2(f.x, f.z, 320)) {
        if (t.fallen || t.strip >= 1) continue;
        const v = wx.windSpeedAt(t.x, t.z);
        if (v < 17) continue;
        const add = Math.min(0.25, ((v - 14) / 60) ** 2 * this._windT * 2.2);
        if (t.strip === 0) this.stats.stripped++;
        t.strip = Math.min(1, t.strip + add);
        t.color.copy(t.color0).lerp(_bare, t.strip * 0.75);
        if (debris && Math.random() < add * 6) debris.spawn(t.x, t.y + 4 * t.s, t.z, 2, 'leaf', 3);
        dirty = true;
      }
      this._windT = 0;
    } else if (this._windT > 0.35) this._windT = 0;
    this._partition(dirty);
  }

  near2(x, z, radius) { return this.near_(x, z, radius, _tmp); }
  near_(x, z, radius, out) { out.length = 0; return this.nearList(x, z, radius, out); }

  nearList(x, z, radius, out = []) {
    for (let gx = Math.floor((x - radius) / CELL); gx <= Math.floor((x + radius) / CELL); gx++) for (let gz = Math.floor((z - radius) / CELL); gz <= Math.floor((z + radius) / CELL); gz++) {
      const cell = this.grid.get(gx * 4096 + gz);
      if (cell) for (const t of cell) if (!t.removed && Math.hypot(t.x - x, t.z - z) <= radius) out.push(t);
    }
    return out;
  }

  /** Trees within `radius` metres (public API). */
  near(x, z, radius, out = []) { return this.nearList(x, z, radius, out); }

  pick(ray) {
    const o = ray.origin, d = ray.direction;
    if (d.y >= -1e-4) return null;
    let t = Math.max(0, (22 - o.y) / d.y);
    const P = new THREE.Vector3();
    for (let k = 0; k < 44; k++, t += 1.2) {
      P.copy(o).addScaledVector(d, t);
      for (const tr of this.nearList(P.x, P.z, 5)) {
        const top = tr.y + (tr.fallen ? 2 : TREE_H * 1.1 * tr.s);
        if (P.y <= top && P.y >= tr.y - 0.5 && Math.hypot(tr.x - P.x, tr.z - P.z) < 2.8 * tr.sx) return tr;
      }
      if (P.y < this.city.heightAt(P.x, P.z)) break;
    }
    return null;
  }

  setColor(t, c) { t.color.copy(c); t.color0.copy(c); this._partition(true); }
  setScale(t, s) { t.sx *= s / t.s; t.s = s; this._partition(true); }
  remove(t) { if (t.removed) return; t.removed = true; this.stats.total--; if (t.fallen) this.stats.fallen--; this._partition(true); }
  restoreAll() {
    for (const t of this.list) { t.fallen = false; t.tilt = 0; t.falling = 0; t.strip = 0; t.color.copy(t.color0); }
    this.falling = [];
    this.stats.fallen = this.stats.stripped = 0;
    this._partition(true);
  }

  dispose() { this.shrubs.dispose(); }
}

const _bare = new THREE.Color(0.13, 0.095, 0.05);
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _qy = new THREE.Quaternion(), _p = new THREE.Vector3(), _sc = new THREE.Vector3(), _ax = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0), _photo = new THREE.Color();

/** Leaf colour of one plant: its species, nudged towards the satellite photo and varied a little. */
function leafColor(c, species, photo) {
  c.setRGB(...LEAF[species]);
  if (photo) c.lerp(_photo.setRGB(photo[0], photo[1], photo[2], THREE.SRGBColorSpace), 0.22);
  c.g = Math.max(c.g, c.r * 1.25);                       // grey roofs in the photo must not make grey trees
  return c.offsetHSL((Math.random() - 0.5) * 0.045, (Math.random() - 0.5) * 0.08, 0).multiplyScalar(0.82 + Math.random() * 0.4);
}
const _tmp = [];
