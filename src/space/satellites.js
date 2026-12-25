// Every active satellite from CelesTrak, propagated with SGP4 and drawn as instanced sprites.
import * as THREE from 'three/webgpu';
import {
  instancedBufferAttribute, uniform, uv, vec2, vec4, float, length, smoothstep, dot, select,
} from 'three/tsl';
import { R } from '../core/geo.js';

const MU = 398600.4418;
const LIVE_URL = 'https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=tle';

function classify(m) {
  const n = m.name;
  if (/^ISS \(ZARYA\)|^CSS \(TIANHE\)|^HST$/.test(n)) return 'station';
  if (/STARLINK/.test(n)) return 'starlink';
  if (/ONEWEB/.test(n)) return 'oneweb';
  if (/^(GPS|NAVSTAR|GALILEO|GSAT0|BEIDOU|COSMOS 2[45]\d\d)|GLONASS/.test(n) && m.rev < 3) return 'nav';
  if (m.rev > 0.9 && m.rev < 1.1) return 'geo';
  if (m.rev < 6) return 'meo';
  return 'leo';
}
const KIND = {
  station: { color: [1.0, 0.35, 0.3], size: 2.4, label: 'Crewed station / observatory' },
  starlink: { color: [0.45, 0.62, 0.9], size: 0.75, label: 'Starlink' },
  oneweb: { color: [0.55, 0.8, 0.85], size: 0.85, label: 'OneWeb' },
  nav: { color: [1.0, 0.85, 0.3], size: 1.5, label: 'Navigation (GNSS)' },
  geo: { color: [1.0, 0.55, 0.2], size: 1.4, label: 'Geostationary' },
  meo: { color: [0.8, 0.9, 0.5], size: 1.2, label: 'Medium Earth orbit' },
  leo: { color: [0.75, 0.95, 1.0], size: 1.0, label: 'Low Earth orbit' },
};

export class Satellites {
  constructor(scene) {
    this.group = new THREE.Group();          // TEME frame; rotated into the Earth-fixed frame each frame
    scene.add(this.group);
    this.meta = [];
    this.count = 0;
    this.ready = false;
    this.selected = -1;
    this.onReady = null;
    this.sunEci = uniform(new THREE.Vector3(1, 0, 0));
    this.opacity = uniform(1);
    this.sizeScale = uniform(1);
    this._pending = false;
    this._stateMs = 0;
    this._lastReq = 0;

    this.worker = new Worker(new URL('./satWorker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this._onMessage(e.data);
  }

  async load() {
    let text = await fetch('/data/active.tle').then((r) => r.text());
    this.source = 'bundled snapshot';
    // refresh from CelesTrak at most every 3 hours (they ask clients not to poll)
    try {
      const last = +localStorage.getItem('ws.tle.t') || 0;
      if (Date.now() - last > 3 * 3600e3) {
        localStorage.setItem('ws.tle.t', String(Date.now()));
        const res = await fetch(LIVE_URL, { signal: AbortSignal.timeout(8000) });
        if (res.ok) {
          const live = await res.text();
          if (live.length > 500000 && live.includes('ISS (ZARYA)')) { text = live; this.source = 'CelesTrak live'; }
        }
      }
    } catch { /* offline: bundled elements are fine */ }
    this.worker.postMessage({ type: 'init', text });
  }

  _onMessage(m) {
    if (m.type === 'ready') { this._build(m.meta); return; }
    if (m.type === 'state') {
      this._pending = false;
      this.p0 = m.pos; this.v0 = m.vel; this._stateMs = m.ms;
      // per-satellite angular rate for circular-arc extrapolation between SGP4 updates
      const n = this.count, w = this.omega;
      for (let i = 0; i < n; i++) {
        const x = m.pos[i * 3], y = m.pos[i * 3 + 1], z = m.pos[i * 3 + 2];
        const vx = m.vel[i * 3], vy = m.vel[i * 3 + 1], vz = m.vel[i * 3 + 2];
        w[i] = Math.hypot(vx, vy, vz) / Math.hypot(x, y, z);
      }
      this.ready = true;
      return;
    }
    if (m.type === 'orbit' && m.index === this.selected) {
      const pts = [];
      for (let k = 0; k < m.pts.length; k += 3) if (!Number.isNaN(m.pts[k])) pts.push(m.pts[k], m.pts[k + 1], m.pts[k + 2]);
      this.orbit.geometry.dispose();
      this.orbit.geometry = new THREE.BufferGeometry();
      this.orbit.geometry.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      this.orbit.visible = true;
      this.periodMin = m.periodMin;
    }
  }

  _build(meta) {
    this.meta = meta;
    const n = this.count = meta.length;
    this.pos = new Float32Array(n * 3);
    this.omega = new Float32Array(n);
    const col = new Float32Array(n * 4);
    this.kinds = new Array(n);
    this.stats = {};
    for (let i = 0; i < n; i++) {
      const kind = classify(meta[i]);
      this.kinds[i] = kind;
      this.stats[kind] = (this.stats[kind] || 0) + 1;
      const k = KIND[kind];
      col[i * 4] = k.color[0]; col[i * 4 + 1] = k.color[1]; col[i * 4 + 2] = k.color[2]; col[i * 4 + 3] = k.size;
    }
    this.posAttr = new THREE.InstancedBufferAttribute(this.pos, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    const colAttr = new THREE.InstancedBufferAttribute(col, 4);

    const mat = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
    const p = instancedBufferAttribute(this.posAttr, 'vec3');
    const c = instancedBufferAttribute(colAttr, 'vec4');
    mat.positionNode = p;
    // constant size on screen
    mat.sizeAttenuation = false;
    mat.scaleNode = c.w.mul(0.0038).mul(this.sizeScale);
    const d = length(uv().sub(vec2(0.5)));
    const core = smoothstep(0.5, 0.08, d);
    // satellites inside Earth's shadow are dark
    const along = dot(p, this.sunEci);
    const perp = length(p.sub(this.sunEci.mul(along)));
    const lit = select(along.lessThan(0.0).and(perp.lessThan(R)), float(0.22), float(1.0));
    mat.colorNode = vec4(c.rgb.mul(lit), core.mul(core).mul(this.opacity));
    this.mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), mat, n);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 60;
    this.group.add(this.mesh);

    // orbit of the selected satellite
    this.orbit = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x7cf5c4, transparent: true, opacity: 0.85, depthWrite: false, fog: false }));
    this.orbit.frustumCulled = false;
    this.orbit.visible = false;
    this.orbit.renderOrder = 61;
    this.group.add(this.orbit);

    this.onReady?.(this);
  }

  update(simMs, gast, sunDirEcef, altKm) {
    this.group.rotation.y = -gast;
    this.group.updateMatrixWorld();
    if (!this.count) return;
    // Sun direction expressed in the satellites' inertial frame
    this.sunEci.value.copy(sunDirEcef).applyAxisAngle(THREE.Object3D.DEFAULT_UP, gast);
    // fade out near the ground, where they would only be clutter
    this.opacity.value = THREE.MathUtils.smoothstep(altKm, 150, 900) * (this.visible === false ? 0 : 1);
    this.mesh.visible = this.opacity.value > 0.01;
    this.sizeScale.value = 1;

    const now = performance.now();
    const drift = Math.abs(simMs - this._stateMs) / 1000;
    if (!this._pending && (drift > 25 || !this.ready) && now - this._lastReq > 120) {
      this._pending = true; this._lastReq = now;
      this.worker.postMessage({ type: 'prop', ms: simMs });
    }
    if (!this.ready || !this.mesh.visible) return;

    const dt = (simMs - this._stateMs) / 1000;
    const n = this.count, p0 = this.p0, v0 = this.v0, w = this.omega, out = this.pos;
    for (let i = 0; i < n; i++) {
      const k = i * 3, x = p0[k];
      if (x !== x) { out[k] = 1e9; continue; }
      const a = w[i] * dt, ca = Math.cos(a), sa = Math.sin(a) / w[i];
      out[k] = x * ca + v0[k] * sa;
      out[k + 1] = p0[k + 1] * ca + v0[k + 1] * sa;
      out[k + 2] = p0[k + 2] * ca + v0[k + 2] * sa;
    }
    this.posAttr.needsUpdate = true;
  }

  /** Nearest satellite to a screen point (pixels), ignoring those hidden behind the planet. */
  pick(x, y, camera, width, height, maxPx = 12, onlyKind = null) {
    if (!this.ready || !this.mesh?.visible) return -1;
    const m = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(this.group.matrixWorld);
    const e = m.elements, cam = camera.position;
    const local = cam.clone().applyMatrix4(this.group.matrixWorld.clone().invert());
    let best = -1, bestD = maxPx * maxPx;
    const p = this.pos;
    for (let i = 0; i < this.count; i++) {
      if (onlyKind && this.kinds[i] !== onlyKind) continue;
      const X = p[i * 3], Y = p[i * 3 + 1], Z = p[i * 3 + 2];
      const w = e[3] * X + e[7] * Y + e[11] * Z + e[15];
      if (w <= 0) continue;
      const sx = ((e[0] * X + e[4] * Y + e[8] * Z + e[12]) / w * 0.5 + 0.5) * width;
      const sy = (0.5 - (e[1] * X + e[5] * Y + e[9] * Z + e[13]) / w * 0.5) * height;
      const d = (sx - x) ** 2 + (sy - y) ** 2;
      if (d >= bestD) continue;
      // occlusion: does the segment camera->satellite pass through the planet?
      const dx = X - local.x, dy = Y - local.y, dz = Z - local.z;
      const len2 = dx * dx + dy * dy + dz * dz;
      const t = -(local.x * dx + local.y * dy + local.z * dz) / len2;
      if (t > 0 && t < 1) {
        const cx = local.x + dx * t, cy = local.y + dy * t, cz = local.z + dz * t;
        if (cx * cx + cy * cy + cz * cz < R * R) continue;
      }
      best = i; bestD = d;
    }
    return best;
  }

  select(i, simMs) {
    this.selected = i;
    this.orbit.visible = false;
    if (i >= 0) this.worker.postMessage({ type: 'orbit', index: i, ms: simMs });
  }

  info(i) {
    const m = this.meta[i];
    if (!m) return null;
    const x = this.pos[i * 3], y = this.pos[i * 3 + 1], z = this.pos[i * 3 + 2];
    const r = Math.hypot(x, y, z);
    const a = Math.cbrt(MU / ((m.rev * 2 * Math.PI) / 86400) ** 2);
    return {
      name: m.name, id: m.id, kind: KIND[this.kinds[i]].label,
      altKm: r - R, speedKms: Math.sqrt(MU * (2 / r - 1 / a)),
      periodMin: 1440 / m.rev, inc: m.inc, ecc: m.ecc,
      apogee: a * (1 + m.ecc) - R, perigee: a * (1 - m.ecc) - R,
    };
  }

  /** Earth-fixed world position of a satellite. */
  worldPos(i, out = new THREE.Vector3()) {
    return out.set(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]).applyMatrix4(this.group.matrixWorld);
  }
}

export { KIND as SAT_KINDS };
