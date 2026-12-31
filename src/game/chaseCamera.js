// Third-person camera on a boom: over the right shoulder on foot, behind the car when driving.
// The boom is swept through buildings and the ground every frame, pulls in at once when something is
// in the way and eases out again when it is clear.
import * as THREE from 'three/webgpu';
import { groundAt, wallAt } from './world.js';

const SKIN = 0.28;                       // kept between lens and walls (near plane is 0.2 m)
const STEP = 0.3;
const BASE_FOV = 42;                     // the map camera's field of view (main.js)
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const ease = (dt, k) => 1 - Math.exp(-dt * k);

export class ChaseCamera {
  constructor(camera) {
    this.camera = camera;
    this.yaw = 0; this.pitch = -0.12;    // look direction: (-sin yaw, -cos yaw), pitch up is positive
    this.zoom = 1;
    this.boom = 3; this.side = 0; this.fov = BASE_FOV;
    this.pivot = new THREE.Vector3(); this.pos = new THREE.Vector3(); this.look = new THREE.Vector3();
    this.idle = 9;                       // seconds since the mouse last moved
    this.snap = true;
  }

  reset(yaw) { this.yaw = yaw; this.pitch = -0.12; this.snap = true; this.idle = 9; }
  turn(dx, dy) {
    this.yaw -= dx * 0.0026;
    this.pitch = clamp(this.pitch - dy * 0.0022, -1.2, 1.1);
    this.idle = 0;
  }
  zoomBy(delta) { this.zoom = clamp(this.zoom * Math.exp(clamp(delta, -300, 300) * 0.0012), 0.6, 2.4); }

  /** Free distance along a unit direction from a point, up to max. */
  _sweep(city, o, dx, dy, dz, max) {
    // two feelers either side of the ray stand in for the width of the lens
    const h = Math.hypot(dx, dz) || 1, sx = (-dz / h) * SKIN * 0.8, sz = (dx / h) * SKIN * 0.8;
    const n = Math.ceil((max + SKIN) / STEP);
    for (let i = 1; i <= n; i++) {
      const t = Math.min(max + SKIN, i * STEP), x = o.x + dx * t, y = o.y + dy * t, z = o.z + dz * t;
      if (wallAt(city, x, z, y - 0.3) || wallAt(city, x + sx, z + sz, y - 0.3) || wallAt(city, x - sx, z - sz, y - 0.3) || y < groundAt(city, x, z) + 0.12) {
        // refine inside the last step
        let a = t - STEP, b = t;
        for (let k = 0; k < 5; k++) {
          const m = (a + b) / 2, mx = o.x + dx * m, my = o.y + dy * m, mz = o.z + dz * m;
          if (wallAt(city, mx, mz, my - 0.3) || wallAt(city, mx + sx, mz + sz, my - 0.3) || wallAt(city, mx - sx, mz - sz, my - 0.3) || my < groundAt(city, mx, mz) + 0.12) b = m; else a = m;
        }
        return Math.max(0, a - SKIN);
      }
    }
    return max;
  }

  /**
   * @param t.x t.y t.z  feet of the player or wheels of the car (city metres)
   * @param t.speed m/s · t.car the driven car or null · t.firstPerson · t.bob · t.shake 0..1
   */
  update(dt, city, t) {
    const car = t.car, snap = this.snap;
    this.idle += dt;
    this.snap = false;

    // swing back behind the car once the mouse has been left alone; follow the slide in a drift
    if (car && this.idle > 1.1 && Math.abs(car.vf) > 1.5) {
      const dir = car.vf < -1.5 ? car.head : Math.hypot(car.vx, car.vz) > 6 ? Math.atan2(car.vx, car.vz) : car.head;
      const d = Math.atan2(Math.sin(dir + Math.PI - this.yaw), Math.cos(dir + Math.PI - this.yaw));
      this.yaw += d * ease(dt, 3.2);
      this.pitch += (-0.16 - this.pitch) * ease(dt, 1.6);
    }

    const eye = t.firstPerson ? (car ? Math.min(car.h * 0.82, 2.2) : 1.68) : car ? car.h * 0.72 + 0.55 : 1.56;
    // the pivot trails a little, which hides kerb steps and gives the car weight
    const px = t.x, py = t.y + eye + (t.bob || 0), pz = t.z;
    if (snap || t.firstPerson) this.pivot.set(px, py, pz);
    else {
      const k = ease(dt, car ? 22 : 18);
      this.pivot.x += (px - this.pivot.x) * k; this.pivot.z += (pz - this.pivot.z) * k;
      this.pivot.y += (py - this.pivot.y) * ease(dt, 10);
    }
    const cp = Math.cos(this.pitch), fx = -Math.sin(this.yaw) * cp, fy = Math.sin(this.pitch), fz = -Math.cos(this.yaw) * cp;
    const rx = Math.cos(this.yaw), rz = -Math.sin(this.yaw);

    if (t.firstPerson) {
      this.boom = 0;
      this.pos.copy(this.pivot);
      if (car) { this.pos.x += Math.sin(car.head) * car.len * 0.08; this.pos.z += Math.cos(car.head) * car.len * 0.08; }
    } else {
      const wantSide = car ? 0 : 0.46;
      this.side += (this._sweep(city, this.pivot, rx, 0, rz, wantSide) - this.side) * (snap ? 1 : ease(dt, 14));
      const o = this.pos.copy(this.pivot);
      o.x += rx * this.side; o.z += rz * this.side;
      const want = (car ? car.len * 1.05 + 2.4 + t.speed * 0.035 : 2.7 + clamp(t.speed - 3, 0, 4) * 0.12) * this.zoom;
      const free = this._sweep(city, o, -fx, -fy, -fz, want);
      this.boom = snap || free < this.boom ? free : this.boom + (free - this.boom) * ease(dt, 4);
      o.x -= fx * this.boom; o.y -= fy * this.boom; o.z -= fz * this.boom;
      o.y = Math.max(o.y, groundAt(city, o.x, o.z) + 0.22);
    }
    if (t.shake > 0.01) { this.pos.x += (Math.random() - 0.5) * t.shake * 0.35; this.pos.y += (Math.random() - 0.5) * t.shake * 0.35; }

    const fov = car ? 52 + clamp(t.speed / 40, 0, 1) * 18 : t.firstPerson ? 60 : 50 + clamp((t.speed - 3.5) / 3.5, 0, 1) * 6;
    this.fov += (fov - this.fov) * (snap ? 1 : ease(dt, 4));

    const cam = this.camera;
    this.look.set(this.pos.x + fx * 10, this.pos.y + fy * 10, this.pos.z + fz * 10);
    city.toWorld(this.look, this.look);
    city.toWorld(this.pos, cam.position);
    cam.up.copy(city.up);
    cam.lookAt(this.look);
    cam.fov = this.fov;
    cam.near = 0.0002; cam.far = 4e5;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
  }

  /** Hand the camera back to the map. */
  release() { this.fov = this.camera.fov = BASE_FOV; this.camera.updateProjectionMatrix(); }
}
