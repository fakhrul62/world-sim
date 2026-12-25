// Storms. Two kinds share one interface (the weather system reads their wind, rain, shadow and
// cloud; the damage pass below reads the local wind and wrecks what cannot stand it):
//   'cyclone'  a tropical cyclone compressed to fit the patch: calm eye, violent eyewall, spiral
//              rain bands, a rotating cloud shield, storm surge.
//   'tornado'  a narrow, wandering vortex under a dark wall cloud with a visible funnel and a
//              debris cloud at its foot; it cuts a thin path of total destruction.
import * as THREE from 'three/webgpu';
import {
  texture, uv, vec2, vec3, vec4, uniform, attribute, positionLocal, normalView, positionViewDirection, smoothstep, mix, abs, dot, sin,
} from 'three/tsl';
import { spiralTexture } from './weather.js';
import { smoothNoise } from './lib/textures.js';
import { registerIcon } from '../ui/dom.js';

export const CATEGORIES = [
  { name: 'Tropical storm', vmax: 26 },
  { name: 'Category 1', vmax: 37 },
  { name: 'Category 2', vmax: 46 },
  { name: 'Category 3', vmax: 54 },
  { name: 'Category 4', vmax: 64 },
  { name: 'Category 5', vmax: 78 },
];

/** Tornado ratings, indexed by EF number: peak wind (m/s) and a typical core radius (m). */
export const TORNADO_SCALE = [
  { name: 'EF0', vmax: 42, rm: 16 },
  { name: 'EF1', vmax: 55, rm: 20 },
  { name: 'EF2', vmax: 68, rm: 28 },
  { name: 'EF3', vmax: 82, rm: 38 },
  { name: 'EF4', vmax: 96, rm: 48 },
  { name: 'EF5', vmax: 110, rm: 60 },
];

const TAU = Math.PI * 2;
const DECK_Y = 720;                   // cyclone cloud shield (m above the patch origin)
const CLOUD_BASE = 450;               // tornado cloud base above the ground where it touches down
const MAX_STORMS = 5;
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth01 = (v) => { v = clamp01(v); return v * v * (3 - 2 * v); };

// ------------------------------------------------------------------------------------ storms

class Storm {
  constructor(sys, o, type) {
    this.sys = sys;
    this.type = type;
    this.x = o.x; this.z = o.z; this.vx = o.vx; this.vz = o.vz;
    this.vmax = o.vmax; this.rm = o.rm; this.category = o.category;
    this.spin = sys.city.lat >= 0 ? -1 : 1;       // counter-clockwise north of the equator
    this.age = 0;
    this.strength = 0;                            // 0..1 spin-up / decay envelope
    this.dying = false;
    this.gustAmp = 0.08;                          // fine-grained turbulence at the wall (the weather system adds the big gusts)
    this.ph = Math.random() * TAU;
    this.deck = null;
    this.xfade = 4; this.xcut = 6; this.rcut = this.rm * 6;
    this.r20 = 0; this.r32 = 0; this.r40 = 0;     // reach of 20 / 32 / 40 m/s winds, refreshed by the damage pass
  }

  /** Sustained wind (m/s) at distance r from the centre, without gusts or the storm's own motion. */
  speedAt(r) { return this.vmax * this.shape(r / this.rm) * this.strength; }

  /**
   * Adds this storm's wind (m/s) at a point to out.x / out.z: the rotating flow turned inwards,
   * gusts, and the storm's own motion, which makes the side where both add up the dangerous one
   * (right of the track in the northern hemisphere).
   */
  windInto(x, z, out) {
    const k = this.strength;
    if (k < 0.01) return out;
    const dx = x - this.x, dz = z - this.z, R = this.rcut;
    if (dx > R || dx < -R || dz > R || dz < -R) return out;
    const r2 = dx * dx + dz * dz;
    if (r2 > R * R) return out;
    const r = Math.sqrt(r2) + 1e-3, xr = r / this.rm;
    const f = this.shape(xr), q = this.inflow(xr);
    const edge = xr > this.xfade ? Math.max(0, (this.xcut - xr) / (this.xcut - this.xfade)) : 1;
    const t = this.sys.city.time;
    const gust = 1 + this.gustAmp * (0.35 + 0.65 * f)
      * (0.65 * Math.sin(x * 0.021 + t * 1.7 + this.ph) * Math.sin(z * 0.017 - t * 1.1) + 0.35 * Math.sin((x + z) * 0.047 + t * 3.1));
    const v = this.vmax * k * f * edge * gust;
    const tg = Math.sqrt(1 - q * q) * this.spin, ux = dx / r, uz = dz / r;
    const aw = 0.5 * k * edge * ((2 * xr) / (1 + xr * xr));
    out.x += (-uz * tg - ux * q) * v + this.vx * aw;
    out.z += (ux * tg - uz * q) * v + this.vz * aw;
    return out;
  }

  /** Radius (m) inside which the wind can reach `thr` m/s in a gust. 0 when it never does. */
  reach(thr) {
    // margin for this storm's turbulence plus the gust fronts of the weather system
    const peak = this.vmax * this.strength * (1 + this.gustAmp + 0.3 * Math.min(1, this.sys.city.weather.gust ?? 0.6));
    if (peak < 1) return 0;
    const need = (thr - 0.5 * Math.hypot(this.vx, this.vz) - 4) / peak;
    if (need >= 1) return 0;
    if (need <= 0) return this.rcut;
    let x = 1;
    while (x < this.xcut && this.shape(x) * (x > this.xfade ? (this.xcut - x) / (this.xcut - this.xfade) : 1) > need) x += 0.15;
    return Math.min(x, this.xcut) * this.rm;
  }

  dispose() {
    if (this.deck) { try { this.sys.city.weather.dropDeck(this.deck); } catch (e) { console.warn('dropDeck failed', e); } this.deck = null; }
  }
}

class Cyclone extends Storm {
  constructor(sys, o) {
    super(sys, o, 'cyclone');
    this.xfade = 4.6; this.xcut = 6.5; this.rcut = this.rm * this.xcut;
    this.surged = false;
    // one rotating spiral cloud deck seen from above, plus a little spray at street level
    sys.spiral ??= spiralTexture(this.spin);
    this.deck = sys.city.weather.makeDeck(sys.spiral, this.rm * 9.8, DECK_Y, 0.82);
    this.puffs = [];
    for (let i = 0; i < 16; i++) this.puffs.push({ r: 0.9 + Math.random() * 0.45, th: Math.random() * TAU, y: 10 + Math.random() * 30, size: 0.2 + Math.random() * 0.12, shade: 0.6, alpha: 0.22 });
  }

  /** Holland-type profile: dead calm eye, sharp peak at the eyewall, slow decay outside. */
  shape(x) {
    const a = 1 / (x * x * Math.sqrt(x));
    return a > 30 ? 0 : Math.sqrt(a * Math.exp(1 - a));
  }

  /** Sine of the inflow angle: about 10 degrees at the wall, 30 and more far out. */
  inflow(x) { return x < 1 ? 0.17 * x : 0.17 + 0.4 * (1 - 1 / x); }

  /** Rising air (m/s) at height h above the ground: the eyewall carries loose things up. */
  liftAt(x, z, h) {
    const k = this.strength;
    if (k < 0.05) return 0;
    const dx = x - this.x, dz = z - this.z, R = this.rm * 2.2;
    if (dx > R || dx < -R || dz > R || dz < -R) return 0;
    const e = (Math.sqrt(dx * dx + dz * dz) / this.rm - 1.05) / 0.4;
    if (e > 2.6 || e < -2.6) return 0;
    const hk = h < 20 ? Math.max(0, h) / 20 : h < 140 ? 1 : Math.max(0, 1 - (h - 140) / 120);
    return 0.2 * this.vmax * k * Math.exp(-e * e) * hk;
  }

  /** 1 under the cloud shield, 0 in the eye and outside it. */
  overcastAt(x, z) {
    const r = Math.hypot(x - this.x, z - this.z) / this.rm;
    if (r > 4.8 || r < 0.45) return 0;
    const k = Math.min(1, this.strength * 1.3);
    return (r < 0.95 ? (r - 0.45) / 0.5 : r < 3.8 ? 1 : (4.8 - r)) * k;
  }

  step(simDt) {
    const city = this.sys.city;
    this.age += simDt;
    this.x += this.vx * simDt; this.z += this.vz * simDt;
    // the whole cloud shield turns with the wind; spray near the ground circles faster
    const om = -this.spin * (this.vmax / this.rm) * 0.16;          // > 0 = counter-clockwise seen from above
    const d = this.deck;
    if (d) {
      d.rotation.y += om * simDt;
      d.position.set(this.x, DECK_Y, this.z);
      if (d.userData.opacity) d.userData.opacity.value = 0.94 * this.strength;
    }
    for (const p of this.puffs) p.th -= om * 4 * simDt;
    if (Math.max(Math.abs(this.x), Math.abs(this.z)) > city.half + this.rm * 5.5 || this.age > 900) this.dying = true;
    this.strength += ((this.dying ? 0 : 1) - this.strength) * Math.min(1, simDt * (this.dying ? 0.35 : 0.22));
    if (!this.surged && this.strength > 0.6 && city.inside(this.x, this.z)) { this.surged = true; this.sys._surge(this); }
  }

  emitPuffs(put) {
    const rm = this.rm, k = this.strength;
    for (const p of this.puffs) {
      const r = p.r * rm;
      put(this.x + Math.cos(p.th) * r, p.y, this.z + Math.sin(p.th) * r, p.size * rm, p.alpha * k, p.shade, p.th);
    }
  }

  /** Shadow of the cloud shield on the ground (offset by the Sun's direction). */
  stampShadow(sh, N, half, cs, ox = 0, oz = 0) {
    const rm = this.rm, R = rm * 4.7, x0 = this.x + ox, z0 = this.z + oz, k = this.strength;
    const i0 = Math.max(0, Math.floor((x0 - R + half) / cs)), i1 = Math.min(N - 1, Math.floor((x0 + R + half) / cs));
    const j0 = Math.max(0, Math.floor((z0 - R + half) / cs)), j1 = Math.min(N - 1, Math.floor((z0 + R + half) / cs));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const r = Math.hypot(-half + (i + 0.5) * cs - x0, -half + (j + 0.5) * cs - z0) / rm;
      if (r > 4.7) continue;
      // sunlit eye, darkest under the wall, thinning towards the rim
      const v = (r < 0.75 ? (r / 0.75) * 0.4 : r < 1.6 ? 0.95 : 0.95 - ((r - 1.6) / 3.1) * 0.55) * k;
      if (v > sh[j * N + i]) sh[j * N + i] = v;
    }
  }

  stampRain(rain, N, half, cs) {
    const rm = this.rm, peak = (50 + this.vmax * 2.6) * this.strength, R = rm * 4.6;
    const turn = this.deck ? this.deck.rotation.y : 0;             // the bands turn with the cloud above them
    const i0 = Math.max(0, Math.floor((this.x - R + half) / cs)), i1 = Math.min(N - 1, Math.floor((this.x + R + half) / cs));
    const j0 = Math.max(0, Math.floor((this.z - R + half) / cs)), j1 = Math.min(N - 1, Math.floor((this.z + R + half) / cs));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const dx = -half + (i + 0.5) * cs - this.x, dz = -half + (j + 0.5) * cs - this.z, r = Math.hypot(dx, dz) / rm;
      if (r > 4.6) continue;
      // heaviest under the eyewall, lighter spiral bands outside, dry eye
      const wall = Math.exp(-(((r - 1.15) / 0.75) ** 2));
      const band = r > 1.5 ? 0.32 * (0.6 + 0.4 * Math.sin((Math.atan2(dz, dx) + turn) * 3 + this.spin * Math.log(r) * 7.8)) * (1 - (r - 1.5) / 3.1) : 0;
      const v = peak * Math.max(wall, band);
      if (v > rain[j * N + i]) rain[j * N + i] = v;
    }
  }
}

class Tornado extends Storm {
  constructor(sys, o) {
    super(sys, o, 'tornado');
    const city = sys.city;
    this.xfade = 4; this.xcut = 7; this.rcut = this.rm * this.xcut;
    // the parent storm travels along (ax, az); the funnel's foot (x, z) wanders around under it
    this.ax = o.x; this.az = o.z;
    this.speed = Math.max(1, Math.hypot(o.vx, o.vz));
    this.head0 = Math.atan2(o.vz, o.vx);
    this.p1 = Math.random() * TAU; this.p2 = Math.random() * TAU; this.p3 = Math.random() * TAU; this.p4 = Math.random() * TAU;
    this.life = 200 + Math.random() * 200;
    this.gy = city.heightAt(o.x, o.z);
    this.cloudY = this.gy + CLOUD_BASE;
    this.H = CLOUD_BASE;
    this.size = 900 + this.rm * 8;                 // width of the wall-cloud deck
    this.grow = 0;                                  // 0 funnel still up in the cloud .. 1 on the ground
    this.rot = Math.random() * TAU;
    this.deckK = 1;

    const kit = sys._kit();
    this.deck = city.weather.makeDeck(kit.deckTex, this.size, this.cloudY + 6, 0.72);
    this.deck.rotation.y = Math.random() * TAU;
    this.funnel = new THREE.Mesh(kit.funnelGeo, kit.mat);
    this.skirt = new THREE.Mesh(kit.skirtGeo, kit.mat);
    for (const m of [this.funnel, this.skirt]) {
      m.matrixAutoUpdate = false;                   // sheared by hand: the column leans from cloud to ground
      m.frustumCulled = false;
      m.renderOrder = 29;
      m.visible = false;
      city.group.add(m);
    }
    // dust whirling round the foot (low) and ragged scud turning under the cloud base
    this.puffs = [];
    for (let i = 0; i < 8; i++) this.puffs.push({ low: true, r: 1.1 + Math.random() * 1.3, th: Math.random() * TAU, y: 6 + Math.random() * 40, size: 1.5 + Math.random() * 1.2, shade: 0.42, alpha: 0.4 });
    for (let i = 0; i < 6; i++) this.puffs.push({ low: false, r: 60 + Math.random() * 190, th: Math.random() * TAU, y: 25 + Math.random() * 60, size: 130 + Math.random() * 90, shade: 0.45, alpha: 0.55 });
  }

  /** Tight vortex: solid-body core, steep fall-off outside it. */
  shape(x) { return x < 1 ? x * (2 - x) : 1 / (x * Math.sqrt(x)); }

  /** Air (and everything loose) converges hard on the funnel near the ground. */
  inflow(x) { return x < 1 ? 0.35 * x : Math.min(0.6, 0.35 + 0.12 * (x - 1)); }

  /** Rising air (m/s) at height h above the ground: violent inside the funnel, sinking around it. */
  liftAt(x, z, h) {
    const k = this.strength * this.grow;
    if (k < 0.05) return 0;
    const dx = x - this.x, dz = z - this.z, R = this.rm * 4;
    if (dx > R || dx < -R || dz > R || dz < -R) return 0;
    const xr = Math.sqrt(dx * dx + dz * dz) / this.rm;
    if (xr > 4) return 0;
    const top = this.H * 0.75;
    const hk = h < top ? 1 : Math.max(0, 1 - (h - top) / (this.H * 0.25));
    const e = (xr - 0.7) / 0.75;
    return (0.55 * Math.exp(-e * e) - (xr > 2 ? 0.05 : 0)) * this.vmax * k * hk;
  }

  overcastAt(x, z) {
    const d = Math.hypot(x - this.ax, z - this.az) / (this.size * 0.5);
    if (d > 0.95) return 0;
    return (d < 0.7 ? 1 : (0.95 - d) / 0.25) * Math.min(1, this.strength * 1.6);
  }

  step(simDt, dt) {
    const city = this.sys.city;
    this.age += simDt;
    const a = this.age;
    // the storm keeps roughly to its course while the funnel snakes about under it
    const hd = this.head0 + 0.3 * Math.sin(a * 0.09 + this.p1) + 0.16 * Math.sin(a * 0.31 + this.p2);
    this.vx = Math.cos(hd) * this.speed; this.vz = Math.sin(hd) * this.speed;
    this.ax += this.vx * simDt; this.az += this.vz * simDt;
    const A = (this.rm * 0.7 + 6) * Math.min(1, a / 8);
    this.x = this.ax + A * (Math.sin(a * 0.11 + this.p3) + 0.5 * Math.sin(a * 0.37 + this.p4));
    this.z = this.az + A * (Math.sin(a * 0.13 + this.p4) + 0.5 * Math.sin(a * 0.29 + this.p1));
    if (Math.max(Math.abs(this.ax), Math.abs(this.az)) > city.half + 220 || a > this.life) this.dying = true;
    this.strength += ((this.dying ? 0 : 1) - this.strength) * Math.min(1, simDt * (this.dying ? 0.3 : 0.45));
    const om = -this.spin * (this.vmax / this.rm);                 // > 0 = counter-clockwise seen from above
    for (const p of this.puffs) p.th -= om * (p.low ? 0.25 : 0.05) * simDt;
    this.rot += om * 0.1 * simDt;
    this._place(simDt, dt);
  }

  /** Put the cloud deck, the funnel and the debris cloud where the storm is now. */
  _place(simDt, dt) {
    const city = this.sys.city, k = this.strength;
    const g = this.grow = smooth01((k - 0.04) / 0.4);
    const gy = this.gy = city.heightAt(this.x, this.z);
    const H = this.H = Math.max(80, this.cloudY - gy);

    const d = this.deck;
    if (d) {
      // seen from above the cloud thins, so the funnel and the damage stay visible from high up
      const above = city.cam.y > this.cloudY + 30;
      this.deckK += ((above ? 0.4 : 1) - this.deckK) * Math.min(1, dt * 3);
      d.position.set(this.ax, this.cloudY + 6, this.az);
      d.rotation.y += -this.spin * 0.05 * simDt;
      if (d.userData.opacity) d.userData.opacity.value = 0.93 * Math.min(1, k * 1.8) * this.deckK;
    }

    // funnel: local y 0 (tip) .. 1 (cloud base), radius in core radii. Its top stays under the
    // cloud while the tip reaches down to the wandering foot, so the column is sheared.
    const f = this.funnel;
    f.visible = g > 0.02;
    if (f.visible) {
      const tx = this.ax + (this.x - this.ax) * g, tz = this.az + (this.z - this.az) * g, ty = this.cloudY - H * g;
      const R = this.rm * (0.4 + 0.6 * k), c = Math.cos(this.rot) * R, s = Math.sin(this.rot) * R;
      f.matrix.set(
        c, this.ax - tx, s, tx,
        0, H * g, 0, ty,
        -s, this.az - tz, c, tz,
        0, 0, 0, 1);
      f.matrixWorldNeedsUpdate = true;
    }
    const sk = this.skirt, e = clamp01((g - 0.8) / 0.2) * Math.min(1, k * 1.5);
    sk.visible = e > 0.03;
    if (sk.visible) {
      const R = this.rm * (0.55 + 0.4 * e), Hs = (34 + this.rm * 1.1) * e;
      sk.matrix.set(
        R, 0, 0, this.x,
        0, Hs, 0, gy,
        0, 0, R, this.z,
        0, 0, 0, 1);
      sk.matrixWorldNeedsUpdate = true;
    }
  }

  emitPuffs(put) {
    const rm = this.rm, k = this.strength;
    for (const p of this.puffs) {
      if (p.low) {
        if (this.grow < 0.9) continue;
        const r = p.r * rm;
        put(this.x + Math.cos(p.th) * r, this.gy + p.y, this.z + Math.sin(p.th) * r, p.size * rm, p.alpha * k, p.shade, p.th);
      } else {
        put(this.ax + Math.cos(p.th) * p.r, this.cloudY - p.y, this.az + Math.sin(p.th) * p.r, p.size, p.alpha * Math.min(1, k * 1.5), p.shade, p.th);
      }
    }
  }

  stampShadow(sh, N, half, cs, ox = 0, oz = 0) {
    const R = this.size * 0.45, x0 = this.ax + ox, z0 = this.az + oz, k = Math.min(1, this.strength * 1.6);
    const i0 = Math.max(0, Math.floor((x0 - R + half) / cs)), i1 = Math.min(N - 1, Math.floor((x0 + R + half) / cs));
    const j0 = Math.max(0, Math.floor((z0 - R + half) / cs)), j1 = Math.min(N - 1, Math.floor((z0 + R + half) / cs));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const r = Math.hypot(-half + (i + 0.5) * cs - x0, -half + (j + 0.5) * cs - z0) / R;
      if (r > 1) continue;
      const v = (r < 0.65 ? 0.9 : 0.9 * (1 - (r - 0.65) / 0.35)) * k;
      if (v > sh[j * N + i]) sh[j * N + i] = v;
    }
  }

  stampRain(rain, N, half, cs) {
    const k = this.strength;
    if (k < 0.02) return;
    // drizzle under the anvil, a heavy core ahead and to one side of the track, and a rain-free
    // base around the funnel (which is why it can be seen at all)
    const R = this.size * 0.42, u = 1 / this.speed, ux = this.vx * u, uz = this.vz * u, side = -this.spin;
    const cx = this.ax + (ux * 0.5 + uz * 0.45 * side) * R, cz = this.az + (uz * 0.5 - ux * 0.45 * side) * R;
    const cr = R * 0.55, peak = (55 + this.category * 12) * k, dry = this.rm * 3 + 70, B = R * 1.6;
    const i0 = Math.max(0, Math.floor((this.ax - B + half) / cs)), i1 = Math.min(N - 1, Math.floor((this.ax + B + half) / cs));
    const j0 = Math.max(0, Math.floor((this.az - B + half) / cs)), j1 = Math.min(N - 1, Math.floor((this.az + B + half) / cs));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const px = -half + (i + 0.5) * cs, pz = -half + (j + 0.5) * cs;
      const d = Math.hypot(px - this.ax, pz - this.az) / R, dc = Math.hypot(px - cx, pz - cz) / cr;
      let v = d < 1 ? 12 * (1 - d) * k : 0;
      if (dc < 1) v = Math.max(v, peak * (1 - dc * dc));
      if (v <= 0) continue;
      const df = Math.hypot(px - this.x, pz - this.z);
      if (df < dry) v *= df / dry;
      if (v > rain[j * N + i]) rain[j * N + i] = v;
    }
  }

  dispose() {
    super.dispose();
    for (const m of [this.funnel, this.skirt]) m?.parent?.remove(m);      // geometry and material are shared
    this.funnel = this.skirt = null;
  }
}

// ------------------------------------------------------------------------------- tornado looks

/** Surface of revolution from a profile of [height, radius] rows; `kind` 0 funnel, 1 debris cloud. */
function latheGeometry(profile, kind) {
  const SEG = 24, rows = profile.length;
  const pos = [], nor = [], uvs = [], fk = [], idx = [];
  for (let j = 0; j < rows; j++) {
    const [y, r] = profile[j];
    const a = profile[Math.max(0, j - 1)], b = profile[Math.min(rows - 1, j + 1)];
    const dr = b[1] - a[1], dy = b[0] - a[0], nl = Math.hypot(dr, dy) || 1;
    for (let i = 0; i <= SEG; i++) {
      const th = (i / SEG) * TAU, c = Math.cos(th), s = Math.sin(th);
      pos.push(c * r, y, s * r);
      nor.push((c * dy) / nl, -dr / nl, (s * dy) / nl);
      uvs.push(i / SEG, y);
      fk.push(kind);
    }
  }
  for (let j = 0; j < rows - 1; j++) for (let i = 0; i < SEG; i++) {
    const a = j * (SEG + 1) + i, b = a + 1, c = a + SEG + 1, d = c + 1;
    idx.push(a, c, b, b, c, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setAttribute('fk', new THREE.Float32BufferAttribute(fk, 1));
  g.setIndex(idx);
  return g;
}

/** Underside of a supercell: ragged dark cloud with a lower, blacker wall cloud in the middle. */
function wallCloudTexture() {
  const S = 256, c = document.createElement('canvas'); c.width = c.height = S;
  const g = c.getContext('2d');
  const blob = (x, y, rad, a, v) => {
    const grd = g.createRadialGradient(x, y, 0, x, y, rad);
    grd.addColorStop(0, `rgba(${v},${v},${v + 5},${a})`); grd.addColorStop(1, `rgba(${v},${v},${v + 5},0)`);
    g.fillStyle = grd; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  };
  for (let i = 0; i < 420; i++) {
    const a = Math.random() * TAU, r = Math.sqrt(Math.random()) * S * 0.39;
    blob(S / 2 + Math.cos(a) * r, S / 2 + Math.sin(a) * r, 12 + Math.random() * 26, 0.34, (105 + Math.random() * 70) | 0);
  }
  for (let i = 0; i < 170; i++) {
    const a = Math.random() * TAU, r = Math.sqrt(Math.random()) * S * 0.13;
    blob(S / 2 + Math.cos(a) * r, S / 2 + Math.sin(a) * r, 8 + Math.random() * 14, 0.4, (55 + Math.random() * 40) | 0);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** Shared geometry + material of every funnel in this city (built when the first tornado forms). */
function buildFunnelKit(city) {
  const prof = [];
  for (let j = 0; j <= 18; j++) { const t = j / 18; prof.push([t, 0.42 + 0.38 * t + 2.3 * t ** 6]); }
  const funnelGeo = latheGeometry(prof, 0);
  // a bulb of dust that closes over the foot of the funnel
  const skirtGeo = latheGeometry([[0, 0.9], [0.1, 1.5], [0.28, 1.9], [0.5, 2.0], [0.7, 1.75], [0.87, 1.15], [1, 0.5]], 1);

  const uT = uniform(0), uLight = uniform(new THREE.Color(1, 1, 1));
  const spin = city.lat >= 0 ? -1 : 1;
  const noise = smoothNoise();
  const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true });
  const k = attribute('fk', 'float');
  const y = uv().y;                    // 0 at the ground .. 1 at the cloud base (same as the local height)
  // the column bows and writhes between its two ends
  const sway = y.mul(y.oneMinus()).mul(4.0);
  const bend = vec3(
    sin(y.mul(5.0).add(uT.mul(0.9))).mul(0.5).add(0.8).mul(sway),
    0.0,
    sin(y.mul(4.0).sub(uT.mul(0.7))).mul(0.5).mul(sway));
  mat.positionNode = positionLocal.add(bend.mul(k.oneMinus()));
  // cloud streaks wind round the column and climb it
  const uu = uv().x.mul(3.0).add(y.mul(2.0)).sub(uT.mul(0.8 * spin));
  const vv = y.mul(3.0).sub(uT.mul(0.22));
  const lump = texture(noise, vec2(uu, vv)).g.mul(0.6).add(texture(noise, vec2(uu.mul(0.5), vv.mul(0.5).add(0.37))).r.mul(0.4));
  const rim = smoothstep(0.04, 0.5, abs(dot(normalView, positionViewDirection)));      // soft silhouette
  const aFunnel = smoothstep(0.18, 0.62, lump).mul(0.42).add(0.52).mul(smoothstep(0.0, 0.06, y));
  const aSkirt = smoothstep(0.28, 0.72, lump).mul(0.78).mul(smoothstep(0.0, 0.15, y)).mul(smoothstep(0.0, 0.3, y.oneMinus()));
  mat.opacityNode = mix(aFunnel, aSkirt, k).mul(rim);
  const grey = mix(vec3(0.36, 0.35, 0.36), vec3(0.6, 0.61, 0.64), smoothstep(0.1, 0.9, y));
  mat.colorNode = vec4(mix(grey, vec3(0.34, 0.29, 0.23), k).mul(lump.mul(0.5).add(0.72)).mul(uLight), 1.0);
  return { funnelGeo, skirtGeo, mat, uT, uLight, deckTex: wallCloudTexture() };
}

// ------------------------------------------------------------------------------------- tool

function registerTornadoTool(app) {
  if (!app || app._tornadoTool) return;
  app._tornadoTool = true;
  registerIcon('tornado', '<path d="M3.5 5h17M6 9h12M8.5 13h8M11 17h4.5M12.5 21h1.5"/>');
  const opt = app._tornadoOpt = { ef: 3, rm: 36, speed: 14 };
  (app.extraTools ??= []).push({
    id: 'tornado', icon: 'tornado', name: 'Tornado',
    tip: 'Press where it touches down, drag in the direction it should travel, release.',
    drag: {
      start(city, g) {
        if (!g || !city?.cyclones?._aimStart) return false;
        city.cyclones._aimStart(g, opt.rm);
        return true;
      },
      move(city, g) { if (g) city?.cyclones?._aimMove?.(g); },
      end(city, g) {
        const S = city?.cyclones, aim = S?._aimEnd?.(g);
        if (!aim) return;
        let dx = aim.bx - aim.ax, dz = aim.bz - aim.az;
        // no drag = head for the middle of the map
        if (Math.hypot(dx, dz) < 20) { dx = -aim.ax; dz = -aim.az; }
        const L = Math.hypot(dx, dz);
        if (L < 1) { dx = 1; dz = 0; } else { dx /= L; dz /= L; }
        S.spawn({ x: aim.ax, z: aim.az, vx: dx * opt.speed, vz: dz * opt.speed, category: opt.ef, rm: opt.rm, type: 'tornado' });
      },
    },
    options(city, ui) {
      return [
        ui.slider('Strength', () => opt.ef, 1, 5, 1, (v) => `EF${v} · ${Math.round(TORNADO_SCALE[v].vmax * 3.6)} km/h`, (v) => { opt.ef = v; }),
        ui.slider('Funnel width', () => opt.rm, 20, 60, 2, (v) => `${v * 2} m`, (v) => { opt.rm = v; }),
        ui.slider('Travel speed', () => opt.speed, 4, 30, 1, (v) => `${v} m/s`, (v) => { opt.speed = v; }),
        ui.button('Dissipate tornadoes', () => (city || app.city)?.cyclones?.dissipate('tornado')),
      ];
    },
  });
}

// ------------------------------------------------------------------------------------ system

export class CycloneSystem {
  constructor(city) {
    this.city = city;
    this.stats = { active: 0, maxWind: 0, wrecked: 0, powerOut: 0, roadsBlocked: 0, glass: 0, poles: 0 };
    const q = city.app.quality.tier;
    this.maxB = q === 'low' ? 400 : q === 'medium' ? 600 : q === 'high' ? 1000 : 1400;      // buildings examined per damage pass (trees: 0.6 x)
    this.thrown = [];                 // vehicles a tornado has picked up
    this._acc = 0; this._frames = 0; this._tick = 0; this._powerT = 0;
    this._shadowT = 0; this._shadowPending = false;
    this._w = { x: 0, z: 0 };
    this._cand = []; this._hits = [];
    this._sfxT = { glass: 0, crash: 0, collapse: 0 };
    this._warned = {};
    this._aim = null;
    this._stormy = false;

    city.on('reset', () => {
      this.clear();
      const st = this.stats;
      st.wrecked = st.powerOut = st.roadsBlocked = st.glass = st.poles = 0;
    });
    // a pole brought down by a storm takes the supply of the houses around it with it
    city.on('poleDown', (d) => {
      if (!this.list.length || !d) return;
      this.stats.poles++;
      const B = this.city.buildings;
      if (!B?.near || !B.setPower || !Number.isFinite(d.x + d.z)) return;
      this._hits.length = 0;
      for (const b of B.near(d.x, d.z, 45, this._hits)) if (b.power !== false && Math.random() < 0.6) B.setPower(b, false);
      this._hits.length = 0;
    });
    registerTornadoTool(city.app);
  }

  /** Storm objects alive right now (the same array the weather system reads). */
  get list() { return (this.city.weather.cyclones ??= []); }

  /**
   * Launch a storm at (x, z) moving with velocity (vx, vz) m/s.
   * type 'cyclone': category 0..5 (CATEGORIES), rm = eyewall radius in metres.
   * type 'tornado': category = EF number 0..5 (TORNADO_SCALE), rm = core radius (default from the table).
   */
  spawn({ x = 0, z = 0, vx = 10, vz = 0, category = 3, rm, type = 'cyclone' } = {}) {
    const tornado = type === 'tornado', table = tornado ? TORNADO_SCALE : CATEGORIES;
    const cat = Math.max(0, Math.min(table.length - 1, Math.round(category) || 0));
    const list = this.list;
    // every storm costs draw calls and field samples: the oldest makes room
    while (list.length >= MAX_STORMS) list.shift().dispose();
    const o = { x, z, vx, vz, vmax: table[cat].vmax, category: cat };
    let c;
    if (tornado) { o.rm = Math.max(12, Math.min(90, rm > 0 ? rm : table[cat].rm)); c = new Tornado(this, o); }
    else { o.rm = rm > 0 ? rm : 240; c = new Cyclone(this, o); }
    list.push(c);
    this.city.touched = true;
    return c;
  }

  /** Let the storms die down. With a type ('cyclone' | 'tornado') only those. */
  dissipate(type) { for (const c of this.list) if (!type || c.type === type) c.dying = true; }

  /** Remove every storm at once, with its clouds. */
  clear() {
    const list = this.list;
    for (const c of list) c.dispose();
    list.length = 0;
    const T = this.city.traffic;
    for (const o of this.thrown) { try { if (o.car.state === 'held') T?.remove?.(o.car); } catch { /* traffic was reset meanwhile */ } }
    this.thrown.length = 0;
    if (this._aim) this._aim.line.visible = false;
    this.stats.active = 0;
    this.stats.maxWind = this.city.weather.peakWind || 0;
    this._acc = 0;
    if (this._shadowPending) { this.city.shadowDirty = true; this._shadowPending = false; }
  }

  _kit() { return (this.kit ??= buildFunnelKit(this.city)); }

  update(dt, simDt) {
    const city = this.city, list = this.list;
    let peak = 0;
    for (const c of list) {
      c.step(simDt, dt);
      const v = c.vmax * c.strength + 0.5 * Math.hypot(c.vx, c.vz) * c.strength;
      if (v > peak) peak = v;
    }
    for (let i = list.length - 1; i >= 0; i--) if (list[i].dying && list[i].strength < 0.02) { list[i].dispose(); list.splice(i, 1); }
    if (this.kit) {
      this.kit.uT.value += simDt;
      const day = city.day ?? 1, k = 0.12 + 0.88 * day + (city.weather.flash || 0) * 0.8;
      this.kit.uLight.value.setRGB(k, k * (0.92 + 0.08 * day), k * (0.86 + 0.14 * day));
    }
    if (this.thrown.length) this._fly(simDt);

    const st = this.stats;
    st.active = list.length;
    st.maxWind = Math.max(city.weather.peakWind || 0, peak);        // the coarse scan of the weather map misses a narrow funnel
    this._powerT += dt;
    if (this._powerT > 1) { this._powerT = 0; this._countPower(); }
    if (this._shadowPending && city.time - this._shadowT > 1) { city.shadowDirty = true; this._shadowPending = false; this._shadowT = city.time; }
    if (!list.length) {
      // the last storm has gone: drivers who stopped for the wind move on
      if (this._stormy) {
        this._stormy = false;
        const cars = city.traffic?.cars;
        if (Array.isArray(cars)) for (const car of cars) if (car?.windStop) { car.windStop = false; if (car.state === 'frozen') car.state = 'drive'; }
      }
      return;
    }
    this._stormy = true;

    // damage runs about five times per simulated second, and never on consecutive frames
    this._acc += simDt; this._frames++;
    if (this._acc < 0.2 || this._frames < 3) return;
    const step = Math.min(this._acc, 2);
    this._acc = 0; this._frames = 0;
    this._damage(step);
  }

  // ------------------------------------------------------------------------------ damage

  _guard(name, fn) {
    try { fn(); } catch (e) { if (!this._warned[name]) { this._warned[name] = true; console.error('storm damage: ' + name, e); } }
  }

  _damage(dt) {
    const list = this.list;
    this._tick++;
    for (const c of list) { c.r20 = c.reach(20); c.r32 = c.reach(32); c.r40 = c.reach(40); }
    this._sfxLeft = 3;
    this._guard('buildings', () => this._buildings(dt, list));
    this._guard('trees', () => this._trees(dt, list));
    if (this._tick & 1) this._guard('props', () => this._props(dt * 2, list));
    this._guard('vehicles', () => this._vehicles(dt, list));
  }

  _within(x, z, list, key) {
    for (let i = 0; i < list.length; i++) {
      const c = list[i], r = c[key], dx = x - c.x, dz = z - c.z;
      if (r > 0 && dx * dx + dz * dz < r * r) return true;
    }
    return false;
  }

  _nearFocus(x, z, r) {
    const f = this.city.focus, dx = x - f.x, dz = z - f.z;
    return dx * dx + dz * dz < r * r;
  }

  _wind(x, z) {
    const w = this._w;
    w.x = 0; w.z = 0;
    return this.city.weather.windAt(x, z, w) || w;
  }

  _sfx(kind, x, z, gain) {
    const now = performance.now();
    if (now < this._sfxT[kind]) return;
    this._sfxT[kind] = now + (kind === 'glass' ? 220 : kind === 'crash' ? 300 : 150);
    this.city.emit('sfx', { kind, x, z, gain });
  }

  _buildings(dt, list) {
    const city = this.city, B = city.buildings;
    if (!B?.list || typeof B.setDamage !== 'function') return;
    let area = 0;
    for (const c of list) area += c.r20 * c.r20;
    const whole = !B.near || area * Math.PI > city.half * city.half * 1.6;
    let src = B.list;
    if (!whole) {
      // small storms: only the buildings around them (each once, even where two storms overlap)
      const cand = this._cand, hits = this._hits, tick = this._tick;
      cand.length = 0;
      for (const c of list) {
        if (!(c.r20 > 0)) continue;
        hits.length = 0;
        for (const b of B.near(c.x, c.z, c.r20, hits)) if (b._stormTick !== tick) { b._stormTick = tick; cand.push(b); }
      }
      hits.length = 0;
      src = cand;
    }
    // bounded work: with more candidates than the budget, a random 1-in-K sample gets K times the dose
    const K = Math.max(1, Math.ceil(src.length / this.maxB)), dtE = dt * K;
    for (let i = (Math.random() * K) | 0; i < src.length; i += K) {
      const b = src[i];
      if (!b || b.state === 'destroyed') continue;
      if (whole && !this._within(b.cx, b.cz, list, 'r20')) continue;
      this._hitBuilding(b, dtE);
    }
  }

  /** One building under the storm for `dt` seconds: cladding first, then the structure. */
  _hitBuilding(b, dt) {
    const city = this.city, B = city.buildings, debris = city.debris;
    const w = this._wind(b.cx, b.cz), ws = Math.hypot(w.x, w.z);
    const str = b.strength > 5 ? b.strength : 50;
    if (ws < str * 0.45) return;
    // tall buildings stand in faster air; a taller neighbour upwind takes some of it
    const h = b.h || 6;
    let V = ws * Math.min(1.32, Math.max(0.88, Math.pow(h / 10, 0.11)));
    if (V > str * 0.6 && B.at) {
      const d = (Math.sqrt(b.area || 100) * 0.5 + 14) / (ws || 1);
      const nb = B.at(b.cx - w.x * d, b.cz - w.z * d);
      if (nb && nb !== b && nb.state !== 'destroyed' && nb.top > b.top + 4) V *= 0.85;
    }
    const ratio = V / str;
    if (ratio < 0.6) return;

    // supply lines go before the building does
    if (b.power !== false && ratio > 0.7 && B.setPower) {
      const e = (ratio - 0.7) / 0.3;
      if (Math.random() < 1 - Math.exp(-dt * 0.4 * e * e)) B.setPower(b, false);
    }

    // below its strength a building only loses windows, cladding and roof sheets (capped);
    // above it the structure fails at a rate that grows with the wind pressure (~ v squared)
    const d0 = b.damage || 0;
    const cap = ratio >= 1 ? 0.3 : 0.3 * Math.pow((ratio - 0.6) / 0.4, 1.2);
    let add = 0;
    if (d0 < cap) add += (cap - d0) * Math.min(1, dt * 0.55 * (0.7 + Math.random() * 0.6));
    if (ratio > 1) add += 0.2 * (ratio * ratio - 1) * dt * (0.7 + Math.random() * 0.6);

    // tin sheds lose the whole roof early
    const tin = b.kind === 'shed' || str < 36;
    const sq = Math.sqrt(b.area || 100), near = this._nearFocus(b.cx, b.cz, 450);
    if (tin && ratio > 0.7 && !(b._roofGone && d0 > 0.01)) {
      b._roofGone = true;
      if (d0 < 0.22) add = Math.max(add, 0.22 - d0);
      debris?.spawn(b.cx, b.top + 0.5, b.cz, Math.min(near ? 9 : 5, 3 + Math.round(sq / 3)), 'tin', sq * 0.8);
      if (near) this._sfx('crash', b.cx, b.cz, 0.35);
    }

    // small doses are saved up so the mesh is not rebuilt for nothing
    const pend = (b._pend || 0) + add;
    if (pend < 0.015 && d0 + pend < 1) { b._pend = pend; return; }
    b._pend = 0;
    const before = b.state, top0 = b.top;
    const got = B.setDamage(b, d0 + pend) || 0;
    const inc = Math.max(got, (b.damage || 0) - d0);
    if (!(inc > 0)) return;
    const dmg = b.damage || 0;

    if (debris) {
      const n = Math.min(near ? 9 : 4, 1 + Math.round(inc * sq * 1.8));
      debris.spawn(b.cx, b.top + 0.6, b.cz, n, tin ? 'tin' : dmg < 0.5 ? 'roof' : Math.random() < 0.6 ? 'rubble' : 'plank', sq * 0.8);
      if (near && dmg > 0.3 && Math.random() < 0.5) debris.spawn(b.cx, b.top + 0.6, b.cz, 2, Math.random() < 0.5 ? 'plank' : 'sign', sq * 0.8);
    }
    // windows blow in / out while there is still a facade to speak of
    if (d0 < 0.7) {
      const broken = Math.max(1, Math.round(inc * 25 * Math.min(12, b.floors || 1)));
      this.stats.glass += broken;
      if (near && this._sfxLeft > 0) {
        this._sfxLeft--;
        // somewhere along a wall, a little outside it
        let px = b.cx, pz = b.cz;
        const ring = b.ring;
        if (ring && ring.length >= 6) {
          const i = ((Math.random() * (ring.length >> 1)) | 0) * 2, j = (i + 2) % ring.length, t = Math.random();
          px = ring[i] + (ring[j] - ring[i]) * t; pz = ring[i + 1] + (ring[j + 1] - ring[i + 1]) * t;
          const ox = px - b.cx, oz = pz - b.cz, ol = Math.hypot(ox, oz) || 1;
          px += (ox / ol) * 1.5; pz += (oz / ol) * 1.5;
        }
        debris?.spawn(px, (b.base ?? b.top - h) + h * (0.3 + Math.random() * 0.6), pz, Math.min(7, 2 + (broken >> 1)), 'glass', 2.5);
        this._sfx('glass', px, pz, Math.min(1, 0.35 + broken * 0.04));
      }
    }
    if (b.state === 'destroyed' && before !== 'destroyed') {
      if (debris?.collapse) debris.collapse(b);
      else debris?.spawn(b.cx, (b.base ?? b.top) + 3, b.cz, Math.min(26, 6 + Math.round(sq)), 'rubble', sq * 1.3);
      this._sfx('collapse', b.cx, b.cz, Math.min(1.1, 0.55 + ((b.area || 100) * (b.h0 || h)) / 40000));
    }
    if (before !== b.state || top0 !== b.top) this._shadowPending = true;
  }

  _trees(dt, list) {
    const city = this.city, trees = city.trees, debris = city.debris, roads = city.roads;
    if (!trees?.near || typeof trees.fell !== 'function') return;
    const hits = this._hits;
    for (const c of list) {
      if (!(c.r20 > 0)) continue;
      hits.length = 0;
      const found = trees.near(c.x, c.z, Math.min(c.r20, city.half * 2.2), hits) || hits;
      const K = Math.max(1, Math.ceil(found.length / (this.maxB * 0.6))), dtE = dt * K;
      for (let i = (Math.random() * K) | 0; i < found.length; i += K) {
        const t = found[i];
        if (!t || t.fallen || t.removed) continue;
        const w = this._wind(t.x, t.z), V = Math.hypot(w.x, w.z), str = t.strength > 5 ? t.strength : 35;
        if (V < str) continue;
        // the longer and harder it blows, the surer the roots give way
        if (Math.random() > 1 - Math.exp(-dtE * (0.5 + 3 * (V / str - 1)))) continue;
        const wx = w.x, wz = w.z;
        if (trees.fell(t, wx, wz) === false) continue;
        const size = t.s || 1, ty = t.y ?? city.heightAt(t.x, t.z);
        if (debris && this._nearFocus(t.x, t.z, 500)) debris.spawn(t.x, ty + 4 * size, t.z, 3, 'leaf', 3);
        // a trunk or crown across the carriageway closes the street
        if (!roads?.nearest || !roads.setBlocked) continue;
        const reach = 4.5 * size, road = roads.nearest(t.x + (wx / V) * reach, t.z + (wz / V) * reach, 12, true);
        if (road && road.seg && !road.seg.blocked && road.dist < (road.seg.width || 7) * 0.5 + 1 && Math.random() < 0.3 + 0.3 * Math.min(1.5, size)) {
          roads.setBlocked(road.seg, true, road.s, 'fallen tree');
          this.stats.roadsBlocked++;
        }
      }
    }
    hits.length = 0;
  }

  /** Lamp posts, signs, poles: knocked over zone by zone where the wind tops ~40 m/s. */
  _props(dt, list) {
    const city = this.city, P = city.props;
    if (typeof P?.topple !== 'function') return;
    for (const c of list) {
      if (!(c.r40 > 0)) continue;
      const tornado = c.type === 'tornado';
      for (let i = tornado ? 1 : 2; i > 0; i--) {
        const th = Math.random() * TAU;
        const r = tornado ? c.rm * (0.3 + Math.random() * 0.9) : c.rm * 0.8 + Math.random() * Math.max(0, Math.min(c.r40, city.half * 1.5) - c.rm * 0.8);
        const x = c.x + Math.cos(th) * r, z = c.z + Math.sin(th) * r;
        if (!city.inside(x, z)) continue;
        const w = this._wind(x, z), V = Math.hypot(w.x, w.z);
        if (V < 40) continue;
        const radius = tornado ? Math.max(18, c.rm) : Math.min(150, Math.max(40, c.rm * 0.3));
        P.topple(x, z, radius, w.x / V, w.z / V, Math.min(0.85, (V - 34) / 45) * Math.min(1, dt * 1.5));
      }
    }
  }

  _vehicles(dt, list) {
    const city = this.city, traffic = city.traffic, debris = city.debris;
    const cars = traffic?.cars;
    if (!Array.isArray(cars)) return;
    // with a lot of traffic every other vehicle is looked at per pass, for twice the time
    const K = cars.length > 500 ? 2 : 1;
    dt *= K;
    for (let i = cars.length - 1 - (K > 1 ? this._tick & 1 : 0); i >= 0; i -= K) {
      const car = cars[i];
      if (!car || !car.edge) continue;
      if (!car.windStop && !this._within(car.x, car.z, list, 'r32')) continue;
      const w = this._wind(car.x, car.z), V = Math.hypot(w.x, w.z);
      // drivers pull up in violent wind and move on when it eases
      if (car.state === 'drive' && V > 32) { car.state = 'frozen'; car.windStop = true; }
      else if (car.windStop && car.state === 'frozen' && V < 22) { car.state = 'drive'; car.windStop = false; }
      else if (car.windStop && car.state !== 'frozen') car.windStop = false;
      if (car.state === 'wreck' || car.state === 'held' || car.state === 'gone') continue;
      const heavy = car.kind === 'bus' || car.kind === 'truck';
      const limit = traffic.windLimit?.(car) ?? 52 + (heavy ? 14 : 0);
      if (V < limit) continue;
      if (Math.random() > 1 - Math.exp(-dt * 0.3 * (1 + (V - limit) / 10))) continue;
      const wx = w.x, wz = w.z;
      // close to a funnel light vehicles are picked up and thrown; elsewhere the gust rolls them over
      let tor = null;
      if (!heavy) for (const c of list) if (c.type === 'tornado' && Math.hypot(car.x - c.x, car.z - c.z) < c.rm * 1.7) { tor = c; break; }
      if (tor && this._toss(car, wx, wz)) continue;
      car.state = 'wreck'; car.windStop = false; car.v = 0;
      car.roll = (Math.random() < 0.5 ? 1 : -1) * (1.2 + Math.random() * 1.9);
      this.stats.wrecked++;
      if (debris) {
        debris.spawn(car.x, car.y + 1, car.z, 4, 'car', 3, car.color);
        if (this._nearFocus(car.x, car.z, 400)) debris.spawn(car.x, car.y + 1.2, car.z, 3, 'glass', 2);
      }
      city.emit('carWreck', { car });
    }
  }

  /** A tornado lifts a vehicle out of the traffic; it flies as a body of its own until it lands. */
  _toss(car, wx, wz) {
    const T = this.city.traffic;
    if (this.thrown.length >= 5 || typeof T.hold !== 'function' || typeof T.moveHeld !== 'function' || typeof T.remove !== 'function') return false;
    try { T.hold(car); } catch { return false; }
    if (car.state !== 'held') return false;
    car.windStop = false;
    this.stats.wrecked++;
    this.thrown.push({ car, x: car.x, y: car.y, z: car.z, vx: wx * 0.35, vy: 8 + Math.random() * 8, vz: wz * 0.35, spin: (Math.random() - 0.5) * 7, t: 0 });
    return true;
  }

  _fly(simDt) {
    const city = this.city, T = city.traffic, list = this.list, debris = city.debris;
    const h = Math.min(simDt, 0.1);
    for (let i = this.thrown.length - 1; i >= 0; i--) {
      const o = this.thrown[i], car = o.car;
      // someone else took it (grab tool, traffic reset)
      if (car.state !== 'held' || !T?.moveHeld) { this.thrown.splice(i, 1); continue; }
      if (h <= 0) continue;
      try {
        const ground = city.heightAt(o.x, o.z), above = o.y - ground;
        const w = this._wind(o.x, o.z);
        let up = 0;
        for (const c of list) up += c.liftAt(o.x, o.z, above);
        up *= Math.max(0, 1 - above / 60);                      // a car is thrown, not carried up into the cloud
        const rx = w.x - o.vx, ry = up - o.vy, rz = w.z - o.vz;
        const f = Math.min(0.85, 0.006 * Math.sqrt(rx * rx + ry * ry + rz * rz) * h);
        o.vx += rx * f; o.vy += ry * f - 9.81 * h; o.vz += rz * f;
        o.x += o.vx * h; o.y += o.vy * h; o.z += o.vz * h;
        o.t += h;
        car.head = (car.head || 0) + o.spin * h;
        const g2 = city.heightAt(o.x, o.z);
        if ((o.y <= g2 + 0.3 && o.t > 0.4) || o.t > 30 || !city.inside(o.x, o.z, -150)) {
          // comes down as a wreck: on a street if it lands on one, otherwise as a hulk in the open
          this.thrown.splice(i, 1);
          const road = city.roads?.nearest?.(o.x, o.z, 9, true);
          let placed = false;
          if (road && typeof T.drop === 'function') placed = !!T.drop(car, o.x, o.z, true);
          if (placed) { car.state = 'wreck'; car.v = 0; car.roll = (Math.random() < 0.5 ? 1 : -1) * (1.3 + Math.random() * 1.8); }
          else {
            car.x = o.x; car.y = g2; car.z = o.z;
            T.remove(car);
            if (city.inside(o.x, o.z)) debris?.spawn(o.x, g2 + 0.7, o.z, 1, 'wreck', 0, car.color);
          }
          if (debris && city.inside(o.x, o.z)) {
            debris.spawn(o.x, g2 + 1, o.z, 5, 'car', 3, car.color);
            debris.spawn(o.x, g2 + 1, o.z, 3, 'glass', 2);
          }
          city.emit('carWreck', { car });
        } else T.moveHeld(car, o.x, o.y, o.z);
      } catch (e) {
        this.thrown.splice(i, 1);
        if (!this._warned.toss) { this._warned.toss = true; console.error('storm: thrown vehicle', e); }
      }
    }
  }

  /** The sea (or lake, or river) is driven ashore ahead of a cyclone. */
  _surge(c) {
    const W = this.city.water;
    if (typeof W?.surge !== 'function') return;
    try {
      // only where there is standing water to push
      if (W.perm && typeof W.perm.some === 'function' && !W.perm.some((v) => v > 0)) return;
      const sp = Math.hypot(c.vx, c.vz) || 1;
      W.surge(c.vx / sp, c.vz / sp, 0.6 + c.category * 0.55, Math.max(40, Math.min(240, (c.rm * 6) / sp)));
    } catch (e) { console.warn('storm surge failed', e); }
  }

  _countPower() {
    const l = this.city.buildings?.list;
    if (!l) return;
    let out = 0;
    for (let i = 0; i < l.length; i++) if (l[i].power === false) out++;
    this.stats.powerOut = out;
  }

  // -------------------------------------------------------------------------- aiming arrow

  _aimStart(g, radius) {
    let a = this._aim;
    if (!a) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array((3 + 28) * 6), 3));
      const line = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0xffb347, depthTest: false, transparent: true }));
      line.renderOrder = 91; line.frustumCulled = false;
      this.city.group.add(line);
      a = this._aim = { line, ax: 0, az: 0, bx: 0, bz: 0, r: 40, on: false };
    }
    a.ax = a.bx = g.x; a.az = a.bz = g.z; a.r = Math.max(24, radius * 2); a.on = true;
    a.line.visible = true;
    this._aimDraw();
  }

  _aimMove(g) {
    const a = this._aim;
    if (!a?.on) return;
    a.bx = g.x; a.bz = g.z;
    this._aimDraw();
  }

  _aimEnd(g) {
    const a = this._aim;
    if (!a?.on) return null;
    if (g) { a.bx = g.x; a.bz = g.z; }
    a.on = false;
    a.line.visible = false;
    return a;
  }

  _aimDraw() {
    const a = this._aim, attr = a.line.geometry.attributes.position, p = attr.array;
    const y = this.city.heightAt(a.ax, a.az) + 6;
    let dx = a.bx - a.ax, dz = a.bz - a.az;
    const L = Math.hypot(dx, dz) || 1;
    dx /= L; dz /= L;
    const hl = Math.min(50, L * 0.3), hw = Math.min(24, L * 0.15), hx = a.bx - dx * hl, hz = a.bz - dz * hl;
    let o = 0;
    const seg = (x0, z0, x1, z1) => { p[o++] = x0; p[o++] = y; p[o++] = z0; p[o++] = x1; p[o++] = y; p[o++] = z1; };
    seg(a.ax, a.az, a.bx, a.bz);
    seg(a.bx, a.bz, hx - dz * hw, hz + dx * hw);
    seg(a.bx, a.bz, hx + dz * hw, hz - dx * hw);
    for (let i = 0; i < 28; i++) {
      const t0 = (i / 28) * TAU, t1 = ((i + 1) / 28) * TAU;
      seg(a.ax + Math.cos(t0) * a.r, a.az + Math.sin(t0) * a.r, a.ax + Math.cos(t1) * a.r, a.az + Math.sin(t1) * a.r);
    }
    attr.needsUpdate = true;
  }

  dispose() {
    for (const c of this.list) c.dispose();
    this.list.length = 0;
    this.thrown.length = 0;
    this.spiral?.dispose();
    if (this.kit) { this.kit.funnelGeo.dispose(); this.kit.skirtGeo.dispose(); this.kit.mat.dispose(); this.kit.deckTex.dispose(); }
  }
}
