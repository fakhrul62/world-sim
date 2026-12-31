// Camera rig for a planet: orbit a ground target with distance / heading / tilt.
// Everything is damped, wheel zoom homes in on the cursor, and flyTo() uses GSAP.
import * as THREE from 'three/webgpu';
import gsap from 'gsap';
import { R, DEG, llToVec3, vec3ToLL, enu, clamp, wrapLon, smoothstep } from './geo.js';

const _ray = new THREE.Raycaster();
const _ndc = new THREE.Vector2();
const _v = new THREE.Vector3();

export class GlobeControls {
  constructor(camera, dom) {
    this.camera = camera;
    this.dom = dom;
    this.cur = { lat: 18, lon: 78, dist: 21000, heading: 0, tilt: 0 };
    this.goal = { ...this.cur };
    this.minDist = 0.015;
    this.maxDist = 90000;
    this.orbitMode = false;
    this.walkMode = false;
    this.externalCamera = false;            // the street game drives the camera: map input is off
    this.spinMode = false;
    this.followFn = null;                   // () => { lat, lon, heading? } | null
    this.pointers = new Map();              // active touch/pointer positions for multi-touch
    this.pinch = null;
    this.groundElev = () => 0;              // (lat, lon) => km above sea level
    this.target = new THREE.Vector3();      // world position of the look-at point
    this.altKm = this.cur.dist;
    this.flying = false;
    this.autoRotate = true;
    this.lastInput = -1e9;
    this.vel = { lat: 0, lon: 0 };
    this.keys = new Set();
    this.drag = null;
    /** Tools can claim the pointer: (event, phase:'down'|'move'|'up') => true to consume. */
    this.intercept = null;
    this.onClick = null;                    // (event) => void, fired for a press without drag
    this.onHover = null;
    this._bind();
  }

  // ---- public helpers -------------------------------------------------------

  maxTilt() {
    return 88 * DEG;
  }

  /** Ground point under a screen position, or null when the ray misses the planet. */
  pickGround(clientX, clientY, radius = this.target.length()) {
    const rect = this.dom.getBoundingClientRect();
    _ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    _ray.setFromCamera(_ndc, this.camera);
    const o = _ray.ray.origin, d = _ray.ray.direction;
    const b = o.dot(d), c = o.lengthSq() - radius * radius;
    const disc = b * b - c;
    if (disc < 0) return null;
    const t = -b - Math.sqrt(disc);
    if (t < 0) return null;
    const p = o.clone().addScaledVector(d, t);
    const ll = vec3ToLL(p);
    return { lat: ll.lat, lon: ll.lon, point: p, ray: _ray.ray.clone() };
  }

  /** World-space ray for a screen position. */
  rayAt(clientX, clientY) {
    const rect = this.dom.getBoundingClientRect();
    _ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    _ray.setFromCamera(_ndc, this.camera);
    return _ray.ray.clone();
  }

  flyTo({ lat, lon, dist, tilt = null, heading = 0, duration = null, onComplete = null }) {
    this.stopFlight();
    const s = { ...this.cur };
    const e = {
      lat, lon,
      dist: clamp(dist ?? s.dist, this.minDist, this.maxDist),
      heading,
      tilt: tilt ?? 0,
    };
    const A = llToVec3(s.lat, s.lon, 1), B = llToVec3(e.lat, e.lon, 1);
    const ang = A.angleTo(B);
    const ls = Math.log(s.dist), le = Math.log(e.dist);
    const peak = Math.log(Math.max(s.dist, e.dist, ang * R * 0.8));
    const bump = Math.max(0, peak - Math.max(ls, le));
    const dh = wrapLon((e.heading - s.heading) / DEG) * DEG;
    const dur = duration ?? clamp(1.2 + ang * 1.4 + Math.abs(ls - le) * 0.28, 1.2, 6.5);
    const p = { t: 0 };
    this.flying = true;
    this.vel.lat = this.vel.lon = 0;
    this._tween = gsap.to(p, {
      t: 1, duration: dur, ease: 'power2.inOut',
      onUpdate: () => {
        const t = p.t;
        let v;
        if (ang < 1e-7) v = B;
        else {
          const sa = Math.sin(ang);
          v = A.clone().multiplyScalar(Math.sin((1 - t) * ang) / sa).addScaledVector(B, Math.sin(t * ang) / sa);
        }
        const ll = vec3ToLL(v);
        const c = this.cur;
        c.lat = ll.lat; c.lon = ll.lon;
        c.dist = Math.exp(ls + (le - ls) * t + bump * Math.sin(Math.PI * t));
        c.heading = s.heading + dh * t;
        c.tilt = Math.min(s.tilt + (e.tilt - s.tilt) * t, this.maxTilt(c.dist));
        Object.assign(this.goal, c);
      },
      onComplete: () => { this.flying = false; this.lastInput = performance.now(); onComplete?.(); },
    });
  }

  stopFlight() {
    if (this._tween) { this._tween.kill(); this._tween = null; }
    this.flying = false;
  }

  setFollow(fn) {
    this.followFn = fn || null;
    if (fn) { this.stopFlight(); this.autoRotate = false; }
  }

  setWalkMode(on) {
    this.walkMode = !!on;
    if (this.walkMode) {
      this.stopFlight();
      this.goal.dist = 0.015;
      this.goal.tilt = 84 * DEG;
    }
  }

  // ---- input ----------------------------------------------------------------

  _touch() { this.lastInput = performance.now(); this.autoRotate = false; }

  _bind() {
    const el = this.dom;
    el.addEventListener('contextmenu', (e) => e.preventDefault());

    el.addEventListener('pointerdown', (e) => {
      if (this.externalCamera) return;
      this._touch();
      el.setPointerCapture(e.pointerId);
      if (this.flying) this.stopFlight();
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.pointers.size === 2) {
        this.drag = null;
        this.pinch = this._pinchState();
        return;
      }
      let mode;
      if (this.intercept?.(e, 'down')) mode = 'tool';
      else if (this.orbitMode || this.walkMode || e.button === 2 || e.button === 1 || (e.button === 0 && (e.ctrlKey || e.shiftKey || e.altKey))) mode = 'rotate';
      else mode = 'pan';
      if (mode === 'pan') this.followFn = null;
      this.drag = { mode, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, moved: 0, t: performance.now(), button: e.button };
      this.vel.lat = this.vel.lon = 0;
    });

    el.addEventListener('pointermove', (e) => {
      if (this.externalCamera) return;
      if (this.pointers.has(e.pointerId)) {
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (this.pointers.size === 2 && this.pinch) {
        this._touch();
        const cur = this._pinchState();
        if (this.pinch.dist > 10 && cur.dist > 10) {
          this.zoomBy(this.pinch.dist / cur.dist, cur.mx, cur.my);
        }
        let dAng = cur.ang - this.pinch.ang;
        if (dAng > Math.PI) dAng -= Math.PI * 2;
        if (dAng < -Math.PI) dAng += Math.PI * 2;
        this.goal.heading -= dAng;
        this.goal.tilt = clamp(this.goal.tilt - (cur.my - this.pinch.my) * 0.004, 0, this.maxTilt(this.goal.dist));
        this.pinch = cur;
        return;
      }
      const d = this.drag;
      if (!d) { this.onHover?.(e); return; }
      this._touch();
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      d.x = e.clientX; d.y = e.clientY;
      d.moved += Math.abs(dx) + Math.abs(dy);
      if (d.mode === 'tool') { this.intercept?.(e, 'move'); return; }
      if (d.mode === 'rotate') {
        this.goal.heading -= dx * 0.0045;
        this.goal.tilt = clamp(this.goal.tilt - dy * 0.004, 0, this.maxTilt(this.goal.dist));
        return;
      }
      // pan: move the target so the ground follows the cursor
      const now = performance.now();
      const dt = Math.max(1, now - d.t) / 1000; d.t = now;
      const moved = this._panPixels(dx, dy);
      this.vel.lat = this.vel.lat * 0.6 + (moved.dLat / dt) * 0.4;
      this.vel.lon = this.vel.lon * 0.6 + (moved.dLon / dt) * 0.4;
    });

    const end = (e) => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinch = null;
      const d = this.drag;
      if (!d) return;
      this.drag = null;
      try { el.releasePointerCapture(e.pointerId); } catch { /* already released */ }
      if (d.mode === 'tool') { this.intercept?.(e, 'up'); return; }
      if (d.moved < 5 && d.button === 0) { this.vel.lat = this.vel.lon = 0; this.onClick?.(e); }
      if (performance.now() - d.t > 80) this.vel.lat = this.vel.lon = 0;
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);

    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (this.externalCamera) return;
      this._touch();
      if (this.flying) this.stopFlight();
      const delta = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY;
      const factor = Math.exp(clamp(delta, -400, 400) * 0.0016);
      this.zoomBy(factor, e.clientX, e.clientY);
    }, { passive: false });

    window.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      this.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());
  }

  _pinchState() {
    const [a, b] = [...this.pointers.values()];
    const dx = b.x - a.x, dy = b.y - a.y;
    return { mx: (a.x + b.x) * 0.5, my: (a.y + b.y) * 0.5, dist: Math.hypot(dx, dy), ang: Math.atan2(dy, dx) };
  }

  /** Hand camera and input to the street game (or take them back). */
  setExternal(on) {
    this.externalCamera = this.walkMode = !!on;
    this.drag = this.pinch = null;
    this.pointers.clear();
    this.vel.lat = this.vel.lon = 0;
    if (on) { this.stopFlight(); this.setFollow(null); this.spinMode = false; this.autoRotate = false; }
  }

  zoomBy(factor, clientX = null, clientY = null) {
    const g = this.goal;
    const old = g.dist;
    g.dist = clamp(old * factor, this.minDist, this.maxDist);
    g.tilt = Math.min(g.tilt, this.maxTilt(g.dist));
    if (clientX === null) return;
    const p = this.pickGround(clientX, clientY);
    if (!p) return;
    const f = clamp(1 - g.dist / old, -0.35, 0.6);
    const T = llToVec3(g.lat, g.lon, 1), P = llToVec3(p.lat, p.lon, 1);
    if (T.angleTo(P) > 1.2) return;
    T.lerp(P, f).normalize();
    const ll = vec3ToLL(T);
    g.lat = clamp(ll.lat, -89.5, 89.5); g.lon = ll.lon;
  }

  _panPixels(dx, dy) {
    const g = this.goal;
    const h = this.dom.clientHeight;
    const kmPerPx = (2 * this.cur.dist * Math.tan((this.camera.fov * DEG) / 2)) / h;
    const ch = Math.cos(g.heading), sh = Math.sin(g.heading);
    const right = -dx * kmPerPx;
    const fwd = (dy * kmPerPx) / Math.max(0.3, Math.cos(this.cur.tilt));
    return this._moveKm(right * ch + fwd * sh, -right * sh + fwd * ch);
  }

  _moveKm(east, north) {
    const g = this.goal;
    const r = R + this.cur.dist * 0.0;   // ground distance on the sphere
    const dLat = (north / r) / DEG;
    const dLon = (east / (r * Math.max(0.08, Math.cos(g.lat * DEG)))) / DEG;
    g.lat = clamp(g.lat + dLat, -89.5, 89.5);
    g.lon = wrapLon(g.lon + dLon);
    return { dLat, dLon };
  }

  // ---- per frame --------------------------------------------------------------

  update(dt) {
    const g = this.goal, c = this.cur;

    if (!this.flying) {
      // follow-cam
      if (this.followFn) {
        const f = this.followFn();
        if (f) {
          g.lat = clamp(f.lat, -89.5, 89.5);
          g.lon = wrapLon(f.lon);
          if (f.dist != null) g.dist = clamp(f.dist, this.minDist, this.maxDist);
        } else {
          this.followFn = null;
        }
      }
      // keyboard (W A S D, F and the rest belong to the player while the street game runs)
      if (this.keys.size && !this.externalCamera) {
        const k = this.keys;
        const sp = this.walkMode ? 0.012 * dt : c.dist * 0.9 * dt;
        let r = 0, f = 0;
        if (k.has('KeyW') || k.has('ArrowUp')) f += 1;
        if (k.has('KeyS') || k.has('ArrowDown')) f -= 1;
        if (k.has('KeyD') || k.has('ArrowRight')) r += 1;
        if (k.has('KeyA') || k.has('ArrowLeft')) r -= 1;
        if (r || f) {
          this._touch();
          this.followFn = null;
          const ch = Math.cos(g.heading), sh = Math.sin(g.heading);
          this._moveKm((r * ch + f * sh) * sp, (-r * sh + f * ch) * sp);
        }
        if (k.has('KeyQ')) { g.heading += dt * 1.2; this._touch(); }
        if (k.has('KeyE')) { g.heading -= dt * 1.2; this._touch(); }
        if (k.has('KeyR')) { g.tilt = clamp(g.tilt + dt, 0, this.maxTilt(g.dist)); this._touch(); }
        if (k.has('KeyF')) { g.tilt = clamp(g.tilt - dt, 0, this.maxTilt(g.dist)); this._touch(); }
        if (k.has('Equal') || k.has('NumpadAdd')) { this.zoomBy(Math.exp(-dt * 1.6)); this._touch(); }
        if (k.has('Minus') || k.has('NumpadSubtract')) { this.zoomBy(Math.exp(dt * 1.6)); this._touch(); }
      }
      // fling
      if (!this.drag && (Math.abs(this.vel.lat) > 1e-6 || Math.abs(this.vel.lon) > 1e-6)) {
        g.lat = clamp(g.lat + this.vel.lat * dt, -89.5, 89.5);
        g.lon = wrapLon(g.lon + this.vel.lon * dt);
        const decay = Math.exp(-dt * 4.5);
        this.vel.lat *= decay; this.vel.lon *= decay;
      }
      // idle spin while looking at the whole planet, or turntable spin mode
      if (this.spinMode) g.heading += dt * 0.28;
      else if (this.autoRotate && c.dist > 6000) g.lon = wrapLon(g.lon + dt * 1.6);

      const a = 1 - Math.exp(-dt * 11);
      c.lat += (g.lat - c.lat) * a;
      c.lon = wrapLon(c.lon + wrapLon(g.lon - c.lon) * a);
      c.dist = Math.exp(Math.log(c.dist) + (Math.log(g.dist) - Math.log(c.dist)) * a);
      c.heading += (g.heading - c.heading) * a;
      g.tilt = Math.min(g.tilt, this.maxTilt(g.dist));
      c.tilt += (Math.min(g.tilt, this.maxTilt(c.dist)) - c.tilt) * a;
    }

    if (!this.externalCamera) this._apply();
  }

  _apply() {
    const c = this.cur, cam = this.camera;
    const elev = this.groundElev(c.lat, c.lon);
    const { east, north, up } = enu(c.lat, c.lon);
    this.target.copy(up).multiplyScalar(R + elev);
    const ch = Math.cos(c.heading), sh = Math.sin(c.heading);
    const fwd = _v.copy(north).multiplyScalar(ch).addScaledVector(east, sh);
    const ct = Math.cos(c.tilt), st = Math.sin(c.tilt);
    cam.position.copy(this.target).addScaledVector(up, c.dist * ct).addScaledVector(fwd, -c.dist * st);
    cam.up.copy(fwd).multiplyScalar(ct).addScaledVector(up, st);

    // keep the camera above the terrain underneath it
    const cl = vec3ToLL(cam.position);
    const floor = R + this.groundElev(cl.lat, cl.lon) + 0.005;
    if (cl.r < floor) cam.position.multiplyScalar(floor / cl.r);

    cam.lookAt(this.target);
    this.altKm = Math.max(0.005, cam.position.length() - R - elev);
    cam.near = clamp(this.altKm * 0.02, 0.0005, 500);
    cam.far = 4e5;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
  }
}
