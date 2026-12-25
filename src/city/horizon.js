// Layer 3 of the 3-Layer Whole-Country Architecture:
// Horizon LOD Skyline Ring — extrudes simplified low-poly metropolitan skyline buildings
// from zoom-12 OpenFreeMap vector tiles across a 14 x 14 km ring around the detailed city patch
// in a single draw call so the city stretches seamlessly to the horizon.
import * as THREE from 'three/webgpu';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { DEG } from '../core/geo.js';

const WORLD_M = 40075016.686;
const Z = 12;
let _tplPromise = null;
const tileTemplate = () => (_tplPromise ??= fetch('https://tiles.openfreemap.org/planet').then((r) => r.json()).then((j) => j.tiles[0]));
const mercX = (lon) => (lon + 180) / 360;
const mercY = (lat) => { const s = Math.sin(lat * DEG); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };

export class HorizonSkyline {
  constructor(city) {
    this.city = city;
    this.mesh = null;
    this.disposed = false;
    this._load().catch((e) => console.warn('horizon skyline skipped', e));
  }

  async _load() {
    const city = this.city;
    const outerHalf = 7000; // 14 x 14 km skyline ring around the detailed city
    const innerSkip = city.half - 40;
    const tpl = await tileTemplate();
    if (this.disposed || city.disposed) return;

    const mx0 = mercX(city.lon), my0 = mercY(city.lat);
    const k = WORLD_M * Math.cos(city.lat * DEG);
    const dim = 2 ** Z;
    const tx0 = Math.floor((mx0 - outerHalf / k) * dim), tx1 = Math.floor((mx0 + outerHalf / k) * dim);
    const ty0 = Math.floor((my0 - outerHalf / k) * dim), ty1 = Math.floor((my0 + outerHalf / k) * dim);

    const jobs = [];
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const url = tpl.replace('{z}', Z).replace('{x}', tx).replace('{y}', ty);
        jobs.push(fetch(url).then((r) => (r.ok ? r.arrayBuffer() : null)).then((buf) => ({ tx, ty, buf })).catch(() => ({ tx, ty, buf: null })));
      }
    }
    const tiles = await Promise.all(jobs);
    if (this.disposed || city.disposed) return;

    // Build merged silhouette boxes for outer-ring urban blocks/buildings (1 single draw call!)
    const pos = [], nrm = [], col = [], idx = [];
    const addBox = (x0, x1, z0, z1, y0, y1, cr, cg, cb) => {
      const base = pos.length / 3;
      // 4 walls + roof (5 quads = 20 verts, 30 indices)
      const q = (ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, nx, ny, nz, shade) => {
        const s = pos.length / 3;
        pos.push(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz);
        nrm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
        const r = cr * shade, g = cg * shade, b = cb * shade;
        col.push(r, g, b, r, g, b, r, g, b, r, g, b);
        idx.push(s, s + 1, s + 2, s, s + 2, s + 3);
      };
      q(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, 0, 0, 1, 0.92);
      q(x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0, 0, 0, -1, 0.78);
      q(x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1, 1, 0, 0, 0.86);
      q(x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0, -1, 0, 0, 0.74);
      q(x0, y1, z1, x1, y1, z1, x1, y1, z0, x0, y1, z0, 0, 1, 0, 1.0);
      return base;
    };

    let count = 0;
    const MAX_BLOCKS = city.app.quality.tier === 'low' ? 1800 : 4500;
    const seen = new Set(); // coarse grid dedup for skyline silhouettes

    for (const { tx, ty, buf } of tiles) {
      if (!buf || count >= MAX_BLOCKS) continue;
      let vt;
      try { vt = new VectorTile(new PbfReader(new Uint8Array(buf))); } catch { continue; }
      const layer = vt.layers.building || vt.layers.landuse;
      if (!layer) continue;
      const toX = (px, ext) => ((tx + px / ext) / dim - mx0) * k;
      const toZ = (py, ext) => ((ty + py / ext) / dim - my0) * k;

      for (let i = 0; i < layer.length && count < MAX_BLOCKS; i++) {
        const f = layer.feature(i);
        if (f.type !== 3) continue;
        const p = f.properties || {};
        if (!vt.layers.building && p.class !== 'residential' && p.class !== 'commercial' && p.class !== 'industrial') continue;
        const ext = f.extent || 4096;
        const geom = f.loadGeometry();
        if (!geom.length || geom[0].length < 3) continue;
        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
        for (const pt of geom[0]) {
          const x = toX(pt.x, ext), z = toZ(pt.y, ext);
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        }
        const cx = (minX + maxX) * 0.5, cz = (minZ + maxZ) * 0.5;
        // Skip anything inside the inner detailed city square or beyond 7 km
        if (Math.abs(cx) < innerSkip && Math.abs(cz) < innerSkip) continue;
        if (Math.abs(cx) > outerHalf || Math.abs(cz) > outerHalf) continue;

        const key = `${Math.floor(cx / 35)},${Math.floor(cz / 35)}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const w = Math.min(45, Math.max(12, maxX - minX));
        const d = Math.min(45, Math.max(12, maxZ - minZ));
        const seed = Math.abs(Math.sin(cx * 0.017 + cz * 0.031) * 43758.5453) % 1;
        const h = p.render_height || (10 + Math.pow(seed, 2.2) * 42);
        const y0 = -6; // slightly recessed below sphere curvature so skyline blocks never float
        const shade = 0.62 + seed * 0.22;
        addBox(cx - w * 0.5, cx + w * 0.5, cz - d * 0.5, cz + d * 0.5, y0, y0 + h, shade * 0.95, shade * 0.93, shade * 0.9);
        count++;
      }
    }

    if (!pos.length || this.disposed || city.disposed) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setIndex(idx);
    const mat = new THREE.MeshLambertNodeMaterial({ vertexColors: true });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    city.group.add(this.mesh);
  }

  update() {}

  dispose() {
    this.disposed = true;
    if (this.mesh) {
      this.city.group.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh.material.dispose();
      this.mesh = null;
    }
  }
}
