// Microscopic traffic simulation. Every vehicle is an agent with a route; speed follows the
// Intelligent Driver Model, so queues, shockwaves and spill-back jams emerge on their own.
// Routes use live travel times, so a jam or a closed road pushes traffic onto other streets.
import * as THREE from 'three/webgpu';
import { attribute, vec4, uv, smoothstep } from 'three/tsl';
import { Roads } from './roads.js';
import { VEHICLES, vehicleGeometry, lightGeometry, fleetMix } from './vehicles.js';
import { clearcoat } from './lib/clearcoat.js';
import { boxDistance, toBox } from '../game/world.js';

const TYPES = VEHICLES;
/** kind -> display name (used by the inspector). */
export const VEHICLE_NAMES = Object.fromEntries(Object.entries(VEHICLES).map(([k, v]) => [k, v.name]));

const B = 2.6, T_HEAD = 1.15, S0 = 2.0;        // IDM: comfortable braking, time headway, standstill gap

export class Traffic {
  constructor(city) {
    this.city = city;
    this.roads = city.roads;
    const q = city.app.quality.tier;
    this.capacity = q === 'low' ? 900 : q === 'medium' ? 1500 : q === 'high' ? 2400 : 3600;
    this.density = 1;                 // user multiplier on demand
    this.cars = [];
    this.pending = 0;                 // vehicles waiting outside the map to enter
    this.stepId = 0;
    this.t = 0;
    this.stepEvery = q === 'low' || q === 'medium' ? 0.06 : 0.03;
    this._eye = new THREE.Vector3(); this._eyeDir = new THREE.Vector3(); this._dir = new THREE.Vector3();
    this.overlay = false;             // congestion colours on the road surface (a map-style overlay; off for realism)
    this.stats = { count: 0, avgKmh: 0, stopped: 0, entering: 0, arrived: 0, freeKmh: 0 };
    /** Things on the street that are not traffic (the player, their cars): { x, z, head, len, w, vx, vz }. */
    this.obstacles = [];
    this._stagger = 0;
    this._acc = 0; this._statT = 0; this._tintT = 0; this._reroutes = 0;

    const country = city.app.borders.countryAt(city.lat, city.lon);
    const mix = fleetMix(country);
    this.kinds = Object.entries(mix).map(([kind, p]) => ({ kind, p }));

    // ---- GPU: per vehicle type one instanced mesh for each level of detail ---------------------
    // [metres, vehicles] of the close-up models and of the mid-distance ones; the rest is drawn simplified
    this.lod = { low: [[20, 4], [120, 24]], medium: [[26, 6], [180, 40]], high: [[42, 14], [200, 70]], ultra: [[60, 24], [240, 110]] }[q];
    this.meshes = {};
    this._close = [];
    this._frustum = new THREE.Frustum(); this._proj = new THREE.Matrix4(); this._ball = new THREE.Sphere();
    const mat = clearcoat({ sky: city.uSky, night: city.uNight, paint: attribute('paint', 'vec3'), motion: attribute('motion', 'vec3') });
    const lmat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
    lmat.colorNode = vec4(attribute('color', 'vec3').mul(city.uNight).mul(0.55), 1.0);
    const instanced = (geo, material, n) => {
      const mesh = new THREE.InstancedMesh(geo, material, n);
      mesh.frustumCulled = false; mesh.visible = false; mesh.count = 0;
      city.group.add(mesh);
      return mesh;
    };
    for (const { kind, p } of this.kinds) {
      const cap = Math.ceil(this.capacity * p * 1.35) + 8;
      const levels = [this.lod[0][1], this.lod[1][1], cap].map((n, lod) => {
        n = Math.min(n, cap);
        const geo = vehicleGeometry(kind, { lod });
        for (const name of ['paint', 'motion']) geo.setAttribute(name, new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3));
        const mesh = instanced(geo, mat, n);
        mesh.receiveShadow = true;
        return mesh;
      });
      const lights = instanced(lightGeometry(TYPES[kind].len, TYPES[kind].w), lmat, cap);
      lights.renderOrder = 5;
      this.meshes[kind] = { levels, lights, cap, used: 0 };
    }
    // a soft dark patch under each car nearby: moving things cast no real shadow
    const smat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    smat.colorNode = vec4(0, 0, 0, smoothstep(0.0, 1.0, uv().sub(0.5).abs().mul(2).sub(0.5).max(0).mul(2).length()).oneMinus().mul(0.62));
    this.blobs = instanced(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), smat, this.lod[0][1] + this.lod[1][1]);
    this.blobs.renderOrder = 2;

    this.setDemand();
    this._seed();
  }

  // ---- population ----------------------------------------------------------------------

  /** Vehicles the network should hold right now (time of day × user density). */
  setDemand() {
    const h = this.city.hour ?? 12;
    const bump = (c, w) => Math.exp(-((h - c) ** 2) / (2 * w * w));
    const daily = 0.18 + 0.82 * Math.min(1, 0.55 * bump(8.5, 1.6) + 0.5 * bump(13, 3) + 0.6 * bump(18, 2));
    this.hourFactor = daily;
    this.target = Math.min(this.capacity, Math.round(this.roads.totalLaneKm * 26 * daily * this.density));
    return this.target;
  }

  _pickKind() {
    let r = Math.random();
    for (const k of this.kinds) { if ((r -= k.p) <= 0) return k.kind; }
    return this.kinds[0].kind;
  }

  _newCar() {
    const kind = this._pickKind();
    const m = this.meshes[kind];
    if (m.used >= m.cap) return null;
    const t = TYPES[kind];
    const car = {
      kind, len: t.len, w: t.w, vmax: t.vmax, accel: t.a * (0.85 + Math.random() * 0.3),
      v0f: 0.82 + Math.random() * 0.36, edge: null, lane: 0, s: 0, v: 0, route: [], ri: -1, dest: null,
      state: 'drive', waited: 0, reroute: 10 + Math.random() * 35, stamp: 0, hint: 0, x: 0, y: 0, z: 0, head: 0, odo: 0, dist: 0,
      color: new THREE.Color(t.palette[(Math.random() * t.palette.length) | 0]), custom: false, trips: 0, born: this.t,
    };
    m.used++;
    this.cars.push(car);
    return car;
  }

  remove(car) {
    if (car.state === 'gone') return;
    this._unlink(car);
    this.meshes[car.kind].used--;
    const i = this.cars.indexOf(car);
    if (i >= 0) { this.cars[i] = this.cars[this.cars.length - 1]; this.cars.pop(); }
    car.state = 'gone';
  }

  _unlink(car) {
    if (!car.edge) return;
    const arr = car.edge.cars[car.lane], i = arr.indexOf(car);
    if (i >= 0) arr.splice(i, 1);
    car.edge = null;
  }

  /** Put a car on an edge at arc position s, keeping the lane queue ordered front-first. */
  _place(car, edge, lane, s) {
    const arr = edge.cars[lane];
    let i = 0;
    while (i < arr.length && arr[i].s > s) i++;
    // refuse if it would overlap a neighbour
    const ahead = arr[i - 1], behind = arr[i];
    if (ahead && ahead.s - ahead.len < s + 0.6) return false;
    if (behind && s - car.len < behind.s + 0.6) return false;
    arr.splice(i, 0, car);
    car.edge = edge; car.lane = lane; car.s = s; car.hint = 0;
    return true;
  }

  _destination(from) {
    const r = this.roads;
    for (let k = 0; k < 6; k++) {
      const pool = Math.random() < 0.55 && r.sinks.length ? r.sinks : r.interior;
      const d = pool[(Math.random() * pool.length) | 0];
      if (!d || d === from) continue;
      const route = r.route(from, d);
      if (route && route.length) return { dest: d, route };
    }
    return null;
  }

  _seed() {
    const edges = this.roads.edges;
    if (!edges.length) return;
    const total = edges.reduce((s, e) => s + e.len * e.lanes, 0);
    let tries = 0;
    const want = Math.round(this.target * 0.9);
    while (this.cars.length < want && tries++ < want * 6) {
      let r = Math.random() * total, e = edges[0];
      for (const x of edges) { if ((r -= x.len * x.lanes) <= 0) { e = x; break; } }
      const car = this._newCar();
      if (!car) break;
      const d = this._destination(e.to);
      if (!d || !this._place(car, e, (Math.random() * e.lanes) | 0, car.len + Math.random() * Math.max(0, e.len - car.len - 1))) { this.remove(car); continue; }
      car.dest = d.dest; car.route = d.route; car.ri = -1; car.v = e.speed * 0.6 * Math.random();
    }
  }

  _enter() {
    const src = this.roads.sources;
    if (!src.length) return false;
    const n = src[(Math.random() * src.length) | 0];
    const e = n.out[(Math.random() * n.out.length) | 0];
    if (!e || e.seg.blocked) return false;
    const lane = (Math.random() * e.lanes) | 0, arr = e.cars[lane], last = arr[arr.length - 1];
    if (last && last.s - last.len < 7) return false;
    const car = this._newCar();
    if (!car) return false;
    const d = this._destination(e.to);
    if (!d || !this._place(car, e, lane, 0.5)) { this.remove(car); return false; }
    car.dest = d.dest; car.route = d.route; car.ri = -1; car.v = Math.min(e.speed * 0.7, last ? last.v : e.speed);
    return true;
  }

  /** Drop extra vehicles onto the streets around a point (the "traffic jam" tool). */
  addAround(x, z, radius, count) {
    const near = this.roads.edges.filter((e) => { const p = Roads.pointOn(e.pts, e.cum, e.len / 2); return Math.hypot(p.x - x, p.z - z) < radius + e.len / 2; });
    let added = 0, tries = 0;
    while (added < count && tries++ < count * 12 && near.length) {
      const e = near[(Math.random() * near.length) | 0];
      const car = this._newCar();
      if (!car) break;
      const s = car.len + Math.random() * Math.max(0, e.len - car.len - 1);
      const p = Roads.pointOn(e.pts, e.cum, s);
      const d = Math.hypot(p.x - x, p.z - z) < radius ? this._destination(e.to) : null;
      if (!d || !this._place(car, e, (Math.random() * e.lanes) | 0, s)) { this.remove(car); continue; }
      car.dest = d.dest; car.route = d.route; car.ri = -1;
      added++;
    }
    return added;
  }

  // ---- intersection logic ------------------------------------------------------------------

  _mayCross(car, edge) {
    const node = edge.to;
    if (node.signal) return node.signal.phaseOf.get(edge.id) === Roads.greenPhase(node, this.t);
    if (node.in.length >= 3) { const l = node.lock; if (l && l.until > this.t && l.edge !== edge) return false; }
    return true;
  }

  _bestLane(edge, car) {
    let best = 0, bs = -1;
    for (let l = 0; l < edge.lanes; l++) {
      const arr = edge.cars[l], last = arr[arr.length - 1];
      const space = last ? last.s - last.len : 1e6;
      const score = space + Math.random() * 3 + (l === car.lane ? 4 : 0);
      if (score > bs) { bs = score; best = l; }
    }
    return best;
  }

  _reroute(car, avoid = null) {
    const r = this.roads.route(car.edge.to, car.dest, avoid);
    if (r && r.length) { car.route = r; car.ri = -1; return true; }
    return false;
  }

  _arrive(car) {
    const node = car.edge.to;
    car.trips++;
    this.stats.arrived++;
    if (node.boundary || !node.out.length) { this.remove(car); this.pending++; return; }
    const d = this._destination(node);
    if (!d) { this.remove(car); this.pending++; return; }
    car.dest = d.dest; car.route = d.route; car.ri = -1;
  }

  /** Turn a stuck car around onto the opposite carriageway. */
  _uTurn(car) {
    const rev = car.edge.revEdge;
    if (!rev) return false;
    const s = Math.max(car.len + 0.5, Math.min(rev.len - 1, rev.len - car.s + car.len));
    const old = car.edge, oldLane = car.lane, oldS = car.s;
    this._unlink(car);
    if (!this._place(car, rev, 0, s)) { this._place(car, old, oldLane, oldS); return false; }
    car.v = 0;
    if (!this._reroute(car)) { const d = this._destination(rev.to); if (d) { car.dest = d.dest; car.route = d.route; car.ri = -1; } }
    return true;
  }

  // ---- simulation step -------------------------------------------------------------------

  update(dt, simDt) {
    // the driver model runs at ~30 Hz (~15 Hz on small machines); in between, cars glide on at their current speed
    this._lag = (this._lag || 0) + simDt;
    if (this._lag >= this.stepEvery) {
      const steps = Math.min(4, Math.max(1, Math.ceil(this._lag / 0.2)));
      const h = this._lag / steps;
      for (let k = 0; k < steps; k++) this._step(h);
      this._lag = 0;
    }
    this._render(simDt);
    this._statT += dt;
    if (this._statT > 0.5) { this._statT = 0; this._stats(); }
  }

  _step(dt) {
    this.t += dt;
    this.stepId++;
    this._reroutes = 0;
    const flood = this.city.water, wind = this.city.weather;
    const stamp = this.stepId;
    const windSlow = wind ? Math.max(0.15, 1 - Math.max(0, (wind.peakWind || 0) - 18) / 30) : 1;

    for (const edge of this.roads.edges) {
      const limit = edge.speed;
      for (let ln = 0; ln < edge.lanes; ln++) {
        const arr = edge.cars[ln];
        for (let i = 0; i < arr.length; i++) {
          const car = arr[i];
          if (car.stamp === stamp) continue;
          car.stamp = stamp;
          if (car.state !== 'drive') {
            car.v = 0;
            // engines restart once the water has drained away
            if (car.state === 'stalled' && (!flood || flood.depthAt(car.x, car.z) < 0.2)) car.state = 'drive';
            continue;
          }

          let gap = 1e6, dv = 0;
          const distEnd = edge.len - car.s;
          if (i > 0) { const lead = arr[i - 1]; gap = lead.s - lead.len - car.s; dv = car.v - lead.v; }
          else {
            if (edge.blockAt >= 0 && edge.blockAt > car.s) { gap = edge.blockAt - 3 - car.s; dv = car.v; }
            else {
              const next = car.route[car.ri + 1];
              if (next) {
                if (next.seg.blocked) {
                  // the planned street is closed: find another way, or turn back
                  if (!this._reroute(car, next) && distEnd < 30) {
                    gap = distEnd - 1.5; dv = car.v;
                    if (car.waited > 6 && this._uTurn(car)) { i--; continue; }
                  }
                } else if (distEnd < 60) {
                  if (!this._mayCross(car, edge)) { gap = distEnd - 1.2; dv = car.v; }
                  else {
                    const tl = next.cars[car.nextLane ?? 0] || next.cars[0], last = tl[tl.length - 1];
                    if (last) { gap = distEnd + last.s - last.len; dv = car.v - last.v; }
                  }
                }
              }
            }
          }

          // someone on foot or a car left in the road
          const ob = this.obstacles.length ? this._obstacleAhead(car) : null;
          if (ob && ob.gap < gap) {
            gap = ob.gap; dv = car.v - ob.v;
            if (car.waited > 4 && this._changeLane(car)) { car.waited = 0; i--; continue; }
            if (car.waited > 16 && this._uTurn(car)) { car.waited = 0; i--; continue; }
          }

          // water on the road and storm winds slow everyone down; deep water stalls engines
          let v0 = Math.min(limit * car.v0f, car.vmax) * windSlow;
          if (flood) {
            const depth = flood.depthAt(car.x, car.z);
            if (depth > 0.05) { v0 *= Math.max(0, 1 - depth / 0.45); if (depth > 0.5 && car.state === 'drive') { car.state = 'stalled'; car.v = 0; continue; } }
          }
          if (distEnd < 25 && car.route[car.ri + 1]) v0 = Math.min(v0, 7 + distEnd * 0.3);   // slow for the turn

          const v = car.v;
          const sStar = S0 + Math.max(0, v * T_HEAD + (v * dv) / (2 * Math.sqrt(car.accel * B)));
          let acc = car.accel * (1 - Math.pow(v / Math.max(v0, 0.1), 4) - (gap < 1e5 ? (sStar / Math.max(gap, 0.1)) ** 2 : 0));
          if (acc < -9) acc = -9;
          let nv = Math.max(0, v + acc * dt);
          if (gap < 0.4) nv = 0;
          let ns = car.s + nv * dt;
          if (gap < 1e5 && ns > car.s + Math.max(0, gap - 0.3)) { ns = car.s + Math.max(0, gap - 0.3); nv = Math.min(nv, Math.max(0, gap - 0.3) / dt); }
          car.v = nv; car.s = ns;
          car.waited = nv < 0.4 ? car.waited + dt : 0;

          // adaptive routing
          car.reroute -= dt;
          if (car.reroute < 0 && this._reroutes < 5 && distEnd > 35) { car.reroute = 20 + Math.random() * 30; this._reroutes++; this._reroute(car); }
          if (car.waited > 50 && this._reroutes < 5 && i === 0 && car.route[car.ri + 1]) {
            this._reroutes++; car.waited = 20;
            if (!this._reroute(car, car.route[car.ri + 1]) && edge.blockAt >= 0 && this._uTurn(car)) { i--; continue; }
          }
          if (car.waited > 14 && edge.blockAt >= 0 && edge.blockAt > car.s && i === 0) { if (this._uTurn(car)) { i--; continue; } }

          // reached the end of this street
          if (i === 0 && car.s >= edge.len - 0.05) {
            const next = car.route[car.ri + 1];
            if (!next) { car.s = edge.len - 0.05; this._arrive(car); if (car.state === 'gone') { i--; } continue; }
            let moved = false;
            if (!next.seg.blocked && this._mayCross(car, edge)) {
              const lane = this._bestLane(next, car), tl = next.cars[lane], last = tl[tl.length - 1];
              const room = last ? last.s - last.len : 1e6;
              if (room > 1.2) {
                arr.shift(); i--;
                const s = Math.min(Math.max(0.3, car.s - edge.len + 0.3), Math.max(0.3, room - 0.8));
                tl.push(car);
                car.edge = next; car.lane = lane; car.s = s; car.ri++; car.hint = 0; car.nextLane = undefined;
                if (edge.to.in.length >= 3 && !edge.to.signal) edge.to.lock = { edge, until: this.t + 1.3 };
                edge.flow++;
                moved = true;
              }
            }
            if (!moved) { car.s = edge.len - 0.05; car.v = 0; }
          } else if (i === 0 && distEnd < 40 && car.nextLane === undefined && car.route[car.ri + 1]) car.nextLane = this._bestLane(car.route[car.ri + 1], car);
        }
      }
    }

    // inflow from outside the map, limited by space at the entry points
    this._acc += dt;
    if (this._acc > 0.25) {
      this._acc = 0;
      this.setDemand();
      const deficit = this.target - this.cars.length;
      let tries = Math.min(12, Math.max(0, deficit) + Math.min(this.pending, 4));
      let entered = 0;
      while (tries-- > 0 && this.cars.length < this.capacity) { if (this._enter()) { entered++; if (this.pending > 0) this.pending--; } }
      this.stats.entering = Math.max(0, deficit - entered);
      // too many vehicles for the current demand: let those reaching an exit leave for good
      if (deficit < -20) this.pending = 0;
    }
  }

  /** Nearest obstacle in the strip of road this car is about to cover: { gap, v } or null. */
  _obstacleAhead(car) {
    const reach = 10 + car.v * 1.5 + (car.v * car.v) / (2 * B);
    let best = null;
    for (const o of this.obstacles) {
      if (Math.abs(o.x - car.x) > reach + 14 || Math.abs(o.z - car.z) > reach + 14) continue;
      const p = toBox(car, o.x, o.z, _box), a = o.head - car.head, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
      const along = (o.len * c + o.w * s) / 2, across = (o.len * s + o.w * c) / 2;
      if (p.f < 0 || Math.abs(p.l) > across + car.w / 2 + 0.35) continue;
      const gap = p.f - along - car.len / 2;
      if (gap > reach || (best && gap >= best.gap)) continue;
      best = { gap: Math.max(0, gap), v: o.vx * Math.sin(car.head) + o.vz * Math.cos(car.head) };
    }
    return best;
  }

  /** Move over to a neighbouring lane of the same street if there is room beside the car. */
  _changeLane(car) {
    const e = car.edge;
    for (const lane of [car.lane - 1, car.lane + 1]) {
      const arr = e.cars[lane];
      if (!arr || arr.some((o) => o.s - o.len < car.s + 2 && car.s - car.len < o.s + 2)) continue;
      this._unlink(car);
      if (this._place(car, e, lane, car.s)) { car.nextLane = undefined; return true; }
    }
    return false;
  }

  // ---- drawing -----------------------------------------------------------------------------

  _render(simDt) {
    const city = this.city, P = { x: 0, z: 0, dx: 1, dz: 0, i: 0 }, cam = city.cam, view = city.app.camera;
    const night = city.uNight.value > 0.06, lag = this._lag || 0, close = this._close, ball = this._ball;
    this._proj.multiplyMatrices(view.projectionMatrix, view.matrixWorldInverse).multiply(city.group.matrixWorld);
    this._frustum.setFromProjectionMatrix(this._proj, view.coordinateSystem, view.reversedDepth);
    for (const k in this.meshes) { const m = this.meshes[k]; m.lights.count = 0; for (const l of m.levels) l.count = 0; }
    this.blobs.count = 0;
    close.length = 0;
    const [, [midR]] = this.lod;
    // Cars well out of view and out of reach only need their position now and then, unless the view has just swung round.
    view.getWorldDirection(this._dir);
    const steady = this._dir.dot(this._eyeDir) > 0.9995 && this._eye.distanceToSquared(cam) < 4;
    this._eyeDir.copy(this._dir); this._eye.copy(cam);
    for (const car of this.cars) {
      const e = car.edge;
      if (car.rest > 0) {
        if (steady && car.state === 'drive') { car.rest--; continue; }
        car.rest = 0;
      }
      if (car.state !== 'held') {
        if (!e) continue;
        Roads.pointOn(e.pts, e.cum, Math.max(0, Math.min(e.len, car.s + car.v * lag) - car.len / 2), P, car.hint);
        car.hint = P.i;
        const off = e.laneOff[car.lane];
        car.x = P.x - P.dz * off; car.z = P.z + P.dx * off;
        car.y = city.heightAt(car.x, car.z) + 0.1 + (e.seg.rank + 1) * 0.02;
        // ease the heading so cars turn rather than snap at corners
        const target = Math.atan2(P.dx, P.dz);
        let d = target - car.head;
        d = Math.atan2(Math.sin(d), Math.cos(d));
        car.head += d * 0.35;
        car.odo = (car.odo + car.v * simDt) % 1000;
      }
      car.dist = Math.hypot(car.x - cam.x, car.y - cam.y, car.z - cam.z);
      // generous margin: the camera still moves after this
      ball.center.set(car.x, car.y + 1, car.z); ball.radius = car.len + 4 + car.dist * 0.08;
      if (!this._frustum.intersectsSphere(ball)) {
        ball.radius += 40;
        if (car.dist > 80 && !this._frustum.intersectsSphere(ball)) car.rest = 5 + (this._stagger = (this._stagger + 1) & 3);
        continue;
      }
      if (car.dist < midR) close.push(car); else this._draw(car, 2);
      if (night) { const l = this.meshes[car.kind].lights; if (l.count < l.instanceMatrix.count) this._matrix(l.instanceMatrix.array, l.count++, car); }
    }
    // the nearest get the finest models
    close.sort(byDistance);
    const [[nearR, nearN], [, midN]] = this.lod;
    for (let i = 0; i < close.length; i++) this._draw(close[i], i < nearN && close[i].dist < nearR ? 0 : i < nearN + midN ? 1 : 2);
    for (const k in this.meshes) { const m = this.meshes[k]; for (const l of m.levels) flush(l); flush(m.lights); }
    flush(this.blobs);
  }

  /** Append a car to the instances of a level of detail (or the next simpler one that has room). */
  _draw(car, lod) {
    const { levels } = this.meshes[car.kind];
    while (lod < 2 && levels[lod].count >= levels[lod].instanceMatrix.count) lod++;
    const mesh = levels[lod], i = mesh.count;
    if (i >= mesh.instanceMatrix.count) return;
    mesh.count++;
    this._matrix(mesh.instanceMatrix.array, i, car);
    const { paint, motion } = mesh.geometry.attributes, o = i * 3, c = car.color;
    paint.array[o] = c.r; paint.array[o + 1] = c.g; paint.array[o + 2] = c.b;
    motion.array[o] = Math.cos(car.head); motion.array[o + 1] = Math.sin(car.head); motion.array[o + 2] = car.roll ? 0 : car.odo;
    const b = this.blobs;
    if (lod < 2 && car.state !== 'held' && !car.roll && b.count < b.instanceMatrix.count) this._matrix(b.instanceMatrix.array, b.count++, car, car.w * 1.3, car.len * 1.12);
  }

  /** Write a car's transform into slot i of a matrix array; sx, sz stretch the model. */
  _matrix(a, i, car, sx = 1, sz = 1) {
    const o = i * 16, c = Math.cos(car.head), s = Math.sin(car.head), roll = car.roll || 0;
    if (!roll) {
      a[o] = c * sx; a[o + 1] = 0; a[o + 2] = -s * sx; a[o + 3] = 0;
      a[o + 4] = 0; a[o + 5] = 1; a[o + 6] = 0; a[o + 7] = 0;
    } else {
      // rolled onto its side / roof
      const cr = Math.cos(roll), sr = Math.sin(roll);
      a[o] = c * cr; a[o + 1] = sr; a[o + 2] = -s * cr; a[o + 3] = 0;
      a[o + 4] = -c * sr; a[o + 5] = cr; a[o + 6] = s * sr; a[o + 7] = 0;
    }
    a[o + 8] = s * sz; a[o + 9] = 0; a[o + 10] = c * sz; a[o + 11] = 0;
    a[o + 12] = car.x; a[o + 13] = car.y + (car.state === 'held' ? 3.2 : roll ? 0.6 : 0); a[o + 14] = car.z; a[o + 15] = 1;
  }

  _stats() {
    let sum = 0, stopped = 0, n = 0, free = 0;
    for (const c of this.cars) {
      if (!c.edge) continue;
      n++; sum += c.v; free += c.edge.speed * c.v0f;
      if (c.v < 0.5) stopped++;
    }
    const st = this.stats;
    st.count = this.cars.length;
    st.avgKmh = n ? (sum / n) * 3.6 : 0;
    st.freeKmh = n ? (free / n) * 3.6 : 0;
    st.stopped = n ? stopped / n : 0;

    // per-street speed estimate (feeds routing) and congestion colours
    for (const e of this.roads.edges) {
      let s = 0, c = 0;
      for (const arr of e.cars) for (const car of arr) { s += car.v; c++; }
      e.count = c;
      const target = c ? s / c : e.speed;
      e.avgSpeed += (target - e.avgSpeed) * (c ? 0.35 : 0.08);
    }
    if (this.overlay || this._wasOverlay) {
      for (const seg of this.roads.segs) {
        if (!seg.car) continue;
        const es = [seg.fwd, seg.rev].filter(Boolean);
        if (!es.length) continue;
        let ratio = 1, load = 0;
        for (const e of es) { ratio = Math.min(ratio, e.avgSpeed / e.speed); load += e.count; }
        const k = this.overlay && load > 0 ? Math.min(1, Math.max(0, (0.72 - ratio) / 0.5)) : 0;
        if (seg.blocked) this.roads.tint(seg, 0.55, 0.05, 0.05, this.overlay ? 0.85 : 0);
        else if (k !== seg._k) {
          // amber for slow, red for standstill
          const g = Math.max(0.1, 0.5 - k * 0.45);
          this.roads.tint(seg, 0.75, g, 0.08, k * 0.8);
        }
        seg._k = k;
      }
      this.roads.flush();
      this._wasOverlay = this.overlay;
    }
  }

  // ---- interaction ----------------------------------------------------------------------

  /** Vehicle closest to a local ray. */
  pick(ray, maxDist = 2.6) {
    let best = null, bt = Infinity;
    const o = ray.origin, d = ray.direction, v = new THREE.Vector3();
    for (const c of this.cars) {
      v.set(c.x - o.x, c.y + 0.8 - o.y, c.z - o.z);
      const t = v.dot(d);
      if (t < 0 || t > bt) continue;
      const dist = Math.sqrt(Math.max(0, v.lengthSq() - t * t));
      if (dist < Math.max(maxDist, c.len * 0.55)) { best = c; bt = t; }
    }
    return best;
  }

  /** Closest vehicle whose bodywork is within reach of a person at (x, z). */
  nearestCar(x, z, reach = 3) {
    let best = null, bd = reach;
    for (const c of this.cars) {
      if (Math.abs(c.x - x) > 12 || Math.abs(c.z - z) > 12 || !c.edge || c.state === 'wreck' || c.roll) continue;
      const d = boxDistance(c, x, z);
      if (d < bd) { bd = d; best = c; }
    }
    return best && { car: best, dist: bd };
  }

  /** Vehicles around a point, for collisions. */
  carsNear(x, z, r, out = []) {
    for (const c of this.cars) if (Math.abs(c.x - x) < r && Math.abs(c.z - z) < r && c.edge) out.push(c);
    return out;
  }

  /** Take a vehicle out of the simulation for good and hand over what is needed to drive it. */
  take(car) {
    const { kind, x, y, z, head, v } = car, color = car.color.clone();
    this.remove(car);
    return { kind, color, x, y, z, head, v };
  }

  setColor(car, color) { car.color.copy(color); }

  /** Lift a vehicle out of traffic (the grab tool). */
  hold(car) { this._unlink(car); car.state = 'held'; car.v = 0; }

  moveHeld(car, x, y, z) { car.x = x; car.y = y; car.z = z; }

  /** Put a held vehicle back on the nearest street. Returns false when there is no room. */
  drop(car, x, z, frozen = false) {
    const hit = this.roads.nearest(x, z, 60, true);
    if (!hit) return false;
    const seg = hit.seg;
    // side of the centre line decides the direction of travel
    const right = hit.side * this.roads.side > 0;
    let e = seg.fwd && seg.rev ? (right ? seg.fwd : seg.rev) : (seg.fwd || seg.rev);
    if (!e) return false;
    const s0 = e.dir > 0 ? hit.s : seg.len - hit.s;
    // look for the nearest gap in the queue, starting where it was dropped
    for (let k = 0; k <= 16; k++) {
      for (const sign of k ? [1, -1] : [1]) {
        const s = s0 + sign * k * 5;
        if (s < car.len + 0.3 || s > e.len - 0.5) continue;
        for (let l = 0; l < e.lanes; l++) {
          if (!this._place(car, e, l, s)) continue;
          car.state = frozen ? 'frozen' : 'drive';
          car.v = 0;
          if (!car.dest || !this._reroute(car)) { const d = this._destination(e.to); if (d) { car.dest = d.dest; car.route = d.route; car.ri = -1; } }
          return true;
        }
      }
    }
    return false;
  }

  /** Break a vehicle down where it stands (it becomes an obstacle) or get it going again. */
  setFrozen(car, on) { if (car.state === 'held' || car.state === 'gone') return; car.state = on ? 'frozen' : 'drive'; car.v = 0; }

  reset() {
    for (const c of [...this.cars]) this.remove(c);
    this.pending = 0;
    for (const e of this.roads.edges) { for (const a of e.cars) a.length = 0; e.avgSpeed = e.speed; }
    this._seed();
  }

  dispose() {}
}
const _box = {};
const byDistance = (a, b) => a.dist - b.dist;

/** Send the instances written this frame to the GPU; an empty mesh costs no draw call. */
function flush(mesh) {
  mesh.visible = mesh.count > 0;
  if (!mesh.visible) return;
  const { paint, motion } = mesh.geometry.attributes;
  for (const a of [mesh.instanceMatrix, paint, motion]) if (a) { a.clearUpdateRanges(); a.addUpdateRange(0, mesh.count * a.itemSize); a.needsUpdate = true; }
}
