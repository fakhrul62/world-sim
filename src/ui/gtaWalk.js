// The street game: a third-person player on foot or at the wheel. This module is the state machine;
// the body, the camera, the car and the display live in src/game/.
//
// Positions are city-local metres. Heading h points along (sin h, cos h); the camera looks along
// (-sin yaw, -cos yaw), so "camera behind the player" means yaw = h + PI.
import * as THREE from 'three/webgpu';
import { DEG, vec3ToLL } from '../core/geo.js';
import { Character } from '../game/character.js';
import { ChaseCamera } from '../game/chaseCamera.js';
import { PlayerCar, contactShadow } from '../game/playerCar.js';
import { VEHICLES } from '../city/vehicles.js';
import { createHud } from '../game/hud.js';
import { STEP_H, boxDistance, groundAt, resolveBody, solid, wallAt } from '../game/world.js';

const WALK = 1.4, JOG = 3.1, SPRINT = 6.6;      // m/s
const JUMP = 5.0, GRAVITY = 13;
const RADIUS = 0.34;                            // of the player's body
const REACH = 2.6;                              // how far away a car can be taken from
const MAX_PARKED = 8;
const SEAT_HIP = 0.59;                          // hip height of the seated pose
const ease = (dt, k) => 1 - Math.exp(-dt * k);

export function setupGtaWalk(app) {
  const root = document.getElementById('ui');
  const canvas = app.renderer.domElement;
  const { controls } = app;
  const hud = createHud(root);
  const chase = new ChaseCamera(app.camera);
  const shadows = app.quality.shadows;
  const smallGpu = app.quality.tier === 'medium';
  let shadowT = 0;

  const state = {
    active: false, firstPerson: false, slow: false,
    x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, head: 0,
    grounded: true, jumped: false, accel: 0, shake: 0,
  };
  let hero = null, blob = null;                 // created on the first walk, so the model is not loaded for map use
  let car = null;                               // the car being driven
  let leaving = false;                          // F was pressed at speed: brake first, then get out
  const cars = [];                              // every car the player has taken, the driven one included
  let target = null, scanT = 0, note = '', failed = false;
  let moving = false;                           // a sector change is carrying the player across

  // ---- input ------------------------------------------------------------------------------

  const keys = new Set();
  const typing = (e) => e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement;
  const GAME_KEYS = new Set(['Space', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
  window.addEventListener('keydown', (e) => {
    if (!state.active || typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (GAME_KEYS.has(e.code)) e.preventDefault();
    keys.add(e.code);
    if (e.repeat) return;
    if (e.code === 'KeyV') state.firstPerson = !state.firstPerson;
    else if (e.code === 'KeyC') state.slow = !state.slow;
    else if (e.code === 'KeyF') { if (car) leaving = !leaving; else takeCar(); }
    else if (e.code === 'Tab') hud.togglePanels();
    else if (e.code === 'Space' && !car && state.grounded) { state.vy = JUMP; state.grounded = false; state.jumped = true; }
    else if (e.code === 'Escape') { if (document.pointerLockElement === canvas) document.exitPointerLock(); else setActive(false); }
  });
  window.addEventListener('keyup', (e) => { if (state.active && e.code === 'Space' && !typing(e)) e.preventDefault(); keys.delete(e.code); });
  window.addEventListener('blur', () => keys.clear());
  const down = (...codes) => codes.some((c) => keys.has(c));

  // mouse look: pointer lock, or plain dragging where the browser refuses it
  let drag = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (!state.active || e.button !== 0 || document.pointerLockElement === canvas) return;
    drag = { x: e.clientX, y: e.clientY };
    try { canvas.requestPointerLock?.()?.catch?.(() => {}); } catch { /* dragging still works */ }
  });
  window.addEventListener('pointerup', () => { drag = null; });
  window.addEventListener('pointermove', (e) => {
    if (!state.active) return;
    if (document.pointerLockElement === canvas) chase.turn(e.movementX || 0, e.movementY || 0);
    else if (drag) { chase.turn(e.clientX - drag.x, e.clientY - drag.y); drag.x = e.clientX; drag.y = e.clientY; }
  });
  canvas.addEventListener('wheel', (e) => { if (state.active) chase.zoomBy(e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY); }, { passive: true });

  // ---- starting and stopping ----------------------------------------------------------------

  function setActive(on) {
    const city = app.city;
    on = !!on;
    if (on && !city?.ready) return false;
    if (on === state.active) return on;
    state.active = on;
    controls.setExternal(on);
    keys.clear(); drag = null;
    if (on) {
      if (!hero) {
        hero = new Character();
        hero.ready.catch((e) => { console.error('player model failed to load', e); failed = true; });
        blob = contactShadow(0.95, 0.95, 0.6);
        blob.frustumCulled = false;
      }
      app.follow = null;
      document.activeElement?.blur?.();         // or Space would press the Walk button again
      spawn(city);
      city.group.add(hero.object, blob);
      chase.reset(state.head + Math.PI);
    } else {
      car = null;
      hero.object.visible = blob.visible = false;
      if (document.pointerLockElement === canvas) document.exitPointerLock();
      chase.release();
      if (city?.traffic) city.traffic.obstacles = cars;
      // pull back to a street-level map view of where the player stood
      controls.goal.dist = 0.06;
      controls.goal.tilt = 65 * DEG;
    }
    hud.show(on);
    app.emit('walkChange', on);
    return on;
  }

  /** Put the player on the footpath of the nearest street, facing along it. */
  function spawn(city) {
    let x = city.focus.x, z = city.focus.z, head = controls.cur.heading ? Math.PI - controls.cur.heading : Math.PI;
    const road = city.roads.nearest(x, z, 200, true) || city.roads.nearest(x, z, 200);
    if (road) {
      const p = city.roads.pointOnSeg(road.seg, road.s);
      const along = Math.atan2(p.dx, p.dz);
      if (Math.cos(along - head) < 0) head = along + Math.PI; else head = along;
      x = p.x; z = p.z;
      const off = road.seg.car ? road.seg.walk.off : 0;
      for (const o of [off, -off]) if (!wallAt(city, p.x - p.dz * o, p.z + p.dx * o, city.heightAt(p.x, p.z))) { x = p.x - p.dz * o; z = p.z + p.dx * o; break; }
    }
    Object.assign(state, { x, z, y: groundAt(city, x, z), vx: 0, vy: 0, vz: 0, head, grounded: true, jumped: false, shake: 0 });
    resolveBody(city, state, RADIUS, []);
  }

  // ---- cars ---------------------------------------------------------------------------------

  /** Closest car within reach: one the player left, or one out of the traffic. */
  function findCar(city) {
    let best = null, bd = REACH;
    for (const c of cars) { const d = boxDistance(c, state.x, state.z); if (d < bd) { bd = d; best = { own: c, name: c.name }; } }
    const t = city.traffic?.nearestCar(state.x, state.z, bd);
    if (t) best = { car: t.car, name: VEHICLES[t.car.kind].name };
    return best;
  }

  function takeCar() {
    const city = app.city, t = findCar(city);
    if (!t) return;
    if (t.own) car = t.own;
    else {
      car = new PlayerCar(city.traffic.take(t.car));
      cars.push(car);
      city.group.add(car.object);
      if (cars.length > MAX_PARKED) {
        // let go of the one left furthest away
        const old = cars.filter((c) => c !== car).sort((a, b) => Math.hypot(b.x - car.x, b.z - car.z) - Math.hypot(a.x - car.x, a.z - car.z))[0];
        cars.splice(cars.indexOf(old), 1);
        old.dispose();
      }
    }
    car.settled = false; leaving = false;
    chase.idle = 0.4;                           // glance at the car, then swing in behind it
    target = null;
  }

  function leaveCar() {
    leaving = false;
    const city = app.city, c = car, s = Math.sin(c.head), k = Math.cos(c.head);
    const driver = city.roads.leftHand ? -1 : 1, out = c.w / 2 + RADIUS + 0.2, end = c.len / 2 + RADIUS + 0.2;
    const others = nearCars(city, c.x, c.z, 12).filter((o) => o !== c);
    const spots = [[0.2, driver * out], [0.2, -driver * out], [-end, 0], [end, 0]];
    const free = spots.map(([f, l]) => ({ x: c.x + s * f + k * l, z: c.z + k * f - s * l }))
      .find((p) => !wallAt(city, p.x, p.z, c.y) && others.every((o) => boxDistance(o, p.x, p.z) > RADIUS));
    const p = free || { x: c.x + k * driver * out, z: c.z - s * driver * out };
    Object.assign(state, { x: p.x, z: p.z, y: groundAt(city, p.x, p.z), vx: c.vx * 0.5, vy: 0, vz: c.vz * 0.5, head: c.head, grounded: true, jumped: false });
    c.setCastShadow(true); c.parkedShadow = true; city.shadowDirty = true;
    car = null;
    scanT = 0.3;
  }

  const _near = [];
  function nearCars(city, x, z, r) {
    _near.length = 0;
    city.traffic?.carsNear(x, z, r, _near);
    for (const c of cars) if (Math.abs(c.x - x) < r && Math.abs(c.z - z) < r) _near.push(c);
    for (const c of _near) c.h ??= 1.5;
    return _near;
  }

  // ---- crossing into the next sector ----------------------------------------------------------

  const _v = new THREE.Vector3();
  /** Where the next patch should be centred, or null while this one still has room ahead. */
  function nextSector() {
    const city = app.city;
    if (!state.active || !city?.ready) return null;
    const p = car || state, edge = city.half - Math.max(Math.abs(p.x + p.vx * 6), Math.abs(p.z + p.vz * 6));
    if (edge > Math.min(600, city.half * 0.45)) return null;
    // ahead of the player, but never so far that they would arrive near its rim
    const v = Math.hypot(p.vx, p.vz), lead = Math.min(v * 8, city.half * 0.4) / (v || 1);
    return vec3ToLL(city.toWorld(_v.set(p.x + p.vx * lead, 0, p.z + p.vz * lead)));
  }

  /**
   * Called when `to` is about to replace `from`. Takes the player and their cars out of the old patch and
   * returns the function that puts them into the new one, or null if they do not come along.
   */
  function carry(from, to) {
    const spin = _v.copy(from.south).applyMatrix3(to.rot), turn = Math.atan2(spin.x, spin.z);
    const move = (o) => { to.toLocal(from.toWorld(_v.set(o.x, 0, o.z)), _v); return { x: _v.x, z: _v.z }; };
    const me = state.active ? move(car || state) : null;
    if (me && !to.inside(me.x, me.z, 10)) return null;

    moving = true;
    const shift = (o, p, up) => {
      const c = Math.cos(turn), s = Math.sin(turn), { vx, vz } = o;
      o.x = p.x; o.z = p.z; o.y = groundAt(to, p.x, p.z) + up;
      o.head += turn; o.vx = vx * c + vz * s; o.vz = vz * c - vx * s;
    };
    if (hero) { hero.object.removeFromParent(); blob.removeFromParent(); }
    const jobs = [];
    const height = state.y - groundAt(from, state.x, state.z);
    const px = chase.pivot.x, pz = chase.pivot.z, py = chase.pivot.y - (car || state).y;
    for (const c of [...cars]) {
      const p = move(c);
      c.object.removeFromParent();
      if (to.inside(p.x, p.z, 10)) jobs.push(() => { shift(c, p, 0.01); c.settled = false; to.group.add(c.object); });
      else { cars.splice(cars.indexOf(c), 1); c.dispose(); }
    }
    return () => {
      const pivot = move({ x: px, z: pz });
      const foot = move(state);
      shift(state, foot, car ? 0 : Math.max(0, height));
      for (const j of jobs) j();
      if (state.active) {
        chase.yaw += turn;
        chase.pivot.set(pivot.x, (car || state).y + py, pivot.z);
        to.group.add(hero.object, blob);
      }
      moving = false;
    };
  }

  app.on('cityLeave', () => {
    if (moving) return;
    if (state.active) setActive(false);
    for (const c of cars) c.dispose();
    cars.length = 0;
    hero?.object.removeFromParent(); blob?.removeFromParent();
  });

  // ---- per frame --------------------------------------------------------------------------------

  /** 0..1 shaking of the ground near a cyclone or tornado. */
  function stormShake(city, x, z) {
    let k = 0;
    for (const s of city.weather?.cyclones || []) {
      const reach = s.rm * 4.5, d = Math.hypot(s.x - x, s.z - z);
      if (d >= reach) continue;
      const a = (1 - d / reach) * (s.strength || 1);
      k = Math.max(k, a * a * (s.type === 'tornado' ? 1 : 0.45));
    }
    return k;
  }

  /** Redrawing the shadow map means drawing the whole neighbourhood again, so do it only while something of the player moves. */
  function moveShadow(dt, city, speed) {
    shadowT += dt;
    if (car && smallGpu) {
      // on the move the car makes do with the soft patch underneath it, like the traffic around it
      const parked = speed < 0.4;
      if (parked !== car.parkedShadow) { car.parkedShadow = parked; car.setCastShadow(parked); city.shadowDirty = true; }
      return;
    }
    if (speed > 0.05 || !state.grounded || shadowT > 0.2) { shadowT = 0; city.shadowDirty = true; }
  }

  const _w = { x: 0, z: 0 };
  function walk(dt, city) {
    const fx = -Math.sin(chase.yaw), fz = -Math.cos(chase.yaw);
    const f = (down('KeyW', 'ArrowUp') ? 1 : 0) - (down('KeyS', 'ArrowDown') ? 1 : 0);
    const r = (down('KeyD', 'ArrowRight') ? 1 : 0) - (down('KeyA', 'ArrowLeft') ? 1 : 0);
    let ix = fx * f - fz * r, iz = fz * f + fx * r;
    const il = Math.hypot(ix, iz);
    if (il) { ix /= il; iz /= il; }
    const sprint = down('ShiftLeft', 'ShiftRight');
    const water = city.water?.depthAt?.(state.x, state.z) || 0;
    const top = (sprint ? SPRINT : state.slow ? WALK : JOG) * Math.max(0.35, 1 - water * 0.6);

    // strong wind shoves the player along; a tornado lifts them off their feet
    _w.x = _w.z = 0;
    city.weather?.windAt?.(state.x, state.z, _w);
    const wind = Math.hypot(_w.x, _w.z);
    let push = 0;
    if (wind > 18) {
      push = (wind - 18) * 0.22;
      if (wind > 58 && state.grounded) { state.vy = Math.min(12, (wind - 55) * 0.35); state.grounded = false; }
    }

    const before = Math.hypot(state.vx, state.vz);
    const n = Math.max(1, Math.ceil(dt * 60)), step = dt / n;
    const near = nearCars(city, state.x, state.z, 14);
    let fall = 0;
    for (let i = 0; i < n; i++) {
      const k = ease(step, state.grounded ? (il ? 9 : 11) : 1.6);
      state.vx += (ix * top - state.vx) * k; state.vz += (iz * top - state.vz) * k;
      if (push) { state.vx += (_w.x / wind) * push * step; state.vz += (_w.z / wind) * push * step; }
      state.x += state.vx * step; state.z += state.vz * step;
      resolveBody(city, state, RADIUS, near);
      const lim = city.half - 4;
      state.x = Math.max(-lim, Math.min(lim, state.x)); state.z = Math.max(-lim, Math.min(lim, state.z));

      let ground = groundAt(city, state.x, state.z);
      const roof = city.buildings.at(state.x, state.z);
      if (solid(roof) && state.y > roof.top - 0.4) ground = Math.max(ground, roof.top);
      if (state.grounded && state.y - ground < STEP_H) state.y += (ground - state.y) * ease(step, 20);   // kerbs and slopes
      else {
        state.grounded = false;
        state.vy -= GRAVITY * step;
        state.y += state.vy * step;
        if (state.y <= ground && state.vy <= 0) { fall = -state.vy; state.y = ground; state.vy = 0; state.grounded = true; state.jumped = false; }
      }
    }
    const speed = Math.hypot(state.vx, state.vz);
    state.accel = il ? (speed - before) / Math.max(dt, 1e-3) : 0;
    if (fall > 1.5) hero.land(fall);
    // face where the feet are going
    if (il && speed > 0.3) {
      const want = Math.atan2(ix, iz), d = Math.atan2(Math.sin(want - state.head), Math.cos(want - state.head));
      state.head += d * ease(dt, state.grounded ? 11 : 3);
    }
  }

  app.frameHooks.push((dt) => {
    const city = app.city;
    if (!city?.ready || !city.group.visible) return;
    if (state.active && controls.flying) setActive(false);      // a search result or a menu flew the map elsewhere

    const who = car || state;
    const quake = stormShake(city, state.active ? who.x : city.focus.x, state.active ? who.z : city.focus.z);

    // cars nobody sits in roll to a stop and stay where they are
    for (const c of cars) if (c !== car) c.update(dt, city, null, c.settled ? [] : nearCars(city, c.x, c.z, 14).filter((o) => o !== c));

    if (!state.active) {
      if (city.traffic) city.traffic.obstacles = cars;
      if (quake > 0.02) {
        const amp = quake * Math.min(0.004, controls.altKm * 0.015), p = app.camera.position;
        p.x += (Math.random() - 0.5) * amp; p.y += (Math.random() - 0.5) * amp; p.z += (Math.random() - 0.5) * amp;
      }
      return;
    }

    let bob = 0;
    if (car) {
      const input = {
        throttle: (down('KeyW', 'ArrowUp') ? 1 : 0) - (down('KeyS', 'ArrowDown') ? 1 : 0),
        steer: (down('KeyA', 'ArrowLeft') ? 1 : 0) - (down('KeyD', 'ArrowRight') ? 1 : 0),
        handbrake: down('Space'),
      };
      if (leaving) {
        if (input.throttle > 0) leaving = false;                  // changed their mind
        else { input.throttle = -Math.sign(car.vf); input.handbrake = false; }
      }
      car.update(dt, city, input, nearCars(city, car.x, car.z, 18).filter((o) => o !== car));
      if (car.impact > 2) state.shake = Math.min(1, state.shake + car.impact * 0.06);
      Object.assign(state, { x: car.x, y: car.y, z: car.z, vx: car.vx, vz: car.vz, head: car.head });
      if (leaving && car.speed < 1.5) leaveCar();
    } else walk(dt, city);
    state.shake *= Math.exp(-dt * 6);
    const speed = Math.hypot(state.vx, state.vz);

    // ---- body
    const seat = car?.seat, o = hero.object;
    o.visible = hero.loaded && !state.firstPerson && (!car || !!seat);
    hero.update(dt, { speed: car ? 0 : speed, head: state.head, grounded: state.grounded, jumped: state.jumped, accel: state.accel, seated: !!car });
    o.position.set(state.x, state.y, state.z);
    if (seat && car) {
      o.position.x += Math.sin(car.head) * seat.z; o.position.z += Math.cos(car.head) * seat.z; o.position.y += seat.y - SEAT_HIP;
      o.rotation.copy(car.object.rotation);
    }
    blob.visible = !car && o.visible;
    if (blob.visible) {
      const g = groundAt(city, state.x, state.z);
      blob.position.set(state.x, g + 0.02, state.z);
      blob.scale.setScalar(1 + Math.min(1.5, Math.max(0, state.y - g)) * 0.5);
    }
    if (state.firstPerson && !car && state.grounded && hero.loaded) bob = Math.sin(hero.phase * Math.PI * 4) * 0.025 * Math.min(1, speed / 3);

    // ---- camera; the body gets out of the way when the lens is pushed right up to it
    chase.update(dt, city, { x: state.x, y: state.y, z: state.z, speed, car, firstPerson: state.firstPerson, bob, shake: Math.max(quake, state.shake) });
    if (!car && !state.firstPerson && chase.boom < 0.55) o.visible = false;

    // ---- tell the rest of the app where the view is
    city.toWorld(_v.set(state.x, state.y, state.z), controls.target);
    const ll = vec3ToLL(controls.target), c = controls.cur, g = controls.goal;
    c.lat = g.lat = ll.lat; c.lon = g.lon = ll.lon;
    c.heading = g.heading = -chase.yaw;
    c.dist = g.dist = 0.015;
    c.tilt = g.tilt = 84 * DEG;
    controls.altKm = Math.max(0.002, (chase.pos.y - city.heightAt(chase.pos.x, chase.pos.z)) * 0.001);

    if (city.traffic) city.traffic.obstacles = car ? cars : [...cars, { x: state.x, z: state.z, head: state.head, len: 0.7, w: 0.7, vx: state.vx, vz: state.vz }];
    if (shadows) moveShadow(dt, city, speed);

    // ---- display
    scanT -= dt;
    if (scanT <= 0) {
      scanT = 0.1;
      target = car ? null : findCar(city);
      const p = city.half - Math.max(Math.abs(state.x), Math.abs(state.z));
      note = failed ? 'The player model could not be loaded' : !hero.loaded ? 'Loading player…'
        : p < 30 && city.touched ? 'Edge of the simulated area. It stays loaded because you changed it.' : '';
    }
    hud.update(dt, {
      city, x: state.x, z: state.z, yaw: chase.yaw, head: state.head, speed, car, parked: cars.filter((q) => q !== car), note,
      prompt: target ? 'Enter ' + target.name : null,
    });
  });

  app.gtaWalk = {
    get active() { return state.active; },
    get state() { return { ...state, car, cars, yaw: chase.yaw, boom: chase.boom, loaded: !!hero?.loaded }; },
    toggle: () => setActive(!state.active),
    setActive, nextSector, carry,
    /** Test hook, like app.pump(): put the player on foot at a local position. */
    place(x, z) { car = null; Object.assign(state, { x, z, y: groundAt(app.city, x, z), vx: 0, vy: 0, vz: 0, grounded: true }); chase.snap = true; },
  };
}
