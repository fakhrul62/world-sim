// The player's body: one skinned human (public/models/player.glb, see player.LICENSE.txt) whose
// motion-captured idle / walk / run / sprint cycles are blended by ground speed and kept in step.
//
// Precision: world units are km from the Earth's centre and bone matrices are Float32, so bones placed in
// the world would jitter by half a metre. The skeleton therefore lives on a detached root at the
// origin, in metres; only the mesh is placed in the city, through the CPU-side model-view matrix.
import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const URL = '/models/player.glb';
const AIR_IN = 14, LAND_TIME = 0.5;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const ease = (dt, k) => 1 - Math.exp(-dt * k);

/** GLB materials rebuilt as node materials, so nothing depends on the WebGL shader path. */
function nodeMaterial(m) {
  const n = new THREE.MeshStandardNodeMaterial({
    name: m.name, map: m.map, normalMap: m.normalMap, roughnessMap: m.roughnessMap, roughness: m.roughness, metalness: 0,
    alphaTest: m.alphaTest, side: m.side,
  });
  if (m.normalMap) n.normalScale.copy(m.normalScale);
  for (const t of [m.map, m.normalMap, m.roughnessMap]) if (t) t.anisotropy = 8;
  return n;
}

export class Character {
  constructor() {
    this.object = new THREE.Group();           // goes into the city group (metres)
    this.object.rotation.order = 'YXZ';
    this.object.visible = false;
    this.rig = new THREE.Group();              // bones only, never added to the scene
    this.loaded = false;
    this.phase = 0; this.idleT = 0; this.air = 0; this.airT = 0; this.landT = LAND_TIME; this.landK = 0;
    this.speed = 0; this.lean = 0; this.pitch = 0; this.head = 0;
    this.w = {};
    this.ready = this._load();
  }

  async _load() {
    const gltf = await new GLTFLoader().loadAsync(URL);
    const skins = [];
    gltf.scene.traverse((o) => { if (o.isSkinnedMesh) skins.push(o); });
    const skeleton = skins[0].skeleton;
    let root = skeleton.bones[0];
    while (root.parent && root.parent !== gltf.scene) root = root.parent;
    this.rig.add(root);
    for (const s of skins) {
      const mesh = new THREE.SkinnedMesh(s.geometry, nodeMaterial(s.material));
      mesh.bindMode = THREE.DetachedBindMode;
      mesh.bind(skeleton, new THREE.Matrix4());
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.frustumCulled = false;               // its bounds follow the bones, which are elsewhere
      this.object.add(mesh);
      s.material.dispose();
    }
    this.mixer = new THREE.AnimationMixer(this.rig);
    this.clips = {};
    for (const clip of gltf.animations) {
      const action = this.mixer.clipAction(clip);
      action.play();
      action.setEffectiveWeight(0);
      this.clips[clip.name] = { action, d: clip.duration };
    }
    // ground speed each cycle was recorded at (m/s), and the distance covered per cycle
    this.gaits = ['idle', 'walk', 'run', 'sprint'].map((name) => { const c = this.clips[name], v = GAIT[name]; return { name, v, stride: v * c.d }; });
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
    this.idleT += dt;
    this.airT = s.grounded || s.seated ? 0 : this.airT + dt;
    // a kerb or a bump is not a jump
    const flying = !s.grounded && !s.seated && this.airT > (s.jumped ? 0 : 0.12);
    this.air += ((flying ? 1 : 0) - this.air) * ease(dt, AIR_IN);
    this.landT = Math.min(LAND_TIME, this.landT + dt);

    // lean into turns and into acceleration
    const run = s.grounded && !s.seated ? clamp(this.speed / 6, 0, 1) : 0;
    this.lean += (clamp(-turn * this.speed * 0.012, -0.22, 0.22) * run - this.lean) * ease(dt, 8);
    this.pitch += (clamp((s.accel || 0) * 0.008, -0.1, 0.12) * run - this.pitch) * ease(dt, 6);
    this.object.rotation.set(this.pitch, s.head, this.lean);
    if (this.loaded && this.object.visible) this._pose(dt, s);
  }

  _pose(dt = 0, s = {}) {
    const w = this.w, G = this.gaits, C = this.clips;
    for (const k in C) w[k] = 0;
    if (s.seated) w.sit = 1;
    else {
      // locomotion: the two gaits around the current speed, sharing one stride phase
      const v = Math.min(this.speed, G[G.length - 1].v);
      let i = 0;
      while (i < G.length - 2 && v > G[i + 1].v) i++;
      const k = clamp((v - G[i].v) / (G[i + 1].v - G[i].v), 0, 1);
      const stride = i === 0 ? G[1].stride : G[i].stride + (G[i + 1].stride - G[i].stride) * k;
      this.phase = (this.phase + (dt * this.speed) / stride) % 1;
      // soft knees on touchdown; hardly noticeable when running on
      const l = this.landT < LAND_TIME ? (1 - this.landT / LAND_TIME) ** 0.5 * (0.35 + 0.65 * this.landK) * (1 - 0.65 * clamp(this.speed / 4, 0, 1)) : 0;
      const ground = (1 - this.air) * (1 - l);
      w[G[i].name] += (1 - k) * ground; w[G[i + 1].name] += k * ground;
      w.land = (1 - this.air) * l;
      w.jump = this.air;
    }
    for (const k in C) {
      const { action, d } = C[k];
      action.setEffectiveWeight(w[k]);
      action.time = k === 'idle' ? this.idleT % d : k === 'jump' ? Math.min(d - 1e-3, this.airT) : k === 'land' ? Math.min(d - 1e-3, this.landT) : k === 'sit' ? 0 : this.phase * d;
    }
    this.mixer.update(0);
    this.rig.updateMatrixWorld(true);
  }
}
// ground speeds of the recorded cycles, measured from their root motion
const GAIT = { idle: 0, walk: 1.01, run: 2.88, sprint: 5.84 };
