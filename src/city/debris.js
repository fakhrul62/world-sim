// Flying wreckage: roof panels, tin sheets, rubble, branches, glass, planks, signs, car parts.
// Each kind has its own weight: light sheets ride the wind, get sucked up in the updraft of an
// eyewall or a funnel and rain down downstream; heavy chunks drop and roll. Pieces that come to
// rest stay as litter (on the ground or on a roof) and cost nothing until violent wind lifts them
// again. Collapsing buildings also raise a short-lived dust cloud.
import * as THREE from 'three/webgpu';
import {
  texture, uv, vec3, vec4, float, uniform, instancedBufferAttribute, positionGeometry, fract, step, mix, smoothstep, length, cameraPosition, modelWorldMatrix,
} from 'three/tsl';

export const DEBRIS_KINDS = ['roof', 'tin', 'rubble', 'leaf', 'car', 'glass', 'plank', 'sign', 'wreck'];
const ID = {};
DEBRIS_KINDS.forEach((k, i) => { ID[k] = i; });
const ROOF = 0, TIN = 1, RUBBLE = 2, LEAF = 3, CAR = 4, GLASS = 5, PLANK = 6, SIGN = 7, WRECK = 8;

//               roof   tin    rubble leaf  car    glass plank  sign   wreck
const DRAG    = [0.030, 0.060, 0.004, 0.20, 0.010, 0.05, 0.018, 0.030, 0.0015];  // 1/m: grip of the air (terminal fall speed = sqrt(g / drag))
const FLUTTER = [0.45,  0.85,  0,     0.5,  0.1,   0.2,  0.12,  0.4,   0];       // lift a tumbling flat piece gets from the wind
const BOUNCE  = [0.15,  0.2,   0.3,   0.02, 0.25,  0,    0.25,  0.2,   0.1];
const RELIFT  = [34,    26,    85,    17,   58,    1e3,  42,    38,    1e3];     // wind (m/s) that picks a resting piece up again
const FLAT    = [1,     1,     0,     1,    0,     1,    1,     1,     0];       // lies flat once it has come to rest
const LOUD    = [1,     1,     0,     0,    1,     0,    0,     1,     1];       // bangs when it lands hard
const WIND0   = [0.35,  0.45,  0.1,   0.5,  0.2,   0.1,  0.3,   0.4,   0];       // share of the wind speed it starts with
const KICK    = [8,     10,    6,     6,    10,    8,    8,     8,     0];       // random sideways launch speed (m/s, full width)
const UP0     = [2,     3,     0,     1,    2,     -1,   2,     2,     0];       // launch speed upwards: UP0 + random * UP1
const UP1     = [7,     8,     5,     4,    5,     3,    6,     6,     0];

const FREE = 0, FLY = 1, REST = 2;
const UNKNOWN = -1e9;                 // "floor not looked up yet"
const NONE = [];

function dustTexture() {
  const S = 64, c = document.createElement('canvas'); c.width = c.height = S;
  const g = c.getContext('2d');
  for (let i = 0; i < 22; i++) {
    const a = Math.random() * 6.28, r = Math.random() * 13, rad = 8 + Math.random() * 13;
    const x = S / 2 + Math.cos(a) * r, y = S / 2 + Math.sin(a) * r * 0.85;
    const grd = g.createRadialGradient(x, y, 0, x, y, rad);
    grd.addColorStop(0, 'rgba(255,255,255,0.3)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, S, S);
  }
  return new THREE.CanvasTexture(c);
}

export class Debris {
  constructor(city) {
    this.city = city;
    const q = city.app.quality.tier;
    const N = this.cap = q === 'low' ? 900 : q === 'medium' ? 2200 : q === 'high' ? 3600 : 5000;
    this.flyCap = q === 'low' ? 700 : q === 'medium' ? 1500 : q === 'high' ? 2600 : 3600;   // above this, new bursts are thinned out
    this.p = new Float32Array(N * 3); this.v = new Float32Array(N * 3); this.s = new Float32Array(N * 3);
    this.axis = new Float32Array(N * 3); this.ang = new Float32Array(N); this.spin = new Float32Array(N);
    this.air = new Float32Array(N * 3);          // cached air velocity at the piece (x, up, z)
    this.floor = new Float32Array(N);            // cached height of whatever is under the piece
    this.life = new Float32Array(N);             // seconds left (0 = stays for good)
    this.airtime = new Float32Array(N);          // seconds since it last lay still
    this.kind = new Uint8Array(N); this.state = new Uint8Array(N);
    this.onRoof = new Uint8Array(N);             // resting on a building (checked now and then: roofs sink)
    this.next = 0;
    this.flying = 0;
    this.resting = 0;
    this._par = 0; this._sweep = 0; this._full = 0; this._lo = N; this._hi = -1; this._plo = N; this._phi = -1;
    this._thud = 0; this._fullNow = false; this._seed = 12345;
    this._w = { x: 0, z: 0 };
    this._c = new THREE.Color();

    // one instanced box for every piece; `look` marks corrugated sheets, which get dark ribs + metallic specular glint
    this.lookAttr = new THREE.InstancedBufferAttribute(new Float32Array(N), 1);
    const mat = new THREE.MeshPhongNodeMaterial();
    const ribbed = instancedBufferAttribute(this.lookAttr, 'float');
    // (positionGeometry = the box vertex itself; positionLocal already includes the instance matrix)
    mat.colorNode = vec3(1.0).mul(mix(float(1.0), step(0.5, fract(positionGeometry.x.mul(7.0).add(0.25))).mul(0.32).add(0.68), ribbed));
    mat.specularNode = mix(vec3(0.18), vec3(0.65), ribbed);
    mat.shininessNode = mix(float(18.0), float(72.0), ribbed);
    this.mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), mat, N);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.instanceMatrix.array.fill(0);
    this.mesh.setColorAt(0, new THREE.Color(1, 1, 1));
    this.mesh.frustumCulled = false;
    this.mesh.count = N;
    city.group.add(this.mesh);

    // dust: a handful of soft sprites, kept few and small (blending big sprites is costly)
    const D = this.dustCap = q === 'low' ? 10 : q === 'medium' ? 18 : 28;
    this.dustPerCollapse = q === 'low' ? 2 : q === 'medium' ? 3 : 4;
    this.dPos = new Float32Array(D * 3); this.dInfo = new Float32Array(D * 4);      // info: size, alpha, shade, rotation
    this.dAge = new Float32Array(D); this.dLife = new Float32Array(D); this.dSize = new Float32Array(D);
    this.nDust = 0;
    this.dPosAttr = new THREE.InstancedBufferAttribute(this.dPos, 3).setUsage(THREE.DynamicDrawUsage);
    this.dInfoAttr = new THREE.InstancedBufferAttribute(this.dInfo, 4).setUsage(THREE.DynamicDrawUsage);
    this.uDust = uniform(new THREE.Color(0.6, 0.56, 0.5));
    this.dustTex = dustTexture();
    const dm = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, fog: false });
    const info = instancedBufferAttribute(this.dInfoAttr, 'vec4');
    dm.positionNode = instancedBufferAttribute(this.dPosAttr, 'vec3');
    // a cloud right in front of the lens would fill the screen: let it thin out and shrink instead
    const camDist = length(cameraPosition.sub(modelWorldMatrix.mul(vec4(dm.positionNode, 1.0)).xyz)).mul(1000.0);
    const nearFade = smoothstep(30.0, 110.0, camDist);
    dm.scaleNode = info.x.mul(nearFade.mul(0.6).add(0.4));
    dm.rotationNode = info.w;
    dm.colorNode = vec4(this.uDust.mul(info.z), 1.0);
    dm.opacityNode = texture(this.dustTex, uv()).a.mul(info.y).mul(nearFade);
    this.dustMesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), dm, D);
    this.dustMesh.frustumCulled = false;
    this.dustMesh.renderOrder = 31;
    this.dustMesh.count = 0;
    this.dustMesh.visible = false;
    city.group.add(this.dustMesh);

    city.on('collapse', (d) => { if (d?.building) this.collapse(d.building); });
    city.on('height', (d) => { if (d?.building) this.wake(d.building); });
    city.on('repair', (d) => { if (d?.building) this.clearOn(d.building); });
    city.on('reset', () => this.clear());
  }

  /**
   * Throw `n` pieces from around a point.
   * `kind`: 'roof' | 'tin' | 'rubble' | 'leaf' | 'car' | 'glass' | 'plank' | 'sign' | 'wreck'.
   */
  spawn(x, y, z, n, kind = 'roof', spread = 6, color = null) {
    n = Math.round(n) || 0;
    if (n <= 0 || !Number.isFinite(x + y + z)) return;
    const k = ID[kind] ?? RUBBLE;
    if (this.flying > this.flyCap && k !== WRECK) {
      if (this.flying > this.flyCap * 1.15) return;
      n = Math.max(1, Math.round(n * 0.3));
    }
    const w = this._wind(x, z);
    const { p, v, s, air, axis, cap } = this, c = this._c, look = this.lookAttr.array, r = Math.random;
    for (let j = 0; j < n; j++) {
      // reuse the oldest slot when full, preferring pieces already lying on the ground
      let i = this.next;
      for (let t = 0; t < 8 && this.state[i] === FLY; t++) i = i + 1 === cap ? 0 : i + 1;
      this.next = i + 1 === cap ? 0 : i + 1;
      if (this.state[i] === REST) this.resting--;
      const ix = i * 3;
      p[ix] = x + (r() - 0.5) * spread; p[ix + 1] = y + r() * 2; p[ix + 2] = z + (r() - 0.5) * spread;
      v[ix] = w.x * WIND0[k] + (r() - 0.5) * KICK[k]; v[ix + 1] = UP0[k] + r() * UP1[k]; v[ix + 2] = w.z * WIND0[k] + (r() - 0.5) * KICK[k];
      air[ix] = w.x; air[ix + 1] = 0; air[ix + 2] = w.z;
      let sx, sy, sz, ribs = 0;
      switch (k) {
        case ROOF: sx = 1.2 + r() * 2.6; sy = 0.08; sz = 0.8 + r() * 1.8; c.setHSL(0.03 + r() * 0.07, 0.18 + r() * 0.25, 0.28 + r() * 0.3); break;
        case TIN: {
          sx = 1.8 + r() * 1.4; sy = 0.05; sz = 0.8 + r() * 0.4; ribs = 1;
          const t = 0.8 + r() * 0.3;
          if (r() < 0.35) c.setRGB(0.5 * t, 0.33 * t, 0.22 * t); else c.setRGB(0.6 * t, 0.63 * t, 0.66 * t);
          break;
        }
        case LEAF: sx = 0.6 + r(); sy = 0.22; sz = 0.6 + r(); c.setHSL(0.26 + r() * 0.08, 0.5, 0.15 + r() * 0.12); break;
        case CAR: sx = 0.5 + r() * 0.8; sy = 0.12; sz = 0.4 + r() * 0.6; c.setHSL(0, 0, 0.25 + r() * 0.4); break;
        case GLASS: sx = 0.25 + r() * 0.4; sy = 0.03; sz = 0.2 + r() * 0.3; c.setRGB(1.25, 1.45, 1.55); break;      // brighter than white: shards glint
        case PLANK: sx = 1.8 + r() * 2.6; sy = 0.09; sz = 0.18 + r() * 0.14; c.setHSL(0.08 + r() * 0.03, 0.35, 0.3 + r() * 0.2); break;
        case SIGN: sx = 1.2 + r() * 1.8; sy = 0.07; sz = 0.7 + r() * 0.7; if (r() < 0.3) c.setRGB(0.85, 0.85, 0.82); else c.setHSL(r(), 0.65, 0.48); break;
        case WRECK: sx = 1.8; sy = 1.25; sz = 4.2; c.setHSL(0, 0, 0.3 + r() * 0.3); break;
        default: { const g = 0.4 + r(); sx = g; sy = g * (0.4 + r() * 0.6); sz = g * (0.6 + r() * 0.8); c.setHSL(0.07, 0.12, 0.35 + r() * 0.3); }
      }
      if (color && k !== GLASS) { if (color.isColor) c.copy(color); else c.set(color); c.multiplyScalar(0.6 + r() * 0.5); }
      s[ix] = sx; s[ix + 1] = sy; s[ix + 2] = sz;
      look[i] = ribs;
      this.mesh.setColorAt(i, c);
      this.ang[i] = r() * 6.28; this.spin[i] = (r() - 0.5) * (k === RUBBLE || k === WRECK ? 5 : 11);
      const ax = r() - 0.5, ay = r() - 0.5, az = r() - 0.5, al = Math.hypot(ax, ay, az) || 1;
      axis[ix] = ax / al; axis[ix + 1] = ay / al; axis[ix + 2] = az / al;
      this.kind[i] = k;
      this.floor[i] = UNKNOWN;
      this.life[i] = k === GLASS ? 1.5 + r() * 2.5 : 0;
      this.airtime[i] = 0;
      this.state[i] = FLY;
    }
    this.flying += n;
    this.mesh.instanceColor.needsUpdate = true;
    this.lookAttr.needsUpdate = true;
  }

  _wind(x, z) {
    const w = this._w;
    w.x = 0; w.z = 0;
    return this.city.weather?.windAt?.(x, z, w) || w;
  }

  /** A building came down: rubble, splintered timber and a cloud of dust. */
  collapse(b) {
    if (!b) return;
    const t = this.city.time;
    if (b._dustT !== undefined && t - b._dustT < 3 && t >= b._dustT) return;      // announced twice (event + direct call)
    b._dustT = t;
    const sq = Math.sqrt(b.area || 100), base = b.base ?? this.city.heightAt(b.cx, b.cz);
    this.spawn(b.cx, base + 3, b.cz, Math.min(30, 8 + Math.round(sq * 1.2)), 'rubble', sq * 1.2);
    this.spawn(b.cx, base + 4, b.cz, Math.min(6, 2 + Math.round(sq * 0.2)), 'plank', sq);
    const size = Math.min(24, Math.max(10, 8 + sq * 0.8));
    for (let i = 0; i < this.dustPerCollapse; i++) {
      const a = Math.random() * 6.28, d = Math.sqrt(Math.random()) * sq * 0.5;
      this.dust(b.cx + Math.cos(a) * d, base + size * 0.3, b.cz + Math.sin(a) * d, size * (0.8 + Math.random() * 0.4));
    }
  }

  /** One puff of dust (metres across at birth); it swells, drifts with the wind and fades. */
  dust(x, y, z, size = 14) {
    let j = this.nDust;
    if (j >= this.dustCap) {
      // full: replace the puff that is closest to fading out anyway
      j = 0;
      for (let i = 1; i < this.dustCap; i++) if (this.dLife[i] - this.dAge[i] < this.dLife[j] - this.dAge[j]) j = i;
    } else this.nDust++;
    this.dPos[j * 3] = x; this.dPos[j * 3 + 1] = y; this.dPos[j * 3 + 2] = z;
    this.dAge[j] = 0; this.dLife[j] = 5 + Math.random() * 4; this.dSize[j] = Math.min(22, size);
    this.dInfo[j * 4] = this.dSize[j]; this.dInfo[j * 4 + 1] = 0; this.dInfo[j * 4 + 2] = 0.85 + Math.random() * 0.3; this.dInfo[j * 4 + 3] = Math.random() * 6.28;
  }

  /** Litter lying on a roof that just moved: let it fall onto whatever is there now. */
  wake(b) {
    if (!b || this.resting <= 0) return;
    const { p, v, state, cap } = this;
    for (let i = 0; i < cap; i++) {
      if (state[i] !== REST) continue;
      const ix = i * 3;
      if (p[ix] < b.minX || p[ix] > b.maxX || p[ix + 2] < b.minZ || p[ix + 2] > b.maxZ) continue;
      state[i] = FLY; this.floor[i] = UNKNOWN;
      v[ix] = 0; v[ix + 1] = 0; v[ix + 2] = 0;
      this.resting--; this.flying++;
    }
  }

  /** Sweep the wreckage off a building that was rebuilt. */
  clearOn(b) {
    if (!b) return;
    const { p, state, cap } = this, a = this.mesh.instanceMatrix.array;
    for (let i = 0; i < cap; i++) {
      if (state[i] === FREE) continue;
      const ix = i * 3;
      if (p[ix] < b.minX || p[ix] > b.maxX || p[ix + 2] < b.minZ || p[ix + 2] > b.maxZ) continue;
      if (state[i] === REST) this.resting--;
      state[i] = FREE;
      a.fill(0, i * 16, i * 16 + 16);
      if (i < this._lo) this._lo = i;
      if (i > this._hi) this._hi = i;
    }
  }

  update(dt, simDt) {
    this._updateDust(dt, simDt);
    const im = this.mesh.instanceMatrix;
    this._fullNow = this._full > 0;
    if (this._fullNow) { this._full--; im.clearUpdateRanges(); im.needsUpdate = true; this._plo = this.cap; this._phi = -1; }
    this._thud -= dt;
    if (simDt <= 0) return;
    const city = this.city, weather = city.weather;
    if (!weather?.windAt) return;
    const maxWind = Math.max(weather.peakWind || 0, city.cyclones?.stats?.maxWind || 0);
    if (this.flying > 0 || this._hi >= this._lo) this._fly(Math.min(simDt, 0.08), weather);
    if (this.resting > 0) this._sweepLitter(weather, maxWind);
  }

  _fly(h, weather) {
    const city = this.city, { p, v, s, air, floor, state, kind, ang, spin, life, axis, cap } = this;
    const a = this.mesh.instanceMatrix.array, W = this._w;
    const B = city.buildings?.at ? city.buildings : null, maxTop = (B?.maxTop ?? 1e9) + 3;
    const storms = weather.cyclones || NONE, ns = storms.length;
    const lim = city.half * 1.3, fx = city.focus.x, fz = city.focus.z;
    const par = this._par = (this._par + 1) & 3;
    // away from the view nothing keeps tumbling: pieces there lie down at the first touch
    const lodR = Math.min(900, Math.max(500, (city.viewDist || 500) * 1.5)), lod2 = lodR * lodR;
    const airtime = this.airtime;
    let lo = this._lo, hi = this._hi, flying = 0, seed = this._seed;
    for (let i = 0; i < cap; i++) {
      if (state[i] !== FLY) continue;
      const ix = i * 3, k = kind[i];
      let x = p[ix], y = p[ix + 1], z = p[ix + 2];

      // air and ground under the piece are looked up every fourth frame
      if ((i & 3) === par || floor[i] === UNKNOWN) {
        W.x = 0; W.z = 0;
        const wv = weather.windAt(x, z, W) || W;
        const g = city.heightAt(x, z);
        let up = 0;
        for (let q = 0; q < ns; q++) { const c = storms[q]; if (c.liftAt) up += c.liftAt(x, z, y - g); }
        air[ix] = wv.x; air[ix + 1] = up; air[ix + 2] = wv.z;
        let f = g;
        if (B && y < maxTop) {
          const b = B.at(x, z);
          if (b) {
            if (y > b.top - 2.5) f = b.top;                                    // will land on the roof
            else if (b.state !== 'destroyed') {                                // flew into a wall: drop along it
              x -= v[ix] * h * 2; z -= v[ix + 2] * h * 2;
              v[ix] *= -0.2; v[ix + 2] *= -0.2;
            }
          }
        }
        floor[i] = f;
      }

      // drag towards the moving air (quadratic, limited so a big time step stays stable)
      const kd = DRAG[k];
      const rx = air[ix] - v[ix], ry = air[ix + 1] - v[ix + 1], rz = air[ix + 2] - v[ix + 2];
      const rel = Math.sqrt(rx * rx + ry * ry + rz * rz);
      let f = kd * rel * h;
      if (f > 0.85) f = 0.85;
      let vx = v[ix] + rx * f, vy = v[ix + 1] + ry * f, vz = v[ix + 2] + rz * f;
      // gravity, plus the lift a tumbling sheet catches: it flutters, stalls and sails on
      let ay = -9.81;
      const fl = FLUTTER[k];
      if (fl > 0) {
        let lift = kd * (rx * rx + rz * rz) * fl * (0.25 + 0.75 * Math.sin(ang[i]));
        if (lift > 26) lift = 26; else if (lift < -26) lift = -26;
        ay += lift;
      }
      vy += ay * h;
      // turbulence (a small inline generator: three Math.random() calls per piece add up)
      const tb = (rel * f * 0.15) / 8388608;
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0; vx += (seed >> 8) * tb;
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0; vy += (seed >> 8) * tb;
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0; vz += (seed >> 8) * tb;
      airtime[i] += h;
      x += vx * h; y += vy * h; z += vz * h;
      ang[i] += spin[i] * h * (0.25 + Math.min(2.5, rel * 0.07));

      let gone = false;
      if (life[i] > 0) { life[i] -= h; if (life[i] <= 0) gone = true; }
      if (x > lim || x < -lim || z > lim || z < -lim || y > 1600) gone = true;

      const fy = floor[i] + s[ix + 1] * 0.5 + 0.06;
      if (!gone && y < fy) {
        y = fy;
        const hit = -vy, ws2 = air[ix] * air[ix] + air[ix + 2] * air[ix + 2], rl = RELIFT[k];
        const d2 = (x - fx) * (x - fx) + (z - fz) * (z - fz);
        if (k === GLASS) gone = true;                                          // shatters to nothing
        // comes to rest when the wind cannot carry it, when it snags on something, or when it has flown long enough
        else if (d2 > lod2 || (ws2 < rl * rl * 0.55 && hit * BOUNCE[k] < 1.6) || (ws2 < rl * rl * 2.6 && (airtime[i] > 22 || Math.random() < 0.12))) {
          state[i] = REST;
          this.resting++;
          this.onRoof[i] = floor[i] > city.heightAt(x, z) + 0.5 ? 1 : 0;
          if (FLAT[k]) { axis[ix] = 0; axis[ix + 1] = 1; axis[ix + 2] = 0; }
        } else {
          // bounce, skid and roll on
          if (LOUD[k] && hit > 9 && this._thud <= 0 && d2 < 122500) {
            this._thud = 0.45;
            city.emit('sfx', { kind: 'crash', x, z, gain: Math.min(0.65, 0.15 + hit * 0.015) });
            this.dust(x, y + 1.2, z, k === WRECK ? 14 : 7);
          }
          vy = (hit > 0 ? hit * BOUNCE[k] : 0) + (ws2 > rl * rl ? Math.random() * 4 : 0);
          vx *= 0.6; vz *= 0.6;
        }
      }

      if (i < lo) lo = i;
      if (i > hi) hi = i;
      if (gone) { state[i] = FREE; a.fill(0, i * 16, i * 16 + 16); continue; }
      p[ix] = x; p[ix + 1] = y; p[ix + 2] = z;
      v[ix] = vx; v[ix + 1] = vy; v[ix + 2] = vz;
      if (state[i] === FLY) flying++;

      // instance matrix = translate * rotate(axis, angle) * scale, written straight into the buffer
      const hs = Math.sin(ang[i] * 0.5), qx = axis[ix] * hs, qy = axis[ix + 1] * hs, qz = axis[ix + 2] * hs, qw = Math.cos(ang[i] * 0.5);
      const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
      const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2, wx = qw * x2, wy = qw * y2, wz = qw * z2;
      const sx = s[ix], sy = s[ix + 1], sz = s[ix + 2], o = i * 16;
      a[o] = (1 - (yy + zz)) * sx; a[o + 1] = (xy + wz) * sx; a[o + 2] = (xz - wy) * sx; a[o + 3] = 0;
      a[o + 4] = (xy - wz) * sy; a[o + 5] = (1 - (xx + zz)) * sy; a[o + 6] = (yz + wx) * sy; a[o + 7] = 0;
      a[o + 8] = (xz + wy) * sz; a[o + 9] = (yz - wx) * sz; a[o + 10] = (1 - (xx + yy)) * sz; a[o + 11] = 0;
      a[o + 12] = x; a[o + 13] = y; a[o + 14] = z; a[o + 15] = 1;
    }
    this.flying = flying;
    this._seed = seed;

    // upload only the slots that changed (this frame and the one before, in case a frame was not drawn)
    const im = this.mesh.instanceMatrix;
    const from = Math.min(lo, this._plo), to = Math.max(hi, this._phi);
    if (to >= from && !this._fullNow) {
      im.clearUpdateRanges();
      im.addUpdateRange(from * 16, (to - from + 1) * 16);
      im.needsUpdate = true;
    }
    this._plo = lo; this._phi = hi;
    this._lo = cap; this._hi = -1;
  }

  /**
   * A slice of the pool is looked at each frame (the whole of it about once a second): litter on a
   * roof that has sunk or gone drops again, and violent wind picks pieces back up.
   */
  _sweepLitter(weather, maxWind) {
    const { p, v, state, kind, cap } = this, city = this.city, B = city.buildings, windy = maxWind > 17;
    const fx = city.focus.x, fz = city.focus.z, lodR = Math.min(900, Math.max(500, (city.viewDist || 500) * 1.5)), lod2 = lodR * lodR;
    let j = this._sweep;
    for (let n = Math.max(8, cap >> 6); n > 0; n--, j = j + 1 === cap ? 0 : j + 1) {
      if (state[j] !== REST) continue;
      const ix = j * 3;
      if (this.onRoof[j] && B?.at) {
        const b = B.at(p[ix], p[ix + 2]);
        if (!b || b.top < this.floor[j] - 0.3) {
          state[j] = FLY; this.resting--; this.flying++;
          this.floor[j] = UNKNOWN;
          v[ix] = 0; v[ix + 1] = 0; v[ix + 2] = 0;
          continue;
        }
      }
      if (!windy) continue;
      const rl = RELIFT[kind[j]];
      if (rl > maxWind * 1.3) continue;
      if (this.flying > this.flyCap || Math.random() < 0.8 || (p[ix] - fx) * (p[ix] - fx) + (p[ix + 2] - fz) * (p[ix + 2] - fz) > lod2) continue;
      if (weather.windSpeedAt(p[ix], p[ix + 2]) < rl) continue;
      state[j] = FLY; this.resting--; this.flying++;
      this.airtime[j] = 0;
      this.floor[j] = UNKNOWN;
      v[ix] = 0; v[ix + 1] = 3 + Math.random() * 5; v[ix + 2] = 0;
      this.spin[j] = (Math.random() - 0.5) * 11;
      const ax = Math.random() - 0.5, ay = Math.random() - 0.5, az = Math.random() - 0.5, al = Math.hypot(ax, ay, az) || 1;
      this.axis[ix] = ax / al; this.axis[ix + 1] = ay / al; this.axis[ix + 2] = az / al;
    }
    this._sweep = j;
  }

  _updateDust(dt, simDt) {
    let n = this.nDust;
    if (n === 0) { if (this.dustMesh.visible) { this.dustMesh.visible = false; this.dustMesh.count = 0; } return; }
    const city = this.city, pos = this.dPos, info = this.dInfo, age = this.dAge, lifeA = this.dLife;
    for (let j = 0; j < n; j++) {
      age[j] += simDt;
      if (age[j] >= lifeA[j]) {
        // swap the last puff into this slot
        n--;
        if (j < n) {
          pos[j * 3] = pos[n * 3]; pos[j * 3 + 1] = pos[n * 3 + 1]; pos[j * 3 + 2] = pos[n * 3 + 2];
          info[j * 4 + 2] = info[n * 4 + 2]; info[j * 4 + 3] = info[n * 4 + 3];
          age[j] = age[n]; lifeA[j] = lifeA[n]; this.dSize[j] = this.dSize[n];
          j--;
        }
        continue;
      }
      if (simDt > 0) {
        const wv = this._wind(pos[j * 3], pos[j * 3 + 2]);
        pos[j * 3] += wv.x * 0.45 * simDt; pos[j * 3 + 2] += wv.z * 0.45 * simDt;
        pos[j * 3 + 1] += 1.4 * simDt;
      }
      const t = age[j] / lifeA[j];
      info[j * 4] = this.dSize[j] * (1 + 0.55 * (1 - (1 - t) * (1 - t)));                 // billows out fast, then slowly
      info[j * 4 + 1] = 0.55 * Math.min(1, age[j] / 0.35) * (1 - t) * (1 - t * 0.5);
    }
    this.nDust = n;
    const L = 0.14 + 0.86 * (city.day ?? 1);
    this.uDust.value.setRGB(0.6 * L, 0.56 * L, 0.5 * L);
    this.dustMesh.count = n;
    this.dustMesh.visible = n > 0;
    this.dPosAttr.needsUpdate = true;
    this.dInfoAttr.needsUpdate = true;
  }

  clear() {
    this.state.fill(FREE);
    this.mesh.instanceMatrix.array.fill(0);
    this._full = 2;                       // whole buffer goes to the GPU (twice, in case a frame is skipped)
    this._lo = this.cap; this._hi = -1; this._plo = this.cap; this._phi = -1;
    this.flying = 0;
    this.resting = 0;
    this.nDust = 0;
  }

  dispose() { this.dustTex.dispose(); }
}
