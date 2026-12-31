// A car the player can drive: arcade bicycle model with tyre grip, handbrake slides, a sprung body and
// separate spinning, steering wheels. It outlives the city patch it was taken in (see gtaWalk.js).
//
// Heading h points along (sin h, cos h); steering, yaw rate and lateral speed are positive to the left.
import * as THREE from 'three/webgpu';
import { attribute, dot, float, mix, normalView, positionViewDirection, pow, abs, uniform, uv, vec3, vec4, smoothstep } from 'three/tsl';
import { VEHICLES, vehicleGeometry, lightGeometry } from '../city/vehicles.js';
import { groundAt, wallAt, outline, toBox } from './world.js';

const H = 1 / 120;                     // physics step (s)
const GRIP = 11;                       // sideways acceleration the tyres hold (m/s²)
const TWO_WHEELS = new Set(['moto']);
const OPEN = { moto: { z: -0.18, y: 0.8 }, rickshaw: { z: 0.2, y: 0.95 } };    // the rider is in full view: seat position
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const ease = (dt, k) => 1 - Math.exp(-dt * k);

// ---- shared look -----------------------------------------------------------------------------

const uSky = uniform(new THREE.Color(0.6, 0.72, 0.9)), uNight = uniform(0);

function glossy(props, spec = 0.35, shine = 96) {
  const m = new THREE.MeshPhongNodeMaterial(props);
  const fres = pow(abs(dot(normalView, positionViewDirection)).oneMinus().clamp(0, 1), float(2.8));
  m.specularNode = mix(vec3(spec), uSky.mul(0.95).add(0.25), fres);
  m.shininessNode = float(shine);
  return m;
}

/** Soft dark patch that grounds a body on the street. */
export function contactShadow(w, l, strength = 0.55) {
  const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  const d = uv().sub(0.5).mul(2).length();
  m.colorNode = vec4(0, 0, 0, smoothstep(0.35, 1.0, d).oneMinus().mul(strength));
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, l).rotateX(-Math.PI / 2), m);
  mesh.renderOrder = 2;
  return mesh;
}

/** One wheel, axis along x: bevelled tyre, dished rim and five spokes on the outer face (+x). */
function wheelGeometry(r, w) {
  const pos = [], col = [], idx = [];
  const N = 28, hw = w / 2, rim = r * 0.66;
  const TYRE = [0.03, 0.03, 0.033], RIM = [0.66, 0.68, 0.72], WELL = [0.09, 0.09, 0.1];
  const lathe = (prof, c) => {
    const base = pos.length / 3;
    for (let i = 0; i <= N; i++) { const a = (i / N) * Math.PI * 2; for (const [x, q] of prof) { pos.push(x, Math.sin(a) * q, Math.cos(a) * q); col.push(...c); } }
    const m = prof.length;
    for (let i = 0; i < N; i++) for (let k = 0; k + 1 < m; k++) { const a = base + i * m + k, b = a + m; idx.push(a, a + 1, b, b, a + 1, b + 1); }
  };
  lathe([[-hw, rim], [-hw, r * 0.93], [-hw * 0.78, r]], TYRE);
  lathe([[-hw * 0.78, r], [hw * 0.78, r]], TYRE);
  lathe([[hw * 0.78, r], [hw, r * 0.93], [hw, rim]], TYRE);
  lathe([[hw, rim], [hw * 0.9, rim * 0.9]], RIM);
  lathe([[hw * 0.9, rim * 0.9], [hw * 0.25, rim * 0.86], [hw * 0.25, 0]], WELL);
  lathe([[-hw * 0.6, 0], [-hw, rim]], WELL);
  lathe([[hw * 0.7, r * 0.15], [hw * 0.92, r * 0.13], [hw * 0.95, 0]], RIM);
  for (let s = 0; s < 5; s++) {
    const a = (s / 5) * Math.PI * 2, c = Math.cos(a), n = Math.sin(a), t0 = r * 0.075, t1 = r * 0.05, base = pos.length / 3;
    for (const x of [hw * 0.86, hw * 0.4]) for (const [q, t] of [[r * 0.1, t0], [r * 0.1, -t0], [rim * 0.94, -t1], [rim * 0.94, t1]]) { pos.push(x, n * q + c * t, c * q - n * t); col.push(...RIM); }
    for (const f of [[0, 1, 2, 3], [7, 6, 5, 4], [0, 3, 7, 4], [2, 1, 5, 6]]) idx.push(base + f[0], base + f[1], base + f[2], base + f[0], base + f[2], base + f[3]);
  }
  let g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g = g.toNonIndexed();                // flat facets keep the bevel and the spokes crisp
  g.computeVertexNormals();
  return g;
}

let nextId = 1;

export class PlayerCar {
  /** @param from { kind, color, x, z, head, v } as handed over by Traffic.take() */
  constructor(from) {
    const t = VEHICLES[from.kind];
    this.id = nextId++;
    this.kind = from.kind; this.name = t.name;
    this.len = t.len; this.w = t.w; this.h = t.h;
    this.top = t.vmax * (t.vmax > 25 ? 1.25 : 1.5);               // a player pushes harder than the traffic
    this.power = 2 + t.a * 3;                                      // m/s² from standstill
    this.x = from.x; this.z = from.z; this.y = from.y ?? 0;
    this.head = from.head;
    this.vx = Math.sin(this.head) * (from.v || 0); this.vz = Math.cos(this.head) * (from.v || 0);
    this.vf = from.v || 0; this.vl = 0; this.yawRate = 0; this.steer = 0; this.accel = 0;
    this.pitch = 0; this.roll = 0; this.bodyPitch = 0; this.bodyRoll = 0; this.spin = 0;
    this.impact = 0;                                               // strength of a crash this frame (m/s)
    this.sliding = false; this.settled = false;
    this.acc = 0;
    this.seat = OPEN[this.kind] || null;
    this._build(from.color);
  }

  _build(color) {
    const geo = vehicleGeometry(this.kind, { wheels: false, driver: false });
    // white panels take the paint; glass, lamps and trim keep their own colour
    const c = geo.attributes.color;
    for (let i = 0; i < c.count; i++) if (c.getX(i) > 0.995 && c.getZ(i) > 0.995) c.setXYZ(i, color.r, color.g, color.b);

    this.object = new THREE.Group();
    this.object.rotation.order = 'YXZ';
    this.body = new THREE.Group();                                 // sways on its springs, the wheels do not
    this.body.rotation.order = 'YXZ';
    const mesh = new THREE.Mesh(geo, glossy({ vertexColors: true }));
    this.body.add(mesh);
    this.object.add(this.body);

    const tyre = glossy({ vertexColors: true }, 0.2, 40);
    this.wheels = [];
    const axles = geo.userData.axles, front = axles.reduce((a, b) => (b.z > a.z ? b : a));
    const rear = axles.reduce((a, b) => (b.z < a.z ? b : a));
    this.base = front.z - rear.z;
    this.axleMid = (front.z + rear.z) / 2;
    for (const a of axles) {
      const single = a.w < 0.3, tw = single ? Math.max(0.07, a.w) : Math.min(0.26, a.r * 0.6);
      for (const side of single ? [1] : [1, -1]) {
        const steer = new THREE.Group(), wheel = new THREE.Mesh(wheelGeometry(a.r, tw), tyre);
        steer.position.set(single ? 0 : side * (a.w / 2 - tw / 2), a.r, a.z);
        const flip = new THREE.Group();
        flip.rotation.y = side < 0 ? Math.PI : 0;                  // spokes face outwards on both sides
        flip.add(wheel); steer.add(flip);
        this.object.add(steer);
        this.wheels.push({ steer, wheel, r: a.r, side, front: a === front });
      }
    }
    const lm = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
    lm.colorNode = vec4(attribute('color', 'vec3').mul(uNight).mul(0.75), 1.0);
    this.lights = new THREE.Mesh(lightGeometry(this.len, this.w), lm);
    this.lights.renderOrder = 5;
    this.blob = contactShadow(this.w * 1.35, this.len * 1.15, 0.6);
    this.blob.position.y = 0.02;
    this.object.add(this.lights, this.blob);
    this.object.traverse((o) => { if (o.isMesh) o.frustumCulled = false; });
    mesh.castShadow = mesh.receiveShadow = true;
    for (const w of this.wheels) w.wheel.castShadow = true;

    // points along the bodywork that are tested against walls
    this.hull = [];
    const hl = this.len / 2, hw = this.w / 2, nl = Math.ceil(this.len / 0.9), nw = Math.max(2, Math.ceil(this.w / 0.9));
    for (let i = 0; i <= nl; i++) for (const l of [-hw, hw]) this.hull.push([-hl + (i / nl) * this.len, l]);
    for (let i = 1; i < nw; i++) for (const f of [-hl, hl]) this.hull.push([f, -hw + (i / nw) * this.w]);
  }

  get speed() { return Math.hypot(this.vx, this.vz); }

  /**
   * @param input { throttle -1..1, steer -1..1 (left +), handbrake } or null when nobody is at the wheel
   * @param others vehicles to collide with: { x, z, head, len, w, v }
   */
  update(dt, city, input, others = []) {
    this.impact = 0;
    if (!input && this.settled) { this._look(city, input, dt); return; }
    this.settled = false;
    this.acc = Math.min(0.1, this.acc + dt);
    while (this.acc >= H) { this.acc -= H; this._step(H, city, input, others); }
    if (!input && this.speed < 0.05 && Math.abs(this.yawRate) < 0.02) { this.vx = this.vz = this.vf = this.vl = this.yawRate = this.accel = 0; }
    this._settle(dt, city);
    this._look(city, input, dt);
    if (!input && !this.speed && Math.abs(this.bodyPitch) + Math.abs(this.bodyRoll) < 0.002) this.settled = true;
  }

  _step(dt, city, input, others) {
    const thr = input ? input.throttle : 0, hand = input ? input.handbrake : true;
    const s0 = Math.sin(this.head), c0 = Math.cos(this.head);
    let vf = this.vx * s0 + this.vz * c0;
    const before = vf, speed = Math.abs(vf);

    // deep water drags and drowns the engine
    const depth = city.water?.depthAt?.(this.x, this.z) || 0, wet = clamp(depth / 0.7, 0, 1);
    const stop = (a) => { vf -= Math.sign(vf) * Math.min(Math.abs(vf), a * dt); };
    if (thr > 0) { if (vf < -0.4) stop(11); else vf += this.power * thr * (1 - wet) * Math.max(0, 1 - (vf / this.top) ** 2) * dt; }
    else if (thr < 0) { if (vf > 0.4) stop(11 * -thr); else vf += Math.max(-3.5 * (1 - wet) * dt, Math.min(0, -7 - vf)) * -thr; }
    else stop(0.9 + speed * 0.05);
    if (hand) stop(7);
    if (wet > 0) vf *= Math.exp(-dt * wet * 1.6);
    this.accel += ((vf - before) / dt - this.accel) * ease(dt, 10);

    // steering: less lock at speed, then limited by what the tyres can hold
    const lock = 0.62 / (1 + speed * 0.07);
    this.steer += ((input ? input.steer : 0) * lock - this.steer) * ease(dt, 7);
    const hold = (GRIP * (hand && input ? 1.75 : 1)) / Math.max(speed, 1);
    const yaw = clamp((vf * Math.tan(this.steer)) / this.base, -hold, hold);
    this.yawRate += (yaw - this.yawRate) * ease(dt, hand && input ? 5 : 11);

    // turning the nose leaves the momentum behind; grip pulls it back in line, the handbrake lets it slide
    let vl = this.vx * c0 - this.vz * s0;
    this.head += this.yawRate * dt;
    const s = Math.sin(this.head), c = Math.cos(this.head);
    const wx = s0 * vf + c0 * vl, wz = c0 * vf - s0 * vl;
    vf = wx * s + wz * c; vl = wx * c - wz * s;
    const slide = hand && input && speed > 4;
    this.grip = (this.grip ?? 9) + ((slide ? 1.1 : 9) - (this.grip ?? 9)) * ease(dt, slide ? 20 : 2.2);
    vl *= Math.exp(-dt * this.grip);
    this.vf = vf; this.vl = vl; this.sliding = Math.abs(vl) > 2.2;
    this.vx = s * vf + c * vl; this.vz = c * vf - s * vl;
    this.x += this.vx * dt; this.z += this.vz * dt;

    this._walls(city);
    this._cars(others);
    const lim = city.half - 4;
    if (Math.abs(this.x) > lim) { this.x = Math.sign(this.x) * lim; this.vx = 0; }
    if (Math.abs(this.z) > lim) { this.z = Math.sign(this.z) * lim; this.vz = 0; }
    this.vf = this.vx * s + this.vz * c;
  }

  _walls(city) {
    for (let pass = 0; pass < 2; pass++) {
      const s = Math.sin(this.head), c = Math.cos(this.head);
      let deep = 0, nx = 0, nz = 0, ax = 0, az = 0;
      for (const [f, l] of this.hull) {
        const px = this.x + s * f + c * l, pz = this.z + c * f - s * l, b = wallAt(city, px, pz, this.y);
        if (!b) continue;
        const o = outline(b, px, pz, _o);
        if (o.d > deep) { deep = o.d; nx = o.nx; nz = o.nz; ax = px - this.x; az = pz - this.z; }
      }
      if (!deep) return;
      this._bounce(nx, nz, Math.min(deep, 1.5) + 0.01, ax, az, 0.25);
    }
  }

  _cars(others) {
    const r = this.w / 2, n = Math.max(2, Math.round(this.len / this.w)), s = Math.sin(this.head), c = Math.cos(this.head);
    for (const o of others) {
      const R = (this.len + o.len) / 2 + 1;
      if (Math.abs(o.x - this.x) > R || Math.abs(o.z - this.z) > R) continue;
      // this car as a row of discs against the other one's box
      let deep = 0, nx = 0, nz = 0, ax = 0, az = 0;
      const os = Math.sin(o.head), oc = Math.cos(o.head);
      for (let i = 0; i < n; i++) {
        const f = -this.len / 2 + r + (i / (n - 1)) * (this.len - 2 * r), px = this.x + s * f, pz = this.z + c * f;
        const p = toBox(o, px, pz, _p);
        const qf = clamp(p.f, -o.len / 2, o.len / 2), ql = clamp(p.l, -o.w / 2, o.w / 2);
        let df = p.f - qf, dl = p.l - ql, d = Math.hypot(df, dl), pen = r - d;
        if (d < 1e-4) { dl = Math.sign(p.l) || 1; df = 0; d = 1; pen = r + o.w / 2 - Math.abs(p.l); }
        if (pen > deep) { deep = pen; const a = df / d, b = dl / d; nx = os * a + oc * b; nz = oc * a - os * b; ax = px - this.x; az = pz - this.z; }
      }
      if (!deep) continue;
      this._bounce(nx, nz, deep, ax, az, 0.2);
      if (o.v) o.v = 0;
    }
  }

  /** Separate along the contact normal, lose the speed going in, scrape along the rest and spin a little. */
  _bounce(nx, nz, depth, ax, az, bounce) {
    this.x += nx * depth; this.z += nz * depth;
    const vn = this.vx * nx + this.vz * nz;
    if (vn >= 0) return;
    this.vx -= (1 + bounce) * vn * nx; this.vz -= (1 + bounce) * vn * nz;
    const rub = 1 - Math.min(0.25, -vn * 0.02);
    this.vx *= rub; this.vz *= rub;
    // yaw is counter-clockwise seen from above with x east and z south: torque = az * nx - ax * nz
    this.yawRate = clamp(this.yawRate + (az * nx - ax * nz) * -vn * 0.09, -2.5, 2.5);
    this.impact = Math.max(this.impact, -vn);
  }

  /** Rest the wheels on the street and let the body move on its springs. */
  _settle(dt, city) {
    const s = Math.sin(this.head), c = Math.cos(this.head), hb = this.base / 2, hw = this.w / 2, m = this.axleMid;
    const at = (f, l) => groundAt(city, this.x + s * f + c * l, this.z + c * f - s * l);
    const fl = at(m + hb, hw), fr = at(m + hb, -hw), rl = at(m - hb, hw), rr = at(m - hb, -hw);
    const y = (fl + fr + rl + rr) / 4 + 0.01, k = this._placed ? ease(dt, 16) : 1;
    this._placed = true;
    this.y += (y - this.y) * k;
    this.pitch += (-Math.atan2((fl + fr - rl - rr) / 2, this.base) - this.pitch) * k;
    this.roll += (Math.atan2((fl + rl - fr - rr) / 2, this.w) - this.roll) * k;
    const lat = this.yawRate * this.vf, sp = ease(dt, 7);
    const lean = TWO_WHEELS.has(this.kind) ? -Math.atan(lat / 9.8) * 0.85 : clamp(lat * 0.0075, -0.09, 0.09) * Math.min(1.5, this.h / 1.45);
    this.bodyRoll += (lean - this.bodyRoll) * sp;
    this.bodyPitch += (clamp(-this.accel * 0.0055, -0.05, 0.065) - this.bodyPitch) * sp;
  }

  _look(city, input, dt) {
    const o = this.object;
    o.position.set(this.x, this.y, this.z);
    const lean = TWO_WHEELS.has(this.kind);
    o.rotation.set(this.pitch, this.head, this.roll + (lean ? this.bodyRoll : 0));
    this.body.rotation.set(this.bodyPitch, 0, lean ? 0 : this.bodyRoll);
    this.spin = (this.spin + (this.vf * dt)) % 1e4;
    for (const w of this.wheels) {
      w.steer.rotation.y = w.front ? this.steer : 0;
      w.wheel.rotation.x = (this.spin / w.r) * w.side;
    }
    uSky.value.copy(city.uSky.value); uNight.value = city.uNight.value;
    this.lights.visible = !!input && city.uNight.value > 0.06;
  }

  dispose() {
    this.object.removeFromParent();
    this.object.traverse((o) => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); } });
  }
}
const _o = {}, _p = {};
