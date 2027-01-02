// The player's body, written entirely in code: sculpted by body.js, rigged here and moved by a procedural gait.
// The feet lead: each one follows a stance-and-swing path that matches the ground speed, so it stays planted
// where it lands. Hips, knees and ankles are solved from that, and the spine, arms and head answer to it.
//
// Precision: world units are km from the Earth's centre and bone matrices are Float32, so bones placed in
// the world would jitter by half a metre. The skeleton therefore lives on a detached root at the
// origin, in metres; only the mesh is placed in the city, through the CPU-side model-view matrix.
import * as THREE from 'three/webgpu';
import { abs, attribute, dot, float, mix as tmix, normalView, normalGeometry, positionGeometry, positionView, positionViewDirection, pow, sin as tsin, smoothstep as tstep, step as tif, texture, vec2, vec3, normalize } from 'three/tsl';
import { smoothNoise } from '../city/lib/textures.js';
import { ARM_ANGLE, BONES, PARTS } from './body.js';

const LAND_TIME = 0.5, TAU = Math.PI * 2;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const mix = (a, b, k) => a + (b - a) * k;
const sstep = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const ease = (dt, k) => 1 - Math.exp(-dt * k);
/** Piecewise-linear table [[x, y], ...]. */
const table = (rows) => (x) => {
  let i = 0;
  while (i < rows.length - 2 && x > rows[i + 1][0]) i++;
  return mix(rows[i][1], rows[i + 1][1], clamp((x - rows[i][0]) / (rows[i + 1][0] - rows[i][0]), 0, 1));
};

// what a stride looks like at a given speed (m/s)
const STRIDE = table([[0.2, 0.7], [1.4, 1.42], [3.1, 2.3], [6.6, 3.8]]);        // metres per full cycle (two steps)
const STANCE = table([[0.2, 0.68], [1.4, 0.61], [2.2, 0.5], [3.1, 0.38], [6.6, 0.24]]);   // share of the cycle a foot is on the ground
const LIFT = table([[0.2, 0.05], [1.4, 0.085], [3.1, 0.24], [6.6, 0.42]]);      // how high the heel swings
const CROUCH = table([[0, 0.006], [1.4, 0.03], [3.1, 0.065], [6.6, 0.095]]);    // hips below standing height
const BOUNCE = table([[0, 0], [1.4, 0.018], [2.2, 0.01], [3.1, -0.032], [6.6, -0.036]]);  // walking vaults over the leg, running sinks into it
const LEAN = table([[0, 0], [1.4, 0.035], [3.1, 0.13], [6.6, 0.27]]);
const SWING = table([[0, 0], [1.4, 0.4], [3.1, 0.62], [6.6, 1.0]]);             // arms, radians
const ELBOW = table([[0, 0.2], [1.4, 0.32], [3.1, 1.35], [6.6, 1.6]]);

// ---- materials: painted vertices plus weave, pores and strands worked out in the shader ------------------

function material(kind) {
  const m = new THREE.MeshStandardNodeMaterial({ name: 'player-' + kind, metalness: 0 });
  const p = positionGeometry, n = abs(normalGeometry), dist = positionView.length().mul(1000.0);           // metres (the world is in km)
  const close = tstep(0.7, 2.2, dist).oneMinus(), col = attribute('color', 'vec3');
  // flat coordinates on whichever side of the body the point faces
  const q = tmix(vec2(p.z, p.y), p.xy, tif(n.x, n.z));
  const grain = texture(smoothNoise(), q.mul(5.0)), fine = texture(smoothNoise(), q.mul(21.0));
  const facing = dot(normalView, positionViewDirection).clamp(0.0, 1.0), rim = pow(facing.oneMinus(), 3.0);
  const rough = (k) => normalize(normalView.add(fine.rgb.sub(0.5).mul(k)).add(grain.brg.sub(0.5).mul(k * 0.7)));

  if (kind === 'skin') {
    // light that has been through the skin comes back red at the edges
    m.colorNode = col.mul(grain.b.mul(0.22).add(0.89)).mul(tmix(vec3(1.0), vec3(1.16, 0.96, 0.9), rim));
    m.roughnessNode = fine.b.mul(0.22).add(0.42);
    m.normalNode = rough(0.16);
  } else if (kind === 'hair') {
    const strand = texture(smoothNoise(), vec2(p.x.mul(34.0).add(p.z.mul(6.0)), p.z.mul(2.2).add(p.y.mul(3.0))));
    m.colorNode = col.mul(strand.b.mul(1.5).add(0.3));
    m.roughnessNode = strand.b.mul(0.3).add(0.58);
    m.normalNode = normalize(normalView.add(strand.rgb.sub(0.5).mul(0.75)));
  } else if (kind === 'eye') {
    m.colorNode = col; m.roughness = 0.08;
  } else if (kind === 'shoe') {
    m.colorNode = col.mul(grain.g.mul(0.3).add(0.85)); m.roughnessNode = fine.g.mul(0.3).add(0.5);
    m.normalNode = rough(0.1);
  } else {
    // denim is a diagonal twill with pale weft; the jacket is a heavier cotton twill
    const denim = kind === 'denim', w = denim ? 4200.0 : 3400.0;
    const twill = tsin(q.x.add(q.y.mul(denim ? 1.0 : 0.6)).mul(w)).mul(0.5).add(0.5), slub = texture(smoothNoise(), vec2(q.x.mul(46.0), q.y.mul(2.6))).b;
    const weave = tmix(float(1.0), twill.mul(0.34).add(0.83), close);
    m.colorNode = col.mul(weave).mul(grain.g.mul(0.34).add(0.83)).mul(denim ? slub.mul(0.7).add(0.65) : slub.mul(0.24).add(0.88)).add(vec3(0.05).mul(rim));       // lint catches the light
    m.roughnessNode = grain.b.mul(0.12).add(0.84);
    m.normalNode = rough(denim ? 0.2 : 0.26);
  }
  return m;
}

/** Sculpts every part in a few workers and returns material name -> merged geometry. */
function sculptBody() {
  return new Promise((resolve, reject) => {
    const n = clamp((navigator.hardwareConcurrency || 4) - 2, 1, 3), done = new Array(PARTS.length), pool = [];
    let next = 0, left = PARTS.length;
    const stop = () => pool.forEach((w) => w.terminate());
    for (let k = 0; k < n; k++) {
      const w = new Worker(new URL('./bodyWorker.js', import.meta.url), { type: 'module' });
      const feed = () => { if (next < PARTS.length) w.postMessage(next++); };
      w.onmessage = ({ data }) => { done[data.part] = data; feed(); if (--left === 0) { stop(); resolve(merge(done)); } };
      w.onerror = (e) => { stop(); reject(new Error(e.message || 'body worker failed')); };
      pool.push(w); feed();
    }
  });
}
function merge(parts) {
  const out = {};
  for (const kind of new Set(parts.map((p) => p.material))) {
    const list = parts.filter((p) => p.material === kind).map((p) => p.mesh), g = new THREE.BufferGeometry();
    const join = (key, Type) => { const a = new Type(list.reduce((s, m) => s + m[key].length, 0)); let o = 0; for (const m of list) { a.set(m[key], o); o += m[key].length; } return a; };
    g.setAttribute('position', new THREE.BufferAttribute(join('pos', Float32Array), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(join('nor', Float32Array), 3));
    g.setAttribute('color', new THREE.BufferAttribute(join('col', Float32Array), 3));
    g.setAttribute('skinIndex', new THREE.BufferAttribute(join('si', Uint8Array), 4));
    g.setAttribute('skinWeight', new THREE.BufferAttribute(join('sw', Float32Array), 4));
    const idx = join('idx', Uint32Array);
    let o = 0, base = 0;
    for (const m of list) { for (let i = 0; i < m.idx.length; i++) idx[o++] += base; base += m.pos.length / 3; }
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    out[kind] = g;
  }
  return out;
}

// ---- rig -------------------------------------------------------------------------------------------------

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z), Q = () => new THREE.Quaternion();
const X = V(1, 0, 0), Z = V(0, 0, 1);
const _q = Q(), _r = Q(), _inv = Q(), _a = V(), _b = V(), _t = V(), _e = new THREE.Euler();

/** Two bones reaching for a point: fills the directions of both, bending towards `pole`. */
function reach(target, l1, l2, pole, d1, d2) {
  const d = clamp(target.length(), 0.05, (l1 + l2) * 0.9995), dir = _a.copy(target).normalize();
  const c = (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), s = Math.sqrt(Math.max(0, 1 - c * c));
  const out = _b.copy(pole).addScaledVector(dir, -pole.dot(dir)).normalize();
  d1.copy(dir).multiplyScalar(c).addScaledVector(out, s);
  d2.copy(dir).multiplyScalar(d).addScaledVector(d1, -l1).normalize();
}

export class Character {
  constructor() {
    this.object = new THREE.Group();           // goes into the city group (metres)
    this.object.rotation.order = 'YXZ';
    this.object.visible = false;
    this.rig = new THREE.Group();              // bones only, never added to the scene
    this.loaded = false;
    this.phase = 0; this.idleT = 0; this.air = 0; this.airT = 0; this.landT = LAND_TIME; this.landK = 0;
    this.speed = 0; this.lean = 0; this.pitch = 0; this.head = 0; this.turn = 0; this.sit = 0;
    this._buildRig();
    this.ready = this._load();
  }

  _buildRig() {
    const B = (this.b = {}), rest = {};
    this.bones = BONES.map(([name, parent, p]) => {
      const bone = (B[name] = new THREE.Bone());
      bone.name = name; rest[name] = V(...p);
      bone.position.copy(rest[name]);
      if (parent) { bone.position.sub(rest[parent]); B[parent].add(bone); } else this.rig.add(bone);
      return bone;
    });
    this.rig.updateMatrixWorld(true);
    this.skeleton = new THREE.Skeleton(this.bones);
    // lengths and bind directions of the limbs
    const seg = (a, b) => { const v = rest[b].clone().sub(rest[a]), l = v.length(); return { l, d: v.normalize() }; };
    this.legs = ['L', 'R'].map((s, i) => ({
      s: i ? -1 : 1, thigh: B['thigh' + s], shin: B['shin' + s], foot: B['foot' + s], toe: B['toe' + s], hip: rest['thigh' + s].clone().sub(rest.hips), ankle: rest['foot' + s].y,
      up: seg('thigh' + s, 'shin' + s), low: seg('shin' + s, 'foot' + s), at: V(), pitch: 0, bend: 0, out: 0,
    }));
    this.arms = ['L', 'R'].map((s, i) => ({
      s: i ? -1 : 1, clav: B['clav' + s], arm: B['arm' + s], fore: B['fore' + s], hand: B['hand' + s], grip: B['grip' + s],
      up: seg('arm' + s, 'fore' + s), low: seg('fore' + s, 'hand' + s), flex: V(),
    }));
    for (const a of this.arms) a.flex.crossVectors(a.up.d, Z).normalize();      // bending about this axis brings the hand forward
    this.hipY = rest.hips.y;
  }

  async _load() {
    const parts = await sculptBody();
    for (const kind in parts) {
      const mesh = new THREE.SkinnedMesh(parts[kind], material(kind));
      mesh.bindMode = THREE.DetachedBindMode;
      mesh.bind(this.skeleton, new THREE.Matrix4());
      mesh.castShadow = kind !== 'eye'; mesh.receiveShadow = true;
      mesh.frustumCulled = false;               // its bounds follow the bones, which are elsewhere
      this.object.add(mesh);
    }
    this.loaded = true;
    this._pose();
  }

  /** Touchdown with a given fall speed (m/s): deeper knees after a longer drop. */
  land(fall) { this.landT = 0; this.landK = clamp((fall - 1.5) / 5, 0, 1); }

  /**
   * @param s.speed ground speed m/s · s.head heading · s.grounded · s.seated · s.accel forward acceleration m/s²
   */
  update(dt, s) {
    const turn = Math.atan2(Math.sin(s.head - this.head), Math.cos(s.head - this.head)) / Math.max(dt, 1e-3);
    this.head = s.head;
    this.speed += (s.speed - this.speed) * ease(dt, 12);
    this.turn += (clamp(turn, -4, 4) - this.turn) * ease(dt, 7);
    this.idleT += dt;
    this.airT = s.grounded || s.seated ? 0 : this.airT + dt;
    // a kerb or a bump is not a jump
    const flying = !s.grounded && !s.seated && this.airT > (s.jumped ? 0 : 0.12);
    this.air += ((flying ? 1 : 0) - this.air) * ease(dt, 13);
    this.landT = Math.min(LAND_TIME, this.landT + dt);
    this.sit = s.seated ? 1 : 0;
    this.phase = (this.phase + (dt * this.speed) / STRIDE(this.speed)) % 1;

    // lean into turns and into acceleration
    const run = s.grounded && !s.seated ? clamp(this.speed / 6, 0, 1) : 0;
    this.lean += (clamp(-turn * this.speed * 0.012, -0.22, 0.22) * run - this.lean) * ease(dt, 8);
    this.pitch += (clamp((s.accel || 0) * 0.008, -0.1, 0.12) * run - this.pitch) * ease(dt, 6);
    this.object.rotation.set(this.pitch, s.head, this.lean);
    if (this.loaded && this.object.visible) this._pose();
  }

  /** Path of one foot, `f` = its place in the cycle (0 = touchdown): ankle position from below the hip, and its pitch. */
  _step(leg, f, v, go) {
    const stance = STANCE(v), half = (STRIDE(v) * stance) / 2, fast = sstep(1.8, 3.2, v), ahead = mix(0.02, -0.04, fast);
    let z, y = 0, pitch;
    if (f < stance) {
      const u = f / stance;
      z = half * (1 - 2 * u) + ahead;
      // heel first when walking, then flat, then up on the ball of the foot
      const strike = mix(0.36, 0.06, fast) * (1 - sstep(0, 0.2, u)), push = mix(0.72, 0.85, fast) * sstep(0.56, 1, u) ** 1.4;
      pitch = push - strike;
      // rolling lifts the ankle and carries it forward over the ball
      y = Math.sin(push) * 0.125 + (1 - Math.cos(push)) * 0.02 + Math.sin(strike) * 0.055;
      z += (1 - Math.cos(push)) * 0.125 + Math.sin(push) * 0.055;
      leg.bend = push * 0.85;
    } else {
      const u = (f - stance) / (1 - stance), k = u * u * (3 - 2 * u), back = mix(0.72, 0.85, fast), front = mix(0.36, 0.06, fast);
      const z0 = -half + ahead + (1 - Math.cos(back)) * 0.125 + Math.sin(back) * 0.055, y0 = Math.sin(back) * 0.125 + 0.005, y1 = Math.sin(front) * 0.055;
      z = mix(z0, half + ahead, mix(k, u, 0.25));
      y = mix(y0, y1, k) + LIFT(v) * Math.sin(Math.PI * u ** 0.8) ** 1.3;
      pitch = mix(back, -front, sstep(0, 0.85, u)) + Math.sin(Math.PI * u) * mix(0.1, 0.55, fast) * (1 - u);
      leg.bend = (1 - sstep(0, 0.3, u)) * back * 0.85;
    }
    const near = mix(0.1, mix(0.065, 0.045, fast), go);           // feet land closer to the middle the faster one goes
    leg.at.set(leg.s * near, leg.ankle + y * go, z * go);
    leg.pitch = pitch * go; leg.bend *= go; leg.out = mix(0.16, 0.07, go);
  }

  _pose() {
    const { b, legs, arms, air, sit } = this, v = Math.min(this.speed, 7), t = this.idleT;
    const go = sstep(0.05, 0.7, v), still = 1 - go, run = sstep(1.8, 3.4, v), f = this.phase, c = Math.cos(TAU * f), stance = STANCE(v);
    const breath = Math.sin(t * 1.55) * mix(1, 1.8, run), shift = Math.sin(t * 0.46) + 0.35 * Math.sin(t * 0.93 + 1), glance = Math.sin(t * 0.31) * Math.sin(t * 0.17 + 2);

    // ---- legs: where the feet are
    this._step(legs[0], f, v, go);
    this._step(legs[1], (f + 0.5) % 1, v, go);
    if (still > 0) { legs[0].at.z += 0.035 * still; legs[1].at.z -= 0.025 * still; }

    // ---- hips: rise and fall twice per cycle, drift over the standing leg, turn with the stride
    const l = this.landT < LAND_TIME ? Math.sin(Math.PI * (this.landT / LAND_TIME) ** 0.55) * (0.06 + 0.2 * this.landK) * (1 - 0.6 * clamp(v / 5, 0, 1)) : 0;
    const over = Math.cos(TAU * (f - stance / 2));
    let hipY = this.hipY - CROUCH(v) - BOUNCE(v) * Math.cos(2 * TAU * (f - stance / 2) + Math.PI) - l - Math.abs(shift) * 0.006 * still;
    const hipX = over * mix(0.022, 0.012, run) * go + shift * 0.02 * still;
    const yaw = -c * mix(0.11, 0.17, run) * go, roll = over * mix(0.05, 0.035, run) * go + shift * 0.03 * still;
    let lean = LEAN(v) + l * 1.3, hipPitch = lean * 0.55;

    if (air > 0.01) {
      // in the air: knees up, one leg leading, then reaching for the ground
      const fall = sstep(0.25, 0.7, this.airT);
      for (const leg of legs) {
        const lead = leg.s > 0 ? 1 : 0;
        _t.set(leg.s * 0.1, leg.ankle + mix(lead ? 0.34 : 0.2, 0.07, fall), mix(lead ? 0.2 : -0.24, lead ? 0.1 : -0.06, fall));
        leg.at.lerp(_t, air); leg.pitch = mix(leg.pitch, mix(0.55, 0.25, fall), air); leg.bend *= 1 - air;
      }
      lean = mix(lean, 0.16, air); hipPitch = lean * 0.55;
    }
    if (sit) {
      hipY = 0.59 + 0.03; lean = -0.1; hipPitch = -0.16;
      for (const leg of legs) { leg.at.set(leg.s * 0.115, 0.27, leg.s > 0 ? 0.44 : 0.48); leg.pitch = -0.25; leg.bend = 0; leg.out = 0.1; }
    }
    b.hips.position.set(sit ? 0 : hipX, hipY, sit ? 0 : -lean * 0.12 * (1 - air));
    b.hips.quaternion.setFromEuler(_e.set(hipPitch, sit ? 0 : yaw, sit ? 0 : roll, 'YXZ'));

    // ---- spine: the shoulders turn against the hips, the head stays level
    const twist = (sit ? 0 : c * mix(0.16, 0.3, run) * go) - yaw * (sit ? 0 : 1), flat = sit ? 0 : -roll;
    b.spine.quaternion.setFromEuler(_e.set(lean * 0.25 + 0.012 * still, twist * 0.45, flat * 0.55, 'YXZ'));
    b.chest.quaternion.setFromEuler(_e.set(lean * 0.2 - breath * 0.011, twist * 0.55, flat * 0.55, 'YXZ'));
    const chestYaw = sit ? 0 : c * mix(0.16, 0.3, run) * go, look = glance * 0.3 * still * (1 - sit) + clamp(this.turn * 0.09, -0.3, 0.3) * (1 - sit);
    b.neck.quaternion.setFromEuler(_e.set(-lean * 0.4 + 0.03, -chestYaw * 0.5 + look * 0.4, 0, 'YXZ'));
    b.head.quaternion.setFromEuler(_e.set(-lean * 0.5 - 0.02 + breath * 0.006, -chestYaw * 0.5 + look * 0.6, -shift * 0.012 * still, 'YXZ'));

    // ---- legs: solved from hip to ankle in the frame of the hips
    _inv.copy(b.hips.quaternion).invert();
    for (const leg of legs) {
      _t.copy(leg.at).sub(b.hips.position).applyQuaternion(_inv).sub(leg.hip);
      reach(_t, leg.up.l, leg.low.l, V1.set(leg.s * (sit ? 0.16 : 0.07), 0, 1), D1, D2);
      leg.thigh.quaternion.setFromUnitVectors(leg.up.d, D1);
      _q.copy(leg.thigh.quaternion).invert();
      leg.shin.quaternion.setFromUnitVectors(leg.low.d, D2.applyQuaternion(_q));
      // the foot keeps its own angle to the ground whatever the leg does
      _r.copy(b.hips.quaternion).multiply(leg.thigh.quaternion).multiply(leg.shin.quaternion).invert();
      leg.foot.quaternion.copy(_r).multiply(_q.setFromEuler(_e.set(leg.pitch, leg.s * leg.out, 0, 'YXZ')));
      leg.toe.quaternion.setFromAxisAngle(X, -leg.bend);
    }

    // ---- arms: swing against the legs, elbows closing as the pace goes up
    for (const a of arms) {
      const w = -a.s * Math.cos(TAU * f - 0.12), fore = Math.max(0, w), amp = SWING(v) * go;
      let swing = w * amp + mix(0.03, 0.05, run) - (w < 0 ? run * amp * 0.12 : 0), out = mix(0.15, 0.2, run), bend = ELBOW(v) + fore * mix(0.3, 0.35, run) * go + breath * 0.012 * still, inward = mix(0.1, 0.42, run) * (0.4 + fore * 0.6), curl = mix(0.1, 0.85, run);
      if (still) { swing += Math.sin(t * 0.8 + a.s) * 0.012 * still; out += breath * 0.008 * still; }
      if (air > 0.01) { swing = mix(swing, a.s > 0 ? -0.35 : 0.75, air); out = mix(out, 0.62, air); bend = mix(bend, 0.95, air); }
      if (l) { swing += l * 1.6; out += l * 1.2; bend += l * 1.5; }
      if (sit) { swing = 0.72; out = 0.16; bend = 0.92; inward = 0.14; curl = 1.1; }
      // from the A-pose down to the side, then forward, then turned in
      a.arm.quaternion.setFromAxisAngle(X, -swing).multiply(_q.setFromAxisAngle(Z, -a.s * (ARM_ANGLE - out))).multiply(_r.setFromAxisAngle(a.up.d, a.s * inward));
      a.fore.quaternion.setFromAxisAngle(a.flex, bend).multiply(_q.setFromAxisAngle(a.up.d, a.s * (0.25 + run * 0.35)));
      a.hand.quaternion.setFromAxisAngle(a.flex, sit ? -0.25 : 0.08 + w * 0.1 * go);
      a.grip.quaternion.setFromAxisAngle(Z, -a.s * curl);
      a.clav.quaternion.setFromEuler(_e.set(0, a.s * -w * 0.1 * amp, a.s * (breath * 0.01 + l * 0.3 + run * 0.05)));
    }
    this.rig.updateMatrixWorld(true);
  }
}
const V1 = V(), D1 = V(), D2 = V();
