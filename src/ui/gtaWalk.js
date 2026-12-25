// GTA-style third-person / first-person street walk controller with human character,
// inertia, jump/gravity, building collision, storm wind push, and tornado camera shake.
import * as THREE from 'three/webgpu';
import { h } from './dom.js';
import { DEG, vec3ToLL } from '../core/geo.js';

export function setupGtaWalk(app) {
  const root = document.getElementById('ui');
  const canvas = app.renderer.domElement;
  const { controls } = app;

  const state = {
    active: false,
    firstPerson: false,
    x: 0, y: 0, z: 0,
    vx: 0, vy: 0, vz: 0,
    yaw: 0, pitch: -0.18,
    grounded: true,
    stride: 0,
    dragLook: false,
    lx: 0, ly: 0,
  };

  // ---- Build Detailed 3D Human Character (city-local metres) ----------------
  const avatar = new THREE.Group();
  const skinMat = new THREE.MeshPhongNodeMaterial({ color: 0xd9a074 });
  const hairMat = new THREE.MeshPhongNodeMaterial({ color: 0x1a1410 });
  const jacketMat = new THREE.MeshPhongNodeMaterial({ color: 0x1f2937 });
  const shirtMat = new THREE.MeshPhongNodeMaterial({ color: 0xe2e8f0 });
  const packMat = new THREE.MeshPhongNodeMaterial({ color: 0x334155 });
  const pantsMat = new THREE.MeshPhongNodeMaterial({ color: 0x1e3a5f });
  const shoeMat = new THREE.MeshPhongNodeMaterial({ color: 0x111827 });
  const soleMat = new THREE.MeshPhongNodeMaterial({ color: 0xf1f5f9 });

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.125, 14, 12), skinMat);
  head.position.y = 1.63;
  const hair = new THREE.Mesh(new THREE.SphereGeometry(0.13, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.58), hairMat);
  hair.position.set(0, 1.65, -0.01);
  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.06, 0.09, 10), skinMat);
  neck.position.y = 1.49;
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.56, 0.22), jacketMat);
  torso.position.y = 1.18;
  const innerShirt = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.52, 0.23), shirtMat);
  innerShirt.position.set(0, 0, 0.005);
  const pack = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.38, 0.14), packMat);
  pack.position.set(0, 0.02, -0.16);
  torso.add(innerShirt, pack);

  const mkLimb = (rTop, rBot, hLen, mat, yOff, handMat = null) => {
    const piv = new THREE.Group();
    const m = new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBot, hLen, 10), mat);
    m.position.y = -hLen * 0.5;
    piv.add(m);
    if (handMat) {
      const hnd = new THREE.Mesh(new THREE.SphereGeometry(rBot * 1.05, 8, 8), handMat);
      hnd.position.y = -hLen - 0.02;
      piv.add(hnd);
    }
    piv.position.y = yOff;
    return piv;
  };
  const armL = mkLimb(0.068, 0.052, 0.52, jacketMat, 1.42, skinMat); armL.position.x = -0.26;
  const armR = mkLimb(0.068, 0.052, 0.52, jacketMat, 1.42, skinMat); armR.position.x = 0.26;
  const legL = mkLimb(0.085, 0.065, 0.78, pantsMat, 0.88); legL.position.x = -0.11;
  const legR = mkLimb(0.085, 0.065, 0.78, pantsMat, 0.88); legR.position.x = 0.11;
  const addShoe = (leg) => {
    const s = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.08, 0.26), shoeMat); s.position.set(0, -0.78, 0.04);
    const sl = new THREE.Mesh(new THREE.BoxGeometry(0.145, 0.028, 0.27), soleMat); sl.position.set(0, -0.825, 0.04);
    leg.add(s, sl);
  };
  addShoe(legL); addShoe(legR);

  avatar.add(head, hair, neck, torso, armL, armR, legL, legR);
  avatar.visible = false;

  // ---- HUD Hint -------------------------------------------------------------
  const hud = h('div', { class: 'panel gta-hud', style: { display: 'none' } },
    'WASD Walk · Shift Sprint · Space Jump · V 1st/3rd Person · Click to Look · Esc Exit');
  root.appendChild(hud);

  const keys = new Set();
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    keys.add(e.code);
    if (!state.active) return;
    if (e.code === 'KeyV') { state.firstPerson = !state.firstPerson; avatar.visible = !state.firstPerson; }
    if (e.code === 'Space' && state.grounded) { e.preventDefault(); state.vy = 5.4; state.grounded = false; }
    if (e.code === 'Escape') {
      if (document.pointerLockElement === canvas) document.exitPointerLock();
      else setActive(false);
    }
  });
  window.addEventListener('keyup', (e) => keys.delete(e.code));
  window.addEventListener('blur', () => keys.clear());

  // Pointer lock or drag mouse-look while in Walk mode
  canvas.addEventListener('pointerdown', (e) => {
    if (!state.active) return;
    if (e.button === 0 && document.pointerLockElement !== canvas) {
      state.dragLook = true;
      state.lx = e.clientX; state.ly = e.clientY;
      canvas.requestPointerLock?.();
    }
  });
  window.addEventListener('pointerup', () => { state.dragLook = false; });
  window.addEventListener('pointermove', (e) => {
    if (!state.active) return;
    let dx = 0, dy = 0;
    if (document.pointerLockElement === canvas) {
      dx = e.movementX || 0; dy = e.movementY || 0;
    } else if (state.dragLook) {
      dx = e.clientX - state.lx; dy = e.clientY - state.ly;
      state.lx = e.clientX; state.ly = e.clientY;
    } else return;
    state.yaw -= dx * 0.0028;
    state.pitch = Math.max(-1.15, Math.min(1.15, state.pitch - dy * 0.0024));
  });

  function setActive(on) {
    const city = app.city;
    if (on && (!city || !city.ready)) return false;
    state.active = !!on;
    controls.walkMode = state.active;
    controls.externalCamera = state.active;
    hud.style.display = state.active ? '' : 'none';
    if (state.active) {
      controls.stopFlight();
      controls.setFollow(null);
      controls.spinMode = false;
      state.x = city.focus?.x || 0;
      state.z = city.focus?.z || 0;
      // Place the player right on the nearest street/sidewalk so traffic & buildings are right in view
      const road = city.roads?.nearest?.(state.x, state.z, 140, false);
      if (road) {
        const p = city.roads.pointOnSeg(road.seg, road.s);
        state.x = p.x; state.z = p.z;
      } else if (city.buildings?.at?.(state.x, state.z)) {
        state.x += 12;
      }
      state.y = city.heightAt(state.x, state.z);
      state.vx = state.vy = state.vz = 0;
      state.yaw = -controls.cur.heading;
      state.pitch = -0.12;
      state.grounded = true;
      if (avatar.parent !== city.group) city.group.add(avatar);
      avatar.visible = !state.firstPerson;
    } else {
      avatar.visible = false;
      if (document.pointerLockElement === canvas) document.exitPointerLock();
      // Gently pull back to a street-level orbit view where the player stood
      controls.goal.dist = 0.06;
      controls.goal.tilt = 65 * DEG;
    }
    app.emit?.('walkChange', state.active);
    return state.active;
  }

  app.on('cityLeave', () => { if (state.active) setActive(false); });

  const _w = { x: 0, z: 0 };
  const _tmp = new THREE.Vector3();
  const _worldPos = new THREE.Vector3();
  const _lookWorld = new THREE.Vector3();
  const _up = new THREE.Vector3();

  app.frameHooks.push((dt, simDt) => {
    const city = app.city;
    if (!city?.ready || !city.group.visible) return;

    // ---- Tornado / Storm proximity camera shake (works in all city modes!) ---
    let shake = 0;
    const storms = city.weather?.cyclones;
    if (storms?.length) {
      const cx = state.active ? state.x : city.focus.x;
      const cz = state.active ? state.z : city.focus.z;
      for (const s of storms) {
        const d = Math.hypot(s.x - cx, s.z - cz);
        const reach = s.rm * 4.5;
        if (d < reach) {
          const k = (1 - d / reach) * (s.strength || 1);
          shake = Math.max(shake, k * k * (s.type === 'tornado' ? 1.0 : 0.45));
        }
      }
    }

    if (!state.active) {
      if (shake > 0.02) {
        const amp = shake * Math.min(0.004, controls.altKm * 0.015);
        app.camera.position.x += (Math.random() - 0.5) * amp;
        app.camera.position.y += (Math.random() - 0.5) * amp;
        app.camera.position.z += (Math.random() - 0.5) * amp;
      }
      return;
    }

    // ---- GTA Walk Physics ---------------------------------------------------
    const fwdX = -Math.sin(state.yaw), fwdZ = -Math.cos(state.yaw);
    const rightX = Math.cos(state.yaw), rightZ = -Math.sin(state.yaw);
    let ix = 0, iz = 0;
    if (keys.has('KeyW') || keys.has('ArrowUp')) { ix += fwdX; iz += fwdZ; }
    if (keys.has('KeyS') || keys.has('ArrowDown')) { ix -= fwdX; iz -= fwdZ; }
    if (keys.has('KeyD') || keys.has('ArrowRight')) { ix += rightX; iz += rightZ; }
    if (keys.has('KeyA') || keys.has('ArrowLeft')) { ix -= rightX; iz -= rightZ; }
    const il = Math.hypot(ix, iz);
    if (il > 0) { ix /= il; iz /= il; }

    const sprint = keys.has('ShiftLeft') || keys.has('ShiftRight');
    const maxSpeed = sprint ? 9.5 : 4.5;
    const accel = state.grounded ? 28 : 8;
    const drag = state.grounded ? 10 : 1.5;

    // Storm wind push & tornado lift on the player
    _w.x = 0; _w.z = 0;
    city.weather?.windAt?.(state.x, state.z, _w);
    const windSpd = Math.hypot(_w.x, _w.z);
    if (windSpd > 18) {
      const push = (windSpd - 18) * 0.22;
      state.vx += (_w.x / windSpd) * push * dt;
      state.vz += (_w.z / windSpd) * push * dt;
      if (windSpd > 58 && state.grounded) {
        state.vy = Math.min(12, (windSpd - 55) * 0.35);
        state.grounded = false;
      }
    }

    state.vx += (ix * maxSpeed - state.vx) * Math.min(1, (il > 0 ? accel : drag) * dt);
    state.vz += (iz * maxSpeed - state.vz) * Math.min(1, (il > 0 ? accel : drag) * dt);

    // Axis-sliding building collision
    const B = city.buildings;
    const nx = state.x + state.vx * dt;
    const nz = state.z + state.vz * dt;
    const hitX = B?.at?.(nx, state.z);
    const hitZ = B?.at?.(state.x, nz);
    if (!hitX || hitX.state === 'destroyed') state.x = nx; else state.vx = 0;
    if (!hitZ || hitZ.state === 'destroyed') state.z = nz; else state.vz = 0;

    // Keep inside city bounds
    const lim = city.half - 5;
    state.x = Math.max(-lim, Math.min(lim, state.x));
    state.z = Math.max(-lim, Math.min(lim, state.z));

    // Gravity & ground height
    const groundY = city.heightAt(state.x, state.z);
    state.vy -= 14.5 * dt;
    state.y += state.vy * dt;
    if (state.y <= groundY) {
      state.y = groundY;
      state.vy = 0;
      state.grounded = true;
    }

    // ---- Character Animation ------------------------------------------------
    const spd = Math.hypot(state.vx, state.vz);
    if (spd > 0.25 && state.grounded) {
      state.stride += dt * (sprint ? 13 : 8.5);
      const sw = Math.sin(state.stride) * (sprint ? 0.85 : 0.55);
      legL.rotation.x = sw; legR.rotation.x = -sw;
      armL.rotation.x = -sw * 0.8; armR.rotation.x = sw * 0.8;
      torso.rotation.x = sprint ? 0.14 : 0.05;
      avatar.rotation.y = Math.atan2(state.vx, state.vz);
    } else {
      legL.rotation.x *= 0.85; legR.rotation.x *= 0.85;
      armL.rotation.x *= 0.85; armR.rotation.x *= 0.85;
      torso.rotation.x *= 0.85;
    }
    avatar.position.set(state.x, state.y, state.z);

    // ---- Position Camera (3rd-Person GTA Chase or 1st-Person) ---------------
    const bob = (spd > 0.3 && state.grounded) ? Math.sin(state.stride * 2) * (sprint ? 0.07 : 0.04) : 0;
    const camDist = state.firstPerson ? 0 : 4.2;
    const cp = Math.cos(state.pitch), sp = Math.sin(state.pitch);
    const camX = state.x - fwdX * camDist * cp;
    const camZ = state.z - fwdZ * camDist * cp;
    const camY = Math.max(city.heightAt(camX, camZ) + 0.6, state.y + (state.firstPerson ? 1.68 : 2.15) + bob - sp * camDist);

    const lookX = state.x + fwdX * 12 * cp;
    const lookY = state.y + 1.55 + sp * 12;
    const lookZ = state.z + fwdZ * 12 * cp;

    // Apply subtle camera shake in city metres
    const sx = shake > 0.01 ? (Math.random() - 0.5) * shake * 0.35 : 0;
    const sy = shake > 0.01 ? (Math.random() - 0.5) * shake * 0.35 : 0;

    city.toWorld(_tmp.set(camX + sx, camY + sy, camZ), _worldPos);
    city.toWorld(_tmp.set(lookX, lookY, lookZ), _lookWorld);
    city.toWorld(_tmp.set(state.x, state.y, state.z), controls.target);
    _up.copy(_worldPos).normalize();

    app.camera.position.copy(_worldPos);
    app.camera.up.copy(_up);
    app.camera.lookAt(_lookWorld);
    app.camera.near = 0.0002;
    app.camera.far = 4e5;
    app.camera.updateProjectionMatrix();
    app.camera.updateMatrixWorld(true);

    // Keep controls.cur synced so city LOD, weather, and labels follow the player
    const ll = vec3ToLL(controls.target);
    controls.cur.lat = controls.goal.lat = ll.lat;
    controls.cur.lon = controls.goal.lon = ll.lon;
    controls.cur.heading = controls.goal.heading = -state.yaw;
    controls.cur.dist = controls.goal.dist = 0.015;
    controls.altKm = Math.max(0.002, (camY - groundY) * 0.001);
  });

  app.gtaWalk = {
    get active() { return state.active; },
    toggle: () => setActive(!state.active),
    setActive,
  };
}
