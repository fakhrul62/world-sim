// Political geography: country outlines, continent / country / region picking and highlighting.
import * as THREE from 'three/webgpu';
import { uniform, positionWorld, cameraPosition, normalize, dot, length, smoothstep, texture, uv, vec4, float } from 'three/tsl';
import { R, llToVec3 } from '../core/geo.js';

const LINE_R = R + 0.4;

/** Opacity factor that hides geometry on the far side of the planet (no depth test needed). */
const nearSide = () => {
  const up = normalize(positionWorld);
  const h = dot(up, cameraPosition).sub(R).div(length(cameraPosition).sub(R).max(0.001));
  return smoothstep(0.0, 0.04, h);
};

function ringsToSegments(polys, out, radius = LINE_R) {
  const a = new THREE.Vector3(), b = new THREE.Vector3();
  for (const poly of polys) for (const ring of poly) {
    for (let i = 0; i + 3 < ring.length; i += 2) {
      // subdivide long edges so they follow the sphere instead of cutting through it
      const lon0 = ring[i], lat0 = ring[i + 1], lon1 = ring[i + 2], lat1 = ring[i + 3];
      const span = Math.max(Math.abs(lon1 - lon0), Math.abs(lat1 - lat0));
      if (span > 180) continue;                       // antimeridian seam
      const steps = Math.max(1, Math.ceil(span / 2));
      for (let s = 0; s < steps; s++) {
        const t0 = s / steps, t1 = (s + 1) / steps;
        llToVec3(lat0 + (lat1 - lat0) * t0, lon0 + (lon1 - lon0) * t0, radius, a);
        llToVec3(lat0 + (lat1 - lat0) * t1, lon0 + (lon1 - lon0) * t1, radius, b);
        out.push(a.x, a.y, a.z, b.x, b.y, b.z);
      }
    }
  }
}

function pointInRings(lon, lat, poly) {
  let inside = false;
  for (const ring of poly) {
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
      const xi = ring[i], yi = ring[i + 1], xj = ring[j], yj = ring[j + 1];
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

function lineMaterial(color, opacityUniform) {
  const m = new THREE.LineBasicNodeMaterial({ transparent: true, depthTest: false, depthWrite: false, fog: false });
  m.colorNode = vec4(color.r, color.g, color.b, 1);
  m.opacityNode = nearSide().mul(opacityUniform);
  return m;
}

export class Borders {
  constructor(scene) {
    this.scene = scene;
    this.countries = [];
    this.continents = new Map();
    this.regions = new Map();           // iso3 -> [{name, bbox, polys}]
    this.visible = true;
    this.selection = null;              // {type, name, items:[country|region], bbox}
    this.hover = null;

    this.baseOpacity = uniform(0.5);
    this.hiOpacity = uniform(1.0);
    this.fillOpacity = uniform(0.0);

    this.lines = new THREE.LineSegments(new THREE.BufferGeometry(), lineMaterial(new THREE.Color(0.75, 0.88, 1.0), this.baseOpacity));
    this.hoverLines = new THREE.LineSegments(new THREE.BufferGeometry(), lineMaterial(new THREE.Color(1, 1, 1), this.hiOpacity));
    this.selLines = new THREE.LineSegments(new THREE.BufferGeometry(), lineMaterial(new THREE.Color(0.35, 0.85, 1.0), this.hiOpacity));
    this.regionLines = new THREE.LineSegments(new THREE.BufferGeometry(), lineMaterial(new THREE.Color(1.0, 0.86, 0.5), this.baseOpacity));
    for (const [l, o] of [[this.lines, 70], [this.regionLines, 71], [this.selLines, 72], [this.hoverLines, 73]]) {
      l.frustumCulled = false; l.renderOrder = o; l.visible = false; scene.add(l);
    }

    // selection fill: polygons painted into an equirectangular mask
    this.canvas = document.createElement('canvas');
    this.canvas.width = 4096; this.canvas.height = 2048;
    this.ctx = this.canvas.getContext('2d');
    this.maskTex = new THREE.CanvasTexture(this.canvas);
    this.maskTex.wrapS = THREE.RepeatWrapping;
    const fm = new THREE.MeshBasicNodeMaterial({ transparent: true, depthTest: false, depthWrite: false, fog: false });
    const mask = texture(this.maskTex, uv()).r;
    fm.colorNode = vec4(0.3, 0.78, 1.0, 1.0);
    fm.opacityNode = mask.mul(this.fillOpacity).mul(nearSide());
    this.fill = new THREE.Mesh(new THREE.SphereGeometry(R + 0.3, 128, 64), fm);
    this.fill.renderOrder = 65;
    this.fill.visible = false;
    scene.add(this.fill);
  }

  async load() {
    this.countries = await fetch('/data/countries.json').then((r) => r.json());
    const seg = [];
    for (const c of this.countries) {
      ringsToSegments(c.polys, seg);
      c.area = (c.bbox[2] - c.bbox[0]) * (c.bbox[3] - c.bbox[1]);
      if (!this.continents.has(c.continent)) this.continents.set(c.continent, []);
      this.continents.get(c.continent).push(c);
    }
    this.lines.geometry.setAttribute('position', new THREE.Float32BufferAttribute(seg, 3));
    this.lines.visible = true;
  }

  // ---- queries ------------------------------------------------------------------

  countryAt(lat, lon) {
    let best = null;
    for (const c of this.countries) {
      const b = c.bbox;
      if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) continue;
      for (const poly of c.polys) if (pointInRings(lon, lat, poly)) { if (!best || c.area < best.area) best = c; break; }
    }
    return best;
  }

  regionAt(lat, lon, iso3) {
    const list = this.regions.get(iso3);
    if (!list) return null;
    for (const r of list) {
      const b = r.bbox;
      if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) continue;
      for (const poly of r.polys) if (pointInRings(lon, lat, poly)) return r;
    }
    return null;
  }

  /** Lazily fetch first-level administrative regions (states / divisions) of a country. */
  async loadRegions(country) {
    const iso = country.iso3;
    if (this.regions.has(iso)) return this.regions.get(iso);
    this.regions.set(iso, null);
    try {
      const meta = await fetch(`https://www.geoboundaries.org/api/current/gbOpen/${iso}/ADM1/`).then((r) => r.json());
      const gj = await fetch(meta.simplifiedGeometryGeoJSON).then((r) => r.json());
      const list = gj.features.map((f) => {
        const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
        let w = 180, e = -180, s = 90, n = -90;
        const out = polys.map((poly) => poly.map((ring) => {
          const flat = new Float32Array(ring.length * 2);
          ring.forEach(([lon, lat], i) => {
            flat[i * 2] = lon; flat[i * 2 + 1] = lat;
            if (lon < w) w = lon; if (lon > e) e = lon; if (lat < s) s = lat; if (lat > n) n = lat;
          });
          return flat;
        }));
        return { type: 'region', name: f.properties.shapeName, country, bbox: [w, s, e, n], polys: out, label: [(s + n) / 2, (w + e) / 2] };
      });
      this.regions.set(iso, list);
      return list;
    } catch (err) {
      console.warn('regions unavailable for', iso, err);
      this.regions.delete(iso);
      return null;
    }
  }

  // ---- highlighting ---------------------------------------------------------------

  _setLines(obj, items) {
    const seg = [];
    for (const it of items) ringsToSegments(it.polys, seg, LINE_R + 0.2);
    obj.geometry.dispose();
    obj.geometry = new THREE.BufferGeometry();
    obj.geometry.setAttribute('position', new THREE.Float32BufferAttribute(seg, 3));
    obj.visible = seg.length > 0 && this.visible;
  }

  setHover(item) {
    if (item === this.hover) return;
    this.hover = item;
    this._setLines(this.hoverLines, item ? (item.items || [item]) : []);
  }

  /** selection: {type:'continent'|'country'|'region', name, items:[...]} or null */
  setSelection(sel) {
    this.selection = sel;
    const items = sel ? sel.items : [];
    this._setLines(this.selLines, items);
    const g = this.ctx, W = this.canvas.width, H = this.canvas.height;
    g.clearRect(0, 0, W, H);
    g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
    if (items.length) {
      g.fillStyle = '#fff';
      for (const it of items) for (const poly of it.polys) {
        g.beginPath();
        for (const ring of poly) {
          for (let i = 0; i < ring.length; i += 2) {
            const x = ((ring[i] + 180) / 360) * W, y = ((90 - ring[i + 1]) / 180) * H;
            i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
          }
          g.closePath();
        }
        g.fill('evenodd');
      }
      let w = 180, e = -180, s = 90, n = -90;
      for (const it of items) { w = Math.min(w, it.bbox[0]); s = Math.min(s, it.bbox[1]); e = Math.max(e, it.bbox[2]); n = Math.max(n, it.bbox[3]); }
      sel.bbox = [w, s, e, n];
    }
    this.maskTex.needsUpdate = true;
    this.fill.visible = items.length > 0;

    // show region outlines of the selected country
    const country = sel?.type === 'country' ? sel.items[0] : sel?.type === 'region' ? sel.items[0].country : null;
    const regs = country && this.regions.get(country.iso3);
    this._setLines(this.regionLines, regs || []);
  }

  refreshRegions() { if (this.selection) this.setSelection(this.selection); }

  update(altKm) {
    // political lines belong to the big picture; fade them out near street level
    const f = THREE.MathUtils.smoothstep(altKm, 25, 250);
    this.baseOpacity.value = THREE.MathUtils.lerp(0.5, 0.26, THREE.MathUtils.smoothstep(altKm, 1500, 12000)) * f;
    this.hiOpacity.value = 0.95 * f;
    this.fillOpacity.value = 0.2 * THREE.MathUtils.smoothstep(altKm, 60, 600);
    const on = this.visible && f > 0.01;
    this.lines.visible = on;
    this.hoverLines.visible = on && !!this.hover;
    this.selLines.visible = on && !!this.selection;
    this.regionLines.visible = on && this.regionLines.geometry.attributes.position?.count > 0;
    this.fill.visible = this.visible && !!this.selection && this.fillOpacity.value > 0.005;
  }
}

/** Camera distance that frames a lat/lon box. */
export function distanceForBox(bbox, fovDeg = 42) {
  const [w, s, e, n] = bbox;
  const latC = (s + n) / 2;
  const hKm = ((n - s) * Math.PI / 180) * R;
  const wKm = ((e - w) * Math.PI / 180) * R * Math.cos(latC * Math.PI / 180);
  const size = Math.max(hKm, wKm * 0.7, 30);
  return Math.min(26000, (size * 0.75) / Math.tan((fovDeg * Math.PI / 180) / 2));
}
