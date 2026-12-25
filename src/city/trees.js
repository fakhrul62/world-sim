// Vegetation. Trees stand where the satellite photo is actually green (plus mapped woods and
// parks). Three species shapes per climate, each with a detailed model near the camera and a
// cheap one further away; every tree leans with the wind at its own position, loses leaves in
// storms, can be uprooted, recoloured, resized, removed or planted.
import * as THREE from 'three/webgpu';
import { positionLocal, positionGeometry, instancedBufferAttribute, texture, uv, attribute, sin, time, vec3, clamp, length } from 'three/tsl';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { ChunkedInstances } from './lib/chunked.js';
import { canvasTexture } from './lib/textures.js';
import { windAt } from './lib/surface.js';

const CELL = 30;
const NEAR_R = 175;                 // metres around the view centre that get the detailed model
const TREE_H = 7;                   // model height at scale 1

const hashN = (x, y, z) => { const s = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453; return s - Math.floor(s); };

// ---- model building ------------------------------------------------------------------------

function sink() { return { pos: [], nrm: [], col: [], uv: [], idx: [] }; }

function push(S, g, color, shadeFn) {
  const base = S.pos.length / 3, p = g.attributes.position, n = g.attributes.normal;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    S.pos.push(x, y, z); S.nrm.push(n.getX(i), n.getY(i), n.getZ(i));
    const k = shadeFn ? shadeFn(x, y, z, n.getX(i), n.getY(i), n.getZ(i)) : 1;
    S.col.push(color[0] * k, color[1] * k, color[2] * k);
    S.uv.push(Math.atan2(z, x) / 6.283 * 3 + y * 0.11, y * 0.34 + (x + z) * 0.07);
  }
  for (let i = 0; i < g.index.count; i++) S.idx.push(base + g.index.getX(i));
}

/** An irregular mass of leaves: a noise-displaced, welded icosphere. */
function leafMass(S, cx, cy, cz, r, sy, detail, tone) {
  let g = new THREE.IcosahedronGeometry(1, detail);
  g = mergeVertices(g.deleteAttribute('uv').deleteAttribute('normal'));
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const k = 0.78 + 0.44 * hashN(Math.round(x * 3) + cx, Math.round(y * 3) + cy, Math.round(z * 3) + cz);
    p.setXYZ(i, cx + x * r * k, cy + y * r * sy * k, cz + z * r * k);
  }
  g.computeVertexNormals();
  // darker underside and interior, lighter crown: reads as depth without extra lighting
  push(S, g, [tone, tone, tone], (x, y, z, nx, ny) => 0.5 + 0.5 * (ny * 0.5 + 0.5) + 0.12 * (hashN(x, y, z) - 0.5));
}

function limb(S, x0, y0, z0, x1, y1, z1, r0, r1, sides) {
  const g = new THREE.CylinderGeometry(r1, r0, 1, sides, 1, true);
  const d = new THREE.Vector3(x1 - x0, y1 - y0, z1 - z0), len = d.length();
  g.scale(1, len, 1);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize()));
  g.translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
  push(S, g, [0.36, 0.27, 0.2]);
}

function finish(S) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(S.pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(S.nrm, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(S.col, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(S.uv, 2));
  g.setIndex(S.idx);
  return g;
}

/** Spreading broadleaf (rain tree, mango, oak): short trunk, forked limbs, wide layered crown. */
function broadleaf(near) {
  const S = sink();
  if (near) {
    limb(S, 0, 0, 0, 0.1, 2.9, 0, 0.3, 0.2, 6);
    const masses = [[1.7, 4.6, 0.3, 2.3], [-1.5, 4.4, -0.9, 2.1], [0.2, 4.9, 1.7, 2.0], [-0.3, 6.0, -0.2, 2.2], [0.6, 4.2, -1.9, 1.8]];
    for (const [x, y, z] of masses.slice(0, 4)) limb(S, 0.1, 2.7, 0, x * 0.75, y - 0.6, z * 0.75, 0.15, 0.07, 4);
    masses.forEach(([x, y, z, r], i) => leafMass(S, x, y, z, r, 0.72, 1, 0.92 + (i % 3) * 0.06));
  } else {
    limb(S, 0, 0, 0, 0, 3.2, 0, 0.3, 0.18, 3);
    leafMass(S, 0.3, 4.5, 0, 3.0, 0.68, 0, 0.95);
    leafMass(S, -0.6, 5.5, 0.4, 2.0, 0.7, 0, 1.05);
  }
  return finish(S);
}

/** Tall, narrower tree (neem, eucalyptus, poplar) or, in cold climates, a conifer. */
function tall(near, conifer) {
  const S = sink();
  limb(S, 0, 0, 0, 0, near ? 4.2 : 3.6, 0, 0.24, 0.13, near ? 6 : 3);
  if (conifer) {
    const tiers = near ? [[2.2, 3.4, 3.0], [1.7, 3.0, 4.8], [1.1, 2.6, 6.4]] : [[2.0, 4.2, 3.6], [1.2, 3.2, 5.8]];
    for (const [r, h, y] of tiers) {
      let g = new THREE.ConeGeometry(r, h, near ? 9 : 5, 1, true);
      g = mergeVertices(g.deleteAttribute('uv').deleteAttribute('normal'));
      g.translate(0, y, 0); g.computeVertexNormals();
      push(S, g, [0.8, 0.9, 0.85], (x, yy, z, nx, ny) => 0.6 + 0.4 * (ny * 0.5 + 0.5));
    }
  } else if (near) {
    [[0.3, 4.4, 0.2, 1.7], [-0.4, 5.8, -0.3, 1.6], [0.2, 7.2, 0.1, 1.3], [0.9, 5.2, -0.8, 1.2]].forEach(([x, y, z, r], i) => leafMass(S, x, y, z, r, 0.95, 1, 0.9 + (i % 2) * 0.1));
  } else {
    leafMass(S, 0, 4.6, 0, 1.9, 1.05, 0, 0.93);
    leafMass(S, 0.1, 6.6, 0, 1.4, 1.0, 0, 1.03);
  }
  return finish(S);
}

/** Palm (coconut / betel / date): slender curved trunk and a crown of arching fronds. */
function palm(near) {
  const S = sink();
  const segs = near ? 5 : 2, H = 7.2;
  for (let i = 0; i < segs; i++) {
    const t0 = i / segs, t1 = (i + 1) / segs;
    limb(S, t0 * t0 * 0.9, t0 * H, 0, t1 * t1 * 0.9, t1 * H, 0, 0.2 - t0 * 0.07, 0.2 - t1 * 0.07, near ? 5 : 3);
  }
  const fronds = near ? 10 : 5, cx = 0.9, cy = H;
  for (let f = 0; f < fronds; f++) {
    const a = (f / fronds) * 6.283 + 0.3, droop = 0.5 + 0.5 * hashN(f, 1, 2), L = 3.4, steps = near ? 4 : 2;
    const base = S.pos.length / 3;
    for (let k = 0; k <= steps; k++) {
      const t = k / steps, r = t * L, y = cy + Math.sin(t * 2.4) * 0.9 - t * t * (1.6 + droop);
      const w = (1 - t * 0.85) * 0.42;
      const px = cx + Math.cos(a) * r, pz = Math.sin(a) * r, sx = -Math.sin(a) * w, sz = Math.cos(a) * w;
      for (const s of [-1, 1]) {
        S.pos.push(px + sx * s, y - 0.12 * Math.abs(s), pz + sz * s); S.nrm.push(0, 1, 0);
        const c = 0.75 + 0.25 * t; S.col.push(c * 0.85, c, c * 0.8); S.uv.push(t * 2, s * 0.5 + 0.5);
      }
      if (k) { const v = base + k * 2; S.idx.push(v - 2, v - 1, v, v - 1, v + 1, v); }
    }
  }
  return finish(S);
}

function shrub() {
  const S = sink();
  leafMass(S, 0, 0.55, 0, 0.9, 0.7, 0, 0.9);
  leafMass(S, 0.6, 0.45, 0.3, 0.6, 0.7, 0, 1.0);
  return finish(S);
}

const leafTexture = () => canvasTexture(256, (g, S) => {
  g.fillStyle = '#5c7a45'; g.fillRect(0, 0, S, S);
  for (let i = 0; i < 2600; i++) {
    const l = 30 + Math.random() * 38, h = 82 + Math.random() * 46;
    g.fillStyle = `hsla(${h},${38 + Math.random() * 28}%,${l}%,0.85)`;
    g.beginPath();
    g.ellipse(Math.random() * S, Math.random() * S, 3 + Math.random() * 5, 1.5 + Math.random() * 2.5, Math.random() * 3.14, 0, 6.283);
    g.fill();
  }
  for (let i = 0; i < 500; i++) { g.fillStyle = 'rgba(10,22,8,0.5)'; g.fillRect(Math.random() * S, Math.random() * S, 2 + Math.random() * 4, 2 + Math.random() * 4); }
});

// ---- the system -----------------------------------------------------------------------------

export class Trees {
  constructor(city) {
    this.city = city;
    const q = this.tier = city.app.quality.tier;
    this.capacity = q === 'low' ? 3000 : q === 'medium' ? 6000 : q === 'high' ? 11000 : 16000;
    this.nearCap = q === 'low' ? 220 : q === 'medium' ? 420 : q === 'high' ? 700 : 1000;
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

    this.leafTex = leafTexture();
    const material = (doubleSide) => {
      const m = new THREE.MeshLambertNodeMaterial({ vertexColors: true, side: doubleSide ? THREE.DoubleSide : THREE.FrontSide });
      m.colorNode = attribute('color', 'vec3').mul(texture(this.leafTex, uv()).rgb.mul(1.9));
      return m;
    };
    const cap = this.capacity + 2400;                          // room for trees planted later
    const mkMesh = (geo, n, dbl) => {
      const mesh = new THREE.InstancedMesh(geo, material(dbl), n);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      // per-instance (x, y, z, scale) of the tree's base, so the shader knows each vertex's height on ITS tree
      const inst = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4).setUsage(THREE.DynamicDrawUsage);
      const I = instancedBufferAttribute(inst, 'vec4');
      // positionLocal is already instance-transformed (city metres); sway is applied in world axes
      const hn = clamp(positionLocal.y.sub(I.y).div(I.w.mul(TREE_H)), 0.0, 1.3);
      const w = windAt(city, I.xz);
      const speed = length(w);
      const lean = clamp(speed.mul(0.05), 0.0, 2.4).mul(I.w);
      const dir = w.div(speed.max(0.5));
      const phase = I.x.mul(0.37).add(I.z.mul(0.23));
      const gust = sin(time.mul(1.7).add(phase)).mul(0.35).add(0.75);
      const flutter = sin(time.mul(7.0).add(positionGeometry.x.mul(3.0)).add(positionGeometry.z.mul(2.3)).add(phase)).mul(clamp(speed.mul(0.012), 0.0, 0.5));
      const bend = hn.mul(hn).mul(lean).mul(gust).add(flutter.mul(hn));
      mesh.material.positionNode = positionLocal.add(vec3(dir.x.mul(bend), bend.mul(bend).mul(-0.12), dir.y.mul(bend)));
      mesh.userData.inst = inst;
      mesh.castShadow = true;
      mesh.frustumCulled = false;
      mesh.count = 0;
      mesh.setColorAt(0, new THREE.Color(1, 1, 1));
      city.group.add(mesh);
      return mesh;
    };
    // species: 0 broadleaf, 1 tall / conifer, 2 palm
    this.farMeshes = [mkMesh(broadleaf(false), cap, false), mkMesh(tall(false, conifer), cap, false), this.mix[2] ? mkMesh(palm(false), Math.ceil(cap * 0.3), true) : null];
    this.nearMeshes = [mkMesh(broadleaf(true), this.nearCap, false), mkMesh(tall(true, conifer), this.nearCap, false), this.mix[2] ? mkMesh(palm(true), Math.ceil(this.nearCap * 0.5), true) : null];

    // understory: shrubs and hedges, drawn only close to the camera
    const sm = new THREE.MeshLambertNodeMaterial({ vertexColors: true });
    sm.colorNode = attribute('color', 'vec3').mul(texture(this.leafTex, uv()).rgb.mul(1.8));
    this.shrubs = new ChunkedInstances(city, { geometry: shrub(), material: sm, cell: 48, radius: 200, max: q === 'low' ? 700 : q === 'medium' ? 1500 : 3000, hideAbove: 700 });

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
      c.setRGB(r, gg, b, THREE.SRGBColorSpace).lerp(new THREE.Color(0.16, 0.33, 0.1), 0.6);
      const s = 0.7 + Math.random() * 0.9;
      this.shrubs.add(x, city.heightAt(x, z), z, Math.random() * 6.28, s, s * (0.7 + Math.random() * 0.6), s, c.clone());
    }
  }

  add(x, z, photo = null, upload = true, room = 12) {
    if (this.list.length >= this.capacity + 2400) return null;
    const c = new THREE.Color();
    if (photo) c.setRGB(photo[0], photo[1], photo[2], THREE.SRGBColorSpace).lerp(new THREE.Color(0.2, 0.36, 0.13), 0.6);
    else c.setRGB(0.2, 0.36, 0.13);
    c.offsetHSL((Math.random() - 0.5) * 0.05, 0, (Math.random() - 0.5) * 0.08);
    let r = Math.random(), sp = r < this.mix[0] ? 0 : r < this.mix[0] + this.mix[1] ? 1 : 2;
    if (sp === 2 && !this.farMeshes[2]) sp = 0;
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

  /** Split trees between the detailed and the cheap meshes and rewrite the instance buffers. */
  _partition(force = false) {
    const f = this.city.focus;
    if (!force && Math.hypot(f.x - this._focus.x, f.z - this._focus.z) < 40) return;
    this._focus.x = f.x; this._focus.z = f.z;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), qy = new THREE.Quaternion(), p = new THREE.Vector3(), sc = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0), ax = new THREE.Vector3();
    const nN = [0, 0, 0], nF = [0, 0, 0];
    const useNear = this.city.camAlt < 1400;
    for (const t of this.list) {
      if (t.removed) continue;
      const d = Math.hypot(t.x - f.x, t.z - f.z);
      let mesh = null, i = 0;
      const nm = this.nearMeshes[t.species];
      if (useNear && d < NEAR_R && nm && nN[t.species] < nm.instanceMatrix.count) { mesh = nm; i = nN[t.species]++; }
      else { mesh = this.farMeshes[t.species]; if (nF[t.species] >= mesh.instanceMatrix.count) continue; i = nF[t.species]++; }
      qy.setFromAxisAngle(up, t.rot);
      if (t.tilt > 0) q.setFromAxisAngle(ax.set(t.fz, 0, -t.fx).normalize(), t.tilt).multiply(qy); else q.copy(qy);
      const leaf = 1 - t.strip * 0.3;
      m.compose(p.set(t.x, t.y - 0.15, t.z), q, sc.set(t.sx * leaf, t.s, t.sx * leaf));
      m.toArray(mesh.instanceMatrix.array, i * 16);
      const a = mesh.userData.inst.array;
      a[i * 4] = t.x; a[i * 4 + 1] = t.y; a[i * 4 + 2] = t.z; a[i * 4 + 3] = t.fallen ? 1e4 : t.s;        // a felled tree no longer sways
      const c = mesh.instanceColor.array;
      c[i * 3] = t.color.r; c[i * 3 + 1] = t.color.g; c[i * 3 + 2] = t.color.b;
    }
    for (let s = 0; s < 3; s++) for (const [mesh, n] of [[this.nearMeshes[s], nN[s]], [this.farMeshes[s], nF[s]]]) {
      if (!mesh) continue;
      mesh.count = n;
      mesh.instanceMatrix.needsUpdate = true; mesh.userData.inst.needsUpdate = true; mesh.instanceColor.needsUpdate = true;
    }
    this.city.shadowDirty = true;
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

  dispose() { this.leafTex.dispose(); this.shrubs.dispose(); }
}

const _bare = new THREE.Color(0.34, 0.27, 0.16);
const _tmp = [];
