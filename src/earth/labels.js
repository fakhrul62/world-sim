// Screen-space place labels (countries, cities, regions, notable satellites) with collision avoidance.
import * as THREE from 'three/webgpu';
import { R, llToVec3 } from '../core/geo.js';

const POOL = 90;
const _v = new THREE.Vector3();

export class Labels {
  constructor(container, borders) {
    this.el = document.createElement('div');
    this.el.className = 'labels';
    container.appendChild(this.el);
    this.borders = borders;
    this.cities = [];
    this.visible = true;
    this.extra = () => [];           // () => [{text, pos:Vector3(world), cls, pri}] for dynamic things
    this.onPick = null;
    this.pool = [];
    for (let i = 0; i < POOL; i++) {
      const d = document.createElement('div');
      d.className = 'label';
      d.style.display = 'none';
      d.addEventListener('click', () => d._item && this.onPick?.(d._item));
      this.el.appendChild(d);
      this.pool.push(d);
    }
    this.active = [];
    this.frame = 0;
  }

  async load() {
    const raw = await fetch('/data/cities.json').then((r) => r.json());
    this.cities = raw.map(([name, lat, lon, pop, country, capital, region]) => ({
      type: 'city', name, lat, lon, pop, country, capital: !!capital, region, dir: llToVec3(lat, lon, 1),
    }));
  }

  _candidates(camera, altKm) {
    const out = [];
    const camDir = _v.copy(camera.position).normalize().clone();
    const limit = Math.cos(Math.min(Math.acos(Math.min(1, R / camera.position.length())), 1.2) * 0.98);
    const b = this.borders;

    for (const e of this.extra()) out.push(e);

    if (altKm > 250 && altKm < 14000) {
      // country names: bigger countries first, small ones only when close
      const minArea = altKm > 6000 ? 250 : altKm > 2500 ? 40 : altKm > 1000 ? 6 : 0;
      for (const c of b.countries) {
        if (c.area < minArea) continue;
        if (!c.dir) c.dir = llToVec3(c.label[0], c.label[1], 1);
        if (c.dir.dot(camDir) < limit) continue;
        out.push({ item: c, text: c.name, dir: c.dir, cls: 'country', pri: 1000 + Math.min(900, c.area) });
      }
    }
    const sel = b.selection;
    const country = sel?.type === 'country' ? sel.items[0] : sel?.type === 'region' ? sel.items[0].country : null;
    const regs = country && b.regions.get(country.iso3);
    if (regs && altKm < 4000 && altKm > 40) {
      for (const r of regs) {
        if (!r.dir) r.dir = llToVec3(r.label[0], r.label[1], 1);
        if (r.dir.dot(camDir) < limit) continue;
        out.push({ item: r, text: r.name, dir: r.dir, cls: 'region', pri: 800 });
      }
    }
    if (altKm < 9000) {
      const minPop = altKm > 5000 ? 6e6 : altKm > 2500 ? 2.5e6 : altKm > 1200 ? 9e5 : altKm > 500 ? 2.5e5 : altKm > 200 ? 6e4 : 0;
      let n = 0;
      const capitalsToo = altKm < 3000;
      for (const c of this.cities) {               // sorted by population, largest first
        if (c.pop < minPop) {
          if (!capitalsToo) break;
          if (!c.capital) continue;
        }
        if (c.dir.dot(camDir) < limit) continue;
        out.push({ item: c, text: c.name, dir: c.dir, cls: c.capital ? 'city capital' : 'city', pri: 100 + Math.log10(c.pop + 10) * 60 + (c.capital ? 80 : 0) });
        if (++n > 400) break;
      }
    }
    return out;
  }

  update(camera, altKm, width, height) {
    this.frame++;
    if (!this.visible) { if (this.active.length) { for (const d of this.pool) d.style.display = 'none'; this.active.length = 0; } return; }

    const pm = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const project = (c) => {
      const p = c.pos ? _v.copy(c.pos) : _v.copy(c.dir).multiplyScalar(R + (c.h || 0));
      // hide anything behind the horizon
      if (!c.pos || c.occlude !== false) {
        const camP = camera.position;
        const dx = p.x - camP.x, dy = p.y - camP.y, dz = p.z - camP.z;
        const t = -(camP.x * dx + camP.y * dy + camP.z * dz) / (dx * dx + dy * dy + dz * dz);
        if (t > 0 && t < 0.999) {
          const cx = camP.x + dx * t, cy = camP.y + dy * t, cz = camP.z + dz * t;
          if (cx * cx + cy * cy + cz * cz < (R - 2) * (R - 2)) return null;
        }
      }
      p.applyMatrix4(pm);
      if (p.z < -1 || p.z > 1) return null;
      const x = (p.x * 0.5 + 0.5) * width, y = (0.5 - p.y * 0.5) * height;
      if (x < -40 || x > width + 40 || y < -20 || y > height + 20) return null;
      return [x, y];
    };

    // re-run the layout a few times a second; in between just move the chosen labels
    if (this.frame % 8 === 1 || !this.chosen) {
      const cands = this._candidates(camera, altKm).sort((a, b) => b.pri - a.pri);
      const boxes = [];
      const chosen = [];
      for (const c of cands) {
        if (chosen.length >= POOL) break;
        const s = project(c);
        if (!s) continue;
        const w = c.text.length * (c.cls.startsWith('country') ? 8.5 : 6.6) + 18, h = 18;
        const x0 = s[0] - (c.cls.startsWith('city') ? 6 : w / 2), y0 = s[1] - h / 2;
        let hit = false;
        for (const b of boxes) if (x0 < b[2] && x0 + w > b[0] && y0 < b[3] && y0 + h > b[1]) { hit = true; break; }
        if (hit) continue;
        boxes.push([x0 - 4, y0 - 3, x0 + w + 4, y0 + h + 3]);
        chosen.push(c);
      }
      this.chosen = chosen;
      // bind to pool elements, reusing the element a label already had to avoid flicker
      const free = new Set(this.pool);
      const byKey = new Map(this.active.map((d) => [d._key, d]));
      const next = [];
      for (const c of chosen) {
        const key = c.cls + '|' + c.text;
        const d = byKey.get(key);
        if (d && free.has(d)) { free.delete(d); d._c = c; next.push(d); c._d = d; }
      }
      for (const c of chosen) {
        if (c._d) continue;
        const d = free.values().next().value;
        if (!d) break;
        free.delete(d);
        d._key = c.cls + '|' + c.text; d._c = c; d._item = c.item;
        d.className = 'label ' + c.cls;
        d.textContent = c.text;
        d.style.display = '';
        next.push(d);
      }
      for (const d of free) if (d.style.display !== 'none') { d.style.display = 'none'; d._key = null; }
      this.active = next;
    }

    for (const d of this.active) {
      const s = project(d._c);
      if (!s) { d.style.opacity = '0'; continue; }
      d.style.opacity = '';
      d.style.transform = `translate3d(${s[0].toFixed(1)}px, ${s[1].toFixed(1)}px, 0)`;
    }
  }
}
