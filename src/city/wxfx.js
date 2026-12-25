// GPU weather effects: rain streaks (a near layer around the camera and far veils around the
// view centre), splashes on the ground and roofs, wind-blown litter / spray and the lightning
// bolt. Everything is animated in the vertex shader; the CPU feeds a few uniforms and moves a
// handful of splash sites per frame. Three draw calls (plus the bolt while it is visible).
import * as THREE from 'three/webgpu';
import {
  texture, uv, vec2, vec3, vec4, float, uniform, attribute, instancedBufferAttribute, positionLocal, varying,
  fract, smoothstep, clamp, step, mix, sin, cos, max, min, length, pow,
} from 'three/tsl';

const FALL = 9.5;                        // m/s, terminal speed of large drops
const NEAR_BOX = 130, NEAR_H = 90;       // streak volume that follows the camera
const FAR_BOX = 520, FAR_H = 240;        // veil volume that follows the view centre
const LIT_BOX = 150;                     // litter volume around the view centre
const RAIN_WRAP = FAR_BOX;               // multiple of both rain boxes: wrapping the drift there is invisible
// Fall speeds are n/20 of FALL (n = 17..23) and both volume heights divide 720, so every drop is
// back where it started after 20 * 720 m of fall: the counter can wrap there and stay precise.
const FALL_WRAP = 14400;
const LIT_WRAP = LIT_BOX * 16;           // litter speeds are multiples of 1/16 of the wind, so this wraps cleanly too
const PIX = 0.00045;                     // half a pixel in radians: thinner things are widened and faded instead

function quadIndex(quads) {
  const idx = new Uint16Array(quads * 6);
  for (let q = 0; q < quads; q++) { const a = q * 4; idx.set([a, a + 1, a + 2, a + 1, a + 3, a + 2], q * 6); }
  return idx;
}

export class WxFx {
  constructor(city, weather) {
    this.city = city;
    this.weather = weather;
    const q = city.app.quality.tier;
    const half = city.half;

    this.uT = uniform(0);                              // seconds of animation (stops with the simulation)
    this.uFall = uniform(0);                           // metres every drop has fallen so far
    this.uDrift = uniform(new THREE.Vector3());        // metres the rain has been carried sideways
    this.uLDrift = uniform(new THREE.Vector3());       // same for litter (wraps at a different length)
    this.uNearC = uniform(new THREE.Vector3());        // centre of the near streak volume
    this.uFarC = uniform(new THREE.Vector3());         // centre of the far veil volume
    this.uNearOn = uniform(1);
    this.uFocus = uniform(new THREE.Vector3());        // view centre on the ground
    this.uSlope = uniform(new THREE.Vector2());        // terrain gradient there (litter hugs the slope)
    this.uLight = uniform(new THREE.Color(1, 1, 1));   // daylight + lightning on water drops
    this.uDust = uniform(new THREE.Color(1, 1, 1));    // daylight on litter
    this.boltI = 0;                                    // brightness of the bolt right now (0 = none)
    this._boltT = -1;
    this._splashOn = false;
    this._cur = 0;

    this._buildStreaks(q, half);
    this._buildSplashes(q);
    this._buildLitter(q);
    this._buildBolt();
  }

  // ---- rain ------------------------------------------------------------------------------

  _buildStreaks(q, half) {
    const city = this.city;
    const N = q === 'low' ? 3000 : q === 'medium' ? 5000 : q === 'high' ? 12000 : 20000;
    const seeds = new Float32Array(N * 3), kinds = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) {
      seeds[i * 3] = Math.random(); seeds[i * 3 + 1] = Math.random(); seeds[i * 3 + 2] = Math.random();
      kinds[i * 3] = i < N * 0.42 ? 0 : 1;             // 0 = near streak, 1 = far veil
      kinds[i * 3 + 1] = Math.random();                // density threshold
      kinds[i * 3 + 2] = Math.round(Math.random() * 6) / 6;   // size / speed variation (seven steps, see FALL_WRAP)
    }
    const seed = instancedBufferAttribute(new THREE.InstancedBufferAttribute(seeds, 3), 'vec3');
    const kind = instancedBufferAttribute(new THREE.InstancedBufferAttribute(kinds, 3), 'vec3');
    const layer = kind.x;
    const box = mix(float(NEAR_BOX), float(FAR_BOX), layer);
    const hgt = mix(float(NEAR_H), float(FAR_H), layer);
    const cen = mix(this.uNearC, this.uFarC, layer);
    // Drops sit on a lattice that is anchored in the world and wrapped around the volume centre,
    // so moving the camera never drags the rain along. They fall, and drift with the wind.
    const fx = fract(seed.x.add(this.uDrift.x.sub(cen.x).div(box)));
    const fz = fract(seed.z.add(this.uDrift.z.sub(cen.z).div(box)));
    const fy = fract(seed.y.sub(this.uFall.mul(kind.z.mul(0.3).add(0.85)).add(cen.y).div(hgt)));
    const base = vec3(fx.sub(0.5).mul(box).add(cen.x), fy.sub(0.5).mul(hgt).add(cen.y), fz.sub(0.5).mul(box).add(cen.z));
    const wuv = vec2(base.x.add(half).div(2 * half), base.z.add(half).div(2 * half));
    const amount = texture(city.weatherTex, wuv).level(0).r;                       // 0..1 = 0..300 mm/h
    const wind = texture(city.windTex, wuv).level(0).rg.sub(0.5).mul(160.0);       // local wind, m/s
    // more drops and longer streaks as the rain gets heavier
    const dens = clamp(amount.mul(2.6).add(0.12), 0.0, 1.0);
    const edge = max(fx.sub(0.5).abs(), fz.sub(0.5).abs());
    const dist = length(base.sub(city.uCam));
    const on = step(0.008, amount).mul(step(kind.y, dens))
      .mul(smoothstep(0.4, 0.5, edge).oneMinus())                                   // no popping where the lattice wraps
      .mul(smoothstep(3.0, 12.0, dist))                                             // nothing right on the lens
      .mul(mix(this.uNearOn, float(1.0), layer));
    const len = mix(amount.mul(3.2).add(2.2), amount.mul(9.0).add(7.0), layer).mul(kind.z.mul(0.6).add(0.7));
    const hw0 = mix(float(0.016), kind.z.mul(0.18).add(0.22), layer);
    const hw = max(hw0, dist.mul(PIX));
    // a streak lies along the drop's velocity: its tail points up and into the wind
    const sl = wind.div(FALL), sm = length(sl);
    // (capped: hurricane-force wind would otherwise stretch drops into screen-long scratches)
    const slc = sl.mul(min(sm, float(1.4)).div(max(sm, float(0.001))));
    const up = positionLocal.y.mul(len);
    const local = vec3(positionLocal.x.mul(hw).sub(slc.x.mul(up)), up, positionLocal.z.mul(hw).sub(slc.y.mul(up)));

    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, fog: false, side: THREE.DoubleSide, forceSinglePass: true });
    m.positionNode = base.add(local.mul(on));
    const vLayer = varying(layer);
    const vAlpha = varying(mix(clamp(amount.mul(0.5).add(0.22), 0.0, 0.6), clamp(amount.mul(0.12).add(0.07), 0.0, 0.16), layer).mul(hw0.div(hw)));
    const u = uv();
    const across = u.x.sub(0.5).abs().mul(2.0).oneMinus();                         // veils have soft edges
    const along = smoothstep(0.0, 0.1, u.y).mul(smoothstep(0.3, 1.0, u.y).oneMinus());   // bright head, fading tail
    m.colorNode = vec4(this.uLight.mul(mix(float(1.0), float(0.74), vLayer)), 1.0);
    m.opacityNode = vAlpha.mul(along).mul(mix(float(1.0), across, vLayer));

    // two crossed quads so a streak shows from any side (x, z = across in units of half-width, y = 0..1 along)
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0, -1, 1, 0, 1, 1, 0, 0, 0, -1, 0, 0, 1, 0, 1, -1, 0, 1, 1], 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1, 0, 0, 1, 0, 0, 1, 1, 1], 2));
    g.setIndex([0, 1, 2, 1, 3, 2, 4, 5, 6, 5, 7, 6]);
    this.streaks = new THREE.InstancedMesh(g, m, N);
    this.streaks.frustumCulled = false;
    this.streaks.renderOrder = 40;
    this.streaks.visible = false;
    city.group.add(this.streaks);
  }

  _buildSplashes(q) {
    const city = this.city;
    const N = this.nSplash = q === 'low' ? 300 : q === 'medium' ? 600 : q === 'high' ? 1000 : 1400;
    this.siteArr = new Float32Array(N * 4);            // x, y, z, strength (0 = off)
    this.siteAttr = new THREE.InstancedBufferAttribute(this.siteArr, 4).setUsage(THREE.DynamicDrawUsage);
    const rnd = new Float32Array(N * 2);
    for (let i = 0; i < rnd.length; i++) rnd[i] = Math.random();
    const site = instancedBufferAttribute(this.siteAttr, 'vec4');
    const r = instancedBufferAttribute(new THREE.InstancedBufferAttribute(rnd, 2), 'vec2');
    // each site rings a few times a second until the CPU moves it somewhere else
    const life = fract(this.uT.mul(r.y.mul(1.4).add(2.4)).add(r.x));
    const dist = length(site.xyz.sub(city.uCam));
    const size0 = life.mul(0.7).add(0.3).mul(r.y.mul(0.4).add(0.5));               // metres across, grows as it spreads
    const size = max(size0, dist.mul(PIX * 5.0));
    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, fog: false, polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -12 });
    m.positionNode = site.xyz.add(positionLocal.mul(size).mul(step(0.001, site.w)));
    const vLife = varying(life);
    const vA = varying(life.oneMinus().mul(site.w).mul(size0.div(size)).mul(0.6));
    const d = length(uv().sub(0.5)).mul(2.0);
    const ring = smoothstep(0.45, 0.75, d).mul(smoothstep(0.78, 1.0, d).oneMinus());
    const crown = smoothstep(0.1, 0.6, d).oneMinus();
    m.colorNode = vec4(this.uLight, 1.0);
    m.opacityNode = vA.mul(mix(crown, ring, vLife));
    const g = new THREE.PlaneGeometry(1, 1);
    g.rotateX(-Math.PI / 2);
    this.splashes = new THREE.InstancedMesh(g, m, N);
    this.splashes.frustumCulled = false;
    this.splashes.renderOrder = 39;
    this.splashes.visible = false;
    city.group.add(this.splashes);
  }

  /** Move the next few splash sites to fresh random spots under the rain near the view centre. */
  _seedSplashes(count) {
    const city = this.city, w = this.weather, f = city.focus, a = this.siteArr, N = this.nSplash;
    const R = Math.min(150, Math.max(30, (city.viewDist || 200) * 0.55));
    const B = city.buildings, water = city.water;
    const start = this._cur, end = Math.min(N, start + count);
    for (let i = start; i < end; i++) {
      const ang = Math.random() * 6.283, r = R * Math.pow(Math.random(), 0.6);
      const x = f.x + Math.cos(ang) * r, z = f.z + Math.sin(ang) * r;
      const mm = city.inside(x, z) ? w.rainAt(x, z) : 0;
      let s = 0, y = 0;
      if (mm > 2 && Math.random() < 0.25 + mm / 90) {
        s = Math.min(1, 0.45 + mm / 160);
        const b = B?.at?.(x, z);
        if (b && b.state === 'intact') y = b.top + 0.12;
        else if (b && b.state !== 'destroyed') s = 0;                               // broken roofs: no clean surface to hit
        else {
          y = city.heightAt(x, z) + 0.12;
          const depth = water?.depthAt?.(x, z) || 0;
          if (depth > 0.015) y += depth + 0.1;                                      // rings on the flood water
        }
      }
      a[i * 4] = x; a[i * 4 + 1] = y; a[i * 4 + 2] = z; a[i * 4 + 3] = s;
    }
    this.siteAttr.clearUpdateRanges();
    this.siteAttr.addUpdateRange(start * 4, (end - start) * 4);
    this.siteAttr.needsUpdate = true;
    this._cur = end >= N ? 0 : end;
  }

  // ---- litter and spray ----------------------------------------------------------------------

  _buildLitter(q) {
    const city = this.city;
    const N = q === 'low' ? 300 : q === 'medium' ? 500 : q === 'high' ? 800 : 1100;
    const seeds = new Float32Array(N * 4), kinds = new Float32Array(N * 4), looks = new Float32Array(N * 4), misc = new Float32Array(N * 3);
    const c = new THREE.Color();
    for (let i = 0; i < N; i++) {
      for (let k = 0; k < 4; k++) seeds[i * 4 + k] = Math.random();
      const t = i / N, r = Math.random();
      // advect (1/16ths of the wind speed), half size (m), motion blur (s), wind speed that lifts it (m/s)
      let adv, size, blur, thr, alpha, flutter = 1, soft = 0, hmax;
      if (t < 0.45) {            // leaves
        adv = 9 + ((r * 5) | 0); size = 0.09 + r * 0.08; blur = 0.035; thr = 8 + Math.random() * 12; alpha = 0.95; hmax = 4;
        c.setHSL(0.07 + Math.random() * 0.2, 0.45 + Math.random() * 0.3, 0.2 + Math.random() * 0.16);
      } else if (t < 0.57) {     // paper and plastic
        adv = 8 + ((r * 5) | 0); size = 0.12 + r * 0.1; blur = 0.03; thr = 9 + Math.random() * 10; alpha = 0.95; hmax = 6;
        c.setHSL(0.1 + Math.random() * 0.5, Math.random() * 0.25, 0.7 + Math.random() * 0.2);
      } else if (t < 0.7) {      // dust
        adv = 14; size = 0.35 + r * 0.4; blur = 0.07; thr = 10 + Math.random() * 12; alpha = 0.22; flutter = 0; soft = 1; hmax = 1.6;
        c.setRGB(0.56, 0.49, 0.38);
      } else {                   // spray torn off roofs and puddles in violent wind
        adv = 16; size = 0.035 + r * 0.03; blur = 0.16 + r * 0.1; thr = 25 + Math.random() * 17; alpha = 0.3; flutter = 0; hmax = 30;
        c.setRGB(0.8, 0.84, 0.9);
      }
      kinds[i * 4] = adv / 16; kinds[i * 4 + 1] = size; kinds[i * 4 + 2] = blur; kinds[i * 4 + 3] = thr;
      looks[i * 4] = c.r; looks[i * 4 + 1] = c.g; looks[i * 4 + 2] = c.b; looks[i * 4 + 3] = alpha;
      misc[i * 3] = flutter; misc[i * 3 + 1] = soft; misc[i * 3 + 2] = hmax;
    }
    const seed = instancedBufferAttribute(new THREE.InstancedBufferAttribute(seeds, 4), 'vec4');
    const kind = instancedBufferAttribute(new THREE.InstancedBufferAttribute(kinds, 4), 'vec4');
    const look = instancedBufferAttribute(new THREE.InstancedBufferAttribute(looks, 4), 'vec4');
    const ms = instancedBufferAttribute(new THREE.InstancedBufferAttribute(misc, 3), 'vec3');
    const speed = city.uWind.y, T = this.uT, F = this.uFocus;
    const fx = fract(seed.x.add(this.uLDrift.x.mul(kind.x).sub(F.x).div(LIT_BOX)));
    const fz = fract(seed.z.add(this.uLDrift.z.mul(kind.x).sub(F.z).div(LIT_BOX)));
    const px = fx.sub(0.5).mul(LIT_BOX).add(F.x), pz = fz.sub(0.5).mul(LIT_BOX).add(F.z);
    // most pieces skim the ground; stronger wind lifts them higher, and they bob as they go
    const bob = sin(T.mul(seed.w.mul(2.0).add(1.5)).add(seed.w.mul(40.0)));
    const h = seed.y.mul(seed.y).mul(ms.z).mul(clamp(speed.div(18.0), 0.3, 2.5)).mul(bob.mul(0.35).add(0.75)).add(0.15);
    const ground = F.y.add(px.sub(F.x).mul(this.uSlope.x)).add(pz.sub(F.z).mul(this.uSlope.y));
    const base = vec3(px, ground.add(h), pz);
    // tumbling: a quad spanned by two perpendicular unit vectors that spin
    const a = seed.w.mul(6.283).add(T.mul(ms.x).mul(seed.y.mul(3.0).add(1.0)));
    const b = seed.w.mul(17.0).add(T.mul(ms.x).mul(seed.x.mul(6.0).add(5.0)));
    const ax1 = vec3(cos(a), 0.0, sin(a));
    const ax2 = vec3(sin(a).negate().mul(cos(b)), sin(b), cos(a).mul(cos(b)));
    const wdir = vec3(city.uWind.x, 0.0, city.uWind.z).div(max(speed, float(0.5)));
    const dist = length(base.sub(city.uCam));
    const size = max(kind.y, dist.mul(PIX * 1.6)).mul(2.0);
    const off = ax1.mul(positionLocal.x).add(ax2.mul(positionLocal.y)).mul(size)
      .add(wdir.mul(positionLocal.x.mul(speed).mul(kind.z)));                       // smeared along its motion
    const edge = max(fx.sub(0.5).abs(), fz.sub(0.5).abs());
    const on = smoothstep(kind.w, kind.w.add(4.0), speed).mul(smoothstep(0.38, 0.5, edge).oneMinus());

    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true });
    m.positionNode = base.add(off.mul(on));
    const vLook = varying(look), vSoft = varying(ms.y);
    const d = length(uv().sub(0.5)).mul(2.0);
    m.colorNode = vec4(vLook.rgb.mul(this.uDust), 1.0);
    m.opacityNode = vLook.a.mul(mix(float(1.0), smoothstep(0.15, 1.0, d).oneMinus(), vSoft));
    this.litter = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), m, N);
    this.litter.frustumCulled = false;
    this.litter.renderOrder = 38;
    this.litter.visible = false;
    city.group.add(this.litter);
  }

  // ---- lightning bolt ------------------------------------------------------------------------

  _buildBolt() {
    const Q = this._maxQ = 200;
    this._bp = new Float32Array(Q * 12); this._bs = new Float32Array(Q * 4); this._bb = new Float32Array(Q * 4);
    const g = new THREE.BufferGeometry();
    this._bpA = new THREE.BufferAttribute(this._bp, 3).setUsage(THREE.DynamicDrawUsage);
    this._bsA = new THREE.BufferAttribute(this._bs, 1).setUsage(THREE.DynamicDrawUsage);
    this._bbA = new THREE.BufferAttribute(this._bb, 1).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this._bpA);
    g.setAttribute('bAcross', this._bsA);              // -1..1 across the ribbon
    g.setAttribute('bBri', this._bbA);
    g.setIndex(new THREE.BufferAttribute(quadIndex(Q), 1));
    g.setDrawRange(0, 0);
    this.uBolt = uniform(0);
    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false, side: THREE.DoubleSide });
    // a hot thin core inside a wide faint glow, from one ribbon
    const core = attribute('bAcross', 'float').abs().oneMinus().clamp(0.0, 1.0);
    const glow = pow(core, 6.0).mul(1.6).add(core.mul(core).mul(0.22));
    m.colorNode = vec4(vec3(0.72, 0.8, 1.0).mul(glow).mul(attribute('bBri', 'float')).mul(this.uBolt), 1.0);
    this.bolt = new THREE.Mesh(g, m);
    this.bolt.frustumCulled = false;
    this.bolt.renderOrder = 45;
    this.bolt.visible = false;
    this.city.group.add(this.bolt);
    this._nq = 0;
  }

  /** One leg of the bolt: two crossed ribbons from a to b. */
  _seg(ax, ay, az, bx, by, bz, hw, bri) {
    if (this._nq + 2 > this._maxQ) return;
    const p = this._bp, s = this._bs, br = this._bb;
    for (let k = 0; k < 2; k++) {
      const q = this._nq++, o = q * 12, ox = k ? 0 : hw, oz = k ? hw : 0;
      p[o] = ax - ox; p[o + 1] = ay; p[o + 2] = az - oz;
      p[o + 3] = ax + ox; p[o + 4] = ay; p[o + 5] = az + oz;
      p[o + 6] = bx - ox; p[o + 7] = by; p[o + 8] = bz - oz;
      p[o + 9] = bx + ox; p[o + 10] = by; p[o + 11] = bz + oz;
      s[q * 4] = -1; s[q * 4 + 1] = 1; s[q * 4 + 2] = -1; s[q * 4 + 3] = 1;
      br[q * 4] = br[q * 4 + 1] = br[q * 4 + 2] = br[q * 4 + 3] = bri;
    }
  }

  /** True while a bolt is on screen. */
  get striking() { return this._boltT >= 0; }

  /** Show a jagged, branching bolt from the cloud base at (x, top, z) region down to (x, y, z). */
  strike(x, y, z, power = 1, top = y + 600) {
    const city = this.city;
    this._nq = 0;
    const H = Math.max(60, top - y), n = 14, amp = H * 0.045;
    // wide enough to stay a few pixels across from wherever the camera is
    const hw = Math.max(2.6, Math.hypot(city.cam.x - x, city.cam.y - y, city.cam.z - z) * 0.0035);
    const x0 = x + (Math.random() - 0.5) * H * 0.3, z0 = z + (Math.random() - 0.5) * H * 0.3;
    let px = x0, py = top, pz = z0, jx = 0, jz = 0;
    for (let i = 1; i <= n; i++) {
      const t = i / n, k = 1 - t * t * t;               // the wander dies out so the bolt lands on its target
      jx += (Math.random() - 0.5) * 2 * amp; jz += (Math.random() - 0.5) * 2 * amp;
      const qx = x0 + (x - x0) * t + jx * k, qy = top - H * t, qz = z0 + (z - z0) * t + jz * k;
      this._seg(px, py, pz, qx, qy, qz, hw, 1);
      if (i > 1 && i < n - 1 && Math.random() < 0.36) {
        // a side branch that forks away and dies in the air
        let bx = qx, by = qy, bz = qz;
        const ang = Math.random() * 6.283, m = 3 + ((Math.random() * 4) | 0);
        for (let s = 0; s < m; s++) {
          const f = 1 - s / (m + 1);
          const nx = bx + (Math.cos(ang) * (0.5 + Math.random()) + (Math.random() - 0.5) * 0.8) * amp * 1.1;
          const nz = bz + (Math.sin(ang) * (0.5 + Math.random()) + (Math.random() - 0.5) * 0.8) * amp * 1.1;
          const ny = by - (H / n) * (0.45 + Math.random() * 0.6);
          if (ny < y + 12) break;
          this._seg(bx, by, bz, nx, ny, nz, hw * 0.6 * f, 0.5 * f);
          bx = nx; by = ny; bz = nz;
        }
      }
      px = qx; py = qy; pz = qz;
    }
    this._bpA.needsUpdate = true; this._bsA.needsUpdate = true; this._bbA.needsUpdate = true;
    this.bolt.geometry.setDrawRange(0, this._nq * 6);
    this.bolt.visible = true;
    this._boltT = 0;
    this._boltDur = 0.19 + Math.random() * 0.08;
    this._boltP = 0.6 + 0.4 * Math.min(1, power);
    this.boltI = 1;
    this.uBolt.value = this._boltP;
  }

  // ---- per frame -------------------------------------------------------------------------------

  /** @param wx, wz  wind at the view centre (m/s)   @param speed  its magnitude */
  update(dt, simDt, wx, wz, speed) {
    const city = this.city, w = this.weather, f = city.focus, cam = city.cam;
    const run = simDt > 0 ? dt : 0;
    this.uT.value += run;
    this.uFall.value = (this.uFall.value + FALL * simDt) % FALL_WRAP;
    const d = this.uDrift.value, l = this.uLDrift.value;
    d.x = (d.x + wx * simDt) % RAIN_WRAP; d.z = (d.z + wz * simDt) % RAIN_WRAP;
    l.x = (l.x + wx * simDt) % LIT_WRAP; l.z = (l.z + wz * simDt) % LIT_WRAP;

    const alt = city.camAlt ?? 0;
    this.uFocus.value.copy(f);
    this.uFarC.value.set(f.x, f.y + FAR_H * 0.5 - 8, f.z);
    this.uNearC.value.set(cam.x, cam.y - NEAR_H * 0.15, cam.z);
    this.uNearOn.value = alt < 520 ? 1 : 0;            // above the cloud base there is no rain around the lens
    this.uSlope.value.set((city.heightAt(f.x + 25, f.z) - city.heightAt(f.x - 25, f.z)) / 50, (city.heightAt(f.x, f.z + 25) - city.heightAt(f.x, f.z - 25)) / 50);

    const day = city.day ?? 1, fl = w.flash || 0, k = 0.16 + 0.84 * day + fl * 0.9;
    this.uLight.value.setRGB(k * 0.8, k * 0.86, k * 0.95);
    const kd = (0.1 + 0.9 * day) * (1 - 0.35 * (city.overcast || 0)) + fl * 0.5;
    this.uDust.value.setRGB(kd, kd, kd);

    const raining = w.maxRain > 1;
    this.streaks.visible = raining;
    const splash = raining && alt < 700;
    if (splash) this._seedSplashes(this._splashOn ? Math.ceil(this.nSplash / 30) : this.nSplash);
    else if (this._splashOn) { for (let i = 3; i < this.siteArr.length; i += 4) this.siteArr[i] = 0; this._cur = 0; }
    this._splashOn = splash;
    this.splashes.visible = splash;
    this.litter.visible = speed > 7.5 && alt < 900;

    if (this._boltT >= 0) {
      const t = this._boltT += dt, D = this._boltDur;
      // first stroke, a dark gap, a return stroke, then it dies away
      let I = t < 0.045 ? 1 : t < 0.075 ? 0.18 : t < 0.115 ? 0.85 : t < 0.14 ? 0.3 : 0.55 * (1 - (t - 0.14) / (D - 0.14));
      if (t >= D || !(I > 0)) { I = 0; this._boltT = -1; this.bolt.visible = false; }
      this.boltI = I;
      this.uBolt.value = I * this._boltP;
    }
  }

  clear() {
    this._boltT = -1; this.boltI = 0; this.uBolt.value = 0;
    this.bolt.visible = false;
  }

  dispose() {
    for (const m of [this.streaks, this.splashes, this.litter, this.bolt]) {
      this.city.group.remove(m);
      m.geometry.dispose(); m.material.dispose();
    }
  }
}
