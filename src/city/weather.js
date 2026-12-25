// Local weather over the simulated patch: a gusty wind field, drifting clouds with ground shadows,
// rain cells, wet ground that dries, flood silt, fog and lightning. Storms (cyclone module) plug
// into the same fields. The rain, splashes, litter and the lightning bolt are drawn by wxfx.js.
import * as THREE from 'three/webgpu';
import {
  texture, uv, vec2, vec3, vec4, float, uniform, instancedBufferAttribute, varying, sin, cos, mix, max, smoothstep, clamp, length,
} from 'three/tsl';
import { smoothNoise } from './lib/textures.js';
import { WxFx } from './wxfx.js';

export const WMAP = 64;            // weather map resolution (cells per side)

// Gust fronts: three plane waves that travel downwind. Wavelength (m), heading relative to the
// wind (rad), weight and an extra angular speed (rad/s) so the air still pulses when it is calm.
const GUST_LEN = [380, 210, 120], GUST_OFF = [0.3, -0.55, 0.95], GUST_W = [0.12, 0.23, 0.41];
const G0 = 0.5, G1 = 0.33, G2 = 0.22;
const GUST_DEFAULT = 0.5;
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const TAU = Math.PI * 2;

function puffTexture() {
  const S = 128, c = document.createElement('canvas'); c.width = c.height = S;
  const g = c.getContext('2d');
  g.clearRect(0, 0, S, S);
  // silhouette: a lumpy blob built from overlapping soft discs
  for (let i = 0; i < 26; i++) {
    const a = Math.random() * 6.28, r = Math.random() * 26, rad = 16 + Math.random() * 26;
    const x = S / 2 + Math.cos(a) * r, y = S / 2 + Math.sin(a) * r * 0.8;
    const grd = g.createRadialGradient(x, y, 0, x, y, rad);
    grd.addColorStop(0, 'rgba(255,255,255,0.34)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, S, S);
  }
  // billows: small bright crowns with greyer rims, painted only where the cloud already is
  g.globalCompositeOperation = 'source-atop';
  for (let i = 0; i < 46; i++) {
    const a = Math.random() * 6.28, r = Math.sqrt(Math.random()) * 36, rad = 7 + Math.random() * 13;
    const x = S / 2 + Math.cos(a) * r, y = S / 2 + Math.sin(a) * r * 0.8;
    const grd = g.createRadialGradient(x, y, 0, x, y, rad);
    grd.addColorStop(0, 'rgba(255,255,255,0.5)');
    grd.addColorStop(0.65, 'rgba(232,235,240,0.22)');
    grd.addColorStop(1, 'rgba(168,174,188,0.3)');
    g.fillStyle = grd;
    g.beginPath(); g.arc(x, y, rad, 0, 6.283); g.fill();
  }
  return new THREE.CanvasTexture(c);
}

/** Top view of a cyclone: dense eyewall, clear eye, three spiral rain bands. */
export function spiralTexture(spin) {
  const S = 512, c = document.createElement('canvas'); c.width = c.height = S;
  const g = c.getContext('2d');
  const blob = (x, y, r, a, v) => {
    const grd = g.createRadialGradient(x, y, 0, x, y, r);
    grd.addColorStop(0, `rgba(${v},${v},${v + 4},${a})`);
    grd.addColorStop(1, `rgba(${v},${v},${v + 4},0)`);
    g.fillStyle = grd;
    g.fillRect(x - r, y - r, r * 2, r * 2);
  };
  const R = S / 2, rm = R / 4.9;                       // texture spans 4.9 eyewall radii
  // outer bands
  for (let i = 0; i < 1500; i++) {
    const arm = i % 3, t = Math.pow(Math.random(), 0.8);
    const r = (1.45 + t * 3.2) * rm + (Math.random() - 0.5) * rm * 0.55;
    const th = (arm / 3) * 6.283 - spin * Math.log(r / rm) * 2.6 + (Math.random() - 0.5) * 0.42;
    blob(R + Math.cos(th) * r, R + Math.sin(th) * r, rm * (0.22 + Math.random() * 0.3), 0.16 * (1 - t * 0.6), 205 + Math.random() * 40);
  }
  // thin veil between the arms
  for (let i = 0; i < 260; i++) { const r = (1.2 + Math.random() * 3) * rm, th = Math.random() * 6.283; blob(R + Math.cos(th) * r, R + Math.sin(th) * r, rm * 0.5, 0.035, 215); }
  // eyewall
  for (let i = 0; i < 520; i++) {
    const r = (0.78 + Math.random() * 0.75) * rm, th = Math.random() * 6.283;
    blob(R + Math.cos(th) * r, R + Math.sin(th) * r, rm * (0.16 + Math.random() * 0.2), 0.22, 175 + Math.random() * 60);
  }
  // punch out the eye and fade the rim
  g.globalCompositeOperation = 'destination-out';
  let grd = g.createRadialGradient(R, R, 0, R, R, rm * 0.78);
  grd.addColorStop(0, 'rgba(0,0,0,1)'); grd.addColorStop(0.6, 'rgba(0,0,0,0.95)'); grd.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grd; g.fillRect(0, 0, S, S);
  grd = g.createRadialGradient(R, R, R * 0.8, R, R, R);
  grd.addColorStop(0, 'rgba(0,0,0,0)'); grd.addColorStop(1, 'rgba(0,0,0,1)');
  g.fillStyle = grd; g.fillRect(0, 0, S, S);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** A lumpy thundercloud seen from above: towers in the middle, a thinner anvil around them. */
function stormTexture() {
  const S = 256, c = document.createElement('canvas'); c.width = c.height = S;
  const g = c.getContext('2d');
  const blob = (x, y, rad, v, a) => {
    const grd = g.createRadialGradient(x, y, 0, x, y, rad);
    grd.addColorStop(0, `rgba(${v},${v},${v + 6},${a})`); grd.addColorStop(1, `rgba(${v},${v},${v + 6},0)`);
    g.fillStyle = grd; g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  };
  for (let i = 0; i < 240; i++) {
    const a = Math.random() * 6.283, r = Math.sqrt(Math.random()) * S * 0.36;
    blob(S / 2 + Math.cos(a) * r, S / 2 + Math.sin(a) * r, 14 + Math.random() * 30, 128 + Math.random() * 70, 0.3);
  }
  // brighter convective tops over the core
  for (let i = 0; i < 70; i++) {
    const a = Math.random() * 6.283, r = Math.sqrt(Math.random()) * S * 0.24;
    blob(S / 2 + Math.cos(a) * r, S / 2 + Math.sin(a) * r, 6 + Math.random() * 12, 205 + Math.random() * 45, 0.3);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** Option rows added to the Rainstorm tool (once per page; tools.js is not ours to edit). */
function registerControls(app) {
  if (!app || app._wxControls) return;
  app._wxControls = true;
  app.toolExtras ??= {};
  (app.toolExtras.rain ??= []).push((city, ui) => {
    const w = () => (city || app.city)?.weather;
    const touch = () => { const c = city || app.city; if (c) c.touched = true; };
    const fromDeg = () => { const x = w(); return x ? (Math.round((((x.wind.dir + Math.PI) * 180) / Math.PI) / 15) * 15) % 360 : 0; };
    return [
      ui.slider('Fog / haze', () => w()?.fog ?? 0, 0, 1, 0.05, (v) => Math.round(v * 100) + '%', (v) => { const x = w(); if (x) { x.fog = v; touch(); } }),
      ui.slider('Wind speed', () => Math.round(w()?.wind.speed ?? 3), 0, 35, 1, (v) => `${Math.round(v)} m/s · ${Math.round(v * 3.6)} km/h`, (v) => { w()?.setWind(v); touch(); }),
      ui.slider('Wind direction', fromDeg, 0, 345, 15, (v) => 'from ' + COMPASS[Math.round(v / 45) % 8], (v) => { w()?.setWind(null, (v * Math.PI) / 180 + Math.PI); touch(); }),
      ui.slider('Gustiness', () => w()?.gust ?? GUST_DEFAULT, 0, 1, 0.05, (v) => Math.round(v * 100) + '%', (v) => { const x = w(); if (x) x.gust = v; }),
    ];
  });
}

export class Weather {
  constructor(city) {
    this.city = city;
    const half = this.half = city.half;
    const q = city.app.quality.tier;

    // ---- fields -------------------------------------------------------------------
    // `wind` is what the user asked for; `ambient` is what blows right now (it eases towards the
    // base wind and wanders around it). dir = compass bearing the air moves TOWARDS (0 north, pi/2 east).
    this._calm = { dir: Math.random() * TAU, speed: 2 + Math.round(Math.random() * 3) };
    this.wind = { dir: this._calm.dir, speed: this._calm.speed };
    this.ambient = { dir: this.wind.dir, speed: this.wind.speed };
    this.gust = GUST_DEFAULT;        // 0..1 gustiness (0 = steady wind)
    this.gustNow = 0;                // gust signal at the view centre right now, about -0.7..1.4
    this.fog = 0;                    // 0..1 extra fog / haze (city.js turns it into density)
    this.cells = [];                 // rain cells placed by the user
    this.cyclones = [];              // storm objects, owned by the cyclone system
    this.peakWind = 0;
    this.maxRain = 0;
    this.flash = 0;
    this.lastStrike = null;          // { x, z, y, power, time } of the latest lightning strike
    this.cloudiness = 0.35;          // fair-weather cloud amount 0..1
    this._w = { x: 0, z: 0 };
    this._w2 = { x: 0, z: 0 };
    this._v = new THREE.Vector3();
    this._ax = Math.sin(this.ambient.dir) * this.ambient.speed;
    this._az = -Math.cos(this.ambient.dir) * this.ambient.speed;
    this._wph = [Math.random() * TAU, Math.random() * TAU, Math.random() * TAU, Math.random() * TAU];
    this._gk = new Float32Array(6);                  // gust wave vectors (x, z) x 3
    this._gph = new Float32Array([Math.random() * TAU, Math.random() * TAU, Math.random() * TAU]);
    this._gt = [0, 1, 2, 3].map(() => new Float32Array(3 * WMAP));   // sin / cos tables for the wind map
    this._sw = new Float32Array((WMAP / 2 + 1) * (WMAP / 2 + 1) * 2); // storm wind on every other cell corner
    this._setGustWaves(0);

    this.map = new Uint8Array(WMAP * WMAP * 4);      // R rain, G cloud shadow, B wetness, A flood silt
    this.rain = new Float32Array(WMAP * WMAP);       // mm/h
    this.shadow = new Float32Array(WMAP * WMAP);
    this.wet = new Float32Array(WMAP * WMAP);
    this.mud = new Float32Array(WMAP * WMAP);
    this.windSpd = new Float32Array(WMAP * WMAP);    // wind speed per cell (m/s), refreshed with the wind map
    this.gustMap = new Float32Array(WMAP * WMAP);    // gust signal per cell (see gustAt), refreshed with the wind map
    this._wet2 = new Float32Array(WMAP * WMAP);
    this.tex = city.weatherTex;
    this.tex.image.data = this.map;

    // ---- cloud puffs (camera-facing sprites) ---------------------------------------
    const P = this.maxPuffs = q === 'low' ? 260 : q === 'medium' ? 420 : 700;
    this.puffPos = new Float32Array(P * 3);
    this.puffInfo = new Float32Array(P * 4);         // size, alpha, shade, rotation
    this.posAttr = new THREE.InstancedBufferAttribute(this.puffPos, 3).setUsage(THREE.DynamicDrawUsage);
    this.infoAttr = new THREE.InstancedBufferAttribute(this.puffInfo, 4).setUsage(THREE.DynamicDrawUsage);
    this.cloudLight = uniform(new THREE.Color(1, 1, 1));
    this.uSunScr = uniform(new THREE.Vector2());     // Sun direction on screen (right, up), scaled by daylight
    const pm = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false, fog: false });
    const info = instancedBufferAttribute(this.infoAttr, 'vec4');
    const pPos = instancedBufferAttribute(this.posAttr, 'vec3');
    pm.positionNode = pPos;
    // Puffs close to the lens would each cover the whole screen (very costly to blend, and they
    // would hide the city), so they shrink away to nothing as the camera approaches.
    const toCam = city.uCam.sub(pPos);
    const camDist = length(toCam);
    const nearFade = smoothstep(150.0, 600.0, camDist);
    pm.scaleNode = info.x.mul(nearFade);
    pm.rotationNode = info.w;
    this.puffTex = puffTexture();
    // Everything per puff is worked out once in the vertex shader: these sprites cover many pixels.
    const vLook = varying(vec2(info.y.mul(nearFade), info.z));                              // alpha, shade
    const vRot = varying(vec2(sin(info.w), cos(info.w)));
    const vElev = varying(clamp(toCam.y.div(max(camDist, float(1.0))).mul(1.7), -1.0, 1.0)); // +1 seen from above, -1 from below
    const p = uv().sub(0.5).mul(2.0);
    const up = p.x.mul(vRot.x).add(p.y.mul(vRot.y));          // screen-up inside the (rotated) sprite, -1..1
    const right = p.x.mul(vRot.y).sub(p.y.mul(vRot.x));
    const side = vElev.abs().oneMinus();                      // 1 when the cloud is seen side-on
    const t = texture(this.puffTex, uv());
    // sunlit crown over a grey base: from above only the crown shows, from below only the base
    const crown = smoothstep(-0.55, 0.35, up.mul(side).add(vElev));
    const sunSide = right.mul(this.uSunScr.x).add(up.mul(this.uSunScr.y)).add(1.0);
    // (the canvas is black where it is empty; keep that out of the soft edges)
    const tint = mix(vec3(1.0), t.rgb, smoothstep(0.02, 0.3, t.a));
    pm.colorNode = vec4(this.cloudLight.mul(tint).mul(vLook.y).mul(mix(float(0.5), float(1.0), crown)).mul(sunSide), 1.0);
    // side-on, the underside is cut flat like a real cumulus base
    pm.opacityNode = t.a.mul(vLook.x).mul(mix(float(1.0), smoothstep(-0.85, -0.3, up), side));
    this.puffs = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), pm, P);
    this.puffs.frustumCulled = false;
    this.puffs.renderOrder = 30;
    this.puffs.count = 0;
    city.group.add(this.puffs);

    // Storm decks are single flat layers (one quad each): big clouds made of many sprites
    // would repaint the screen dozens of times, which integrated GPUs cannot afford.
    this.stormTex = stormTexture();
    this.decks = [];

    // fair-weather cumulus: each cloud is a handful of puffs
    this.clouds = [];
    const nClouds = q === 'low' ? 8 : q === 'medium' ? 12 : 18;
    for (let i = 0; i < nClouds; i++) this.clouds.push(this._makeCloud((Math.random() * 2 - 1) * half * 1.3, (Math.random() * 2 - 1) * half * 1.3));

    // ---- rain, splashes, litter, lightning bolt (GPU) -----------------------------------
    // kept for older callers; the streak shader now reads the wind map instead
    this.uRainT = uniform(0);
    this.uFocus = uniform(new THREE.Vector3());
    this.uRainWind = uniform(new THREE.Vector3());
    this.fx = new WxFx(city, this);
    this.streaks = this.fx.streaks;

    this._mapT = 0; this._simAcc = 0; this._windDue = false;
    this._ltGap = 0; this._flashK = 1;
    this._rebuildMap(0);
    this._rebuildWind();

    registerControls(city.app);
    city.on?.('reset', () => this.reset());
  }

  // ---- wind ---------------------------------------------------------------------------

  /**
   * Base ambient wind. `speedMs` in m/s (null keeps it), `dirRad` = compass bearing the air moves
   * towards (0 = north, pi/2 = east; omit to keep). The wind eases over a few seconds.
   */
  setWind(speedMs, dirRad) {
    if (speedMs != null && Number.isFinite(+speedMs)) this.wind.speed = Math.max(0, +speedMs);
    if (dirRad != null && Number.isFinite(+dirRad)) this.wind.dir = ((+dirRad % TAU) + TAU) % TAU;
  }

  _setGustWaves(simDt) {
    const a = this.ambient, k = this._gk, ph = this._gph;
    // fronts run ahead of the mean wind, and faster when a storm is about
    const adv = Math.max(6, a.speed * 1.6) + Math.min(25, this.peakWind * 0.35);
    for (let i = 0; i < 3; i++) {
      const d = a.dir + GUST_OFF[i], kk = TAU / GUST_LEN[i];
      k[i * 2] = Math.sin(d) * kk; k[i * 2 + 1] = -Math.cos(d) * kk;
      ph[i] = (ph[i] + (kk * adv * Math.cos(GUST_OFF[i]) + GUST_W[i]) * simDt) % TAU;
    }
  }

  /** Gust signal at a point: about -0.7 (lull) .. 1.4 (gust front). */
  gustAt(x, z) {
    const k = this._gk, p = this._gph;
    const n = G0 * Math.sin(k[0] * x + k[1] * z - p[0]) + G1 * Math.sin(k[2] * x + k[3] * z - p[1]) + G2 * Math.sin(k[4] * x + k[5] * z - p[2]);
    return n > 0 ? n * 1.3 : n * 0.7;
  }

  /** Adds the wind of every storm at (x, z) to out. */
  _stormWind(x, z, out) {
    const list = this.cyclones;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (c.windInto) { c.windInto(x, z, out); continue; }
      if (!c.speedAt) continue;
      const dx = x - c.x, dz = z - c.z, r = Math.sqrt(dx * dx + dz * dz) || 1e-3;
      const v = c.speedAt(r), spin = c.spin ?? 1;
      // tangential flow turned 22 degrees inwards (air spirals into the eye)
      const tx = (-dz / r) * spin, tz = (dx / r) * spin;
      out.x += (tx * 0.927 - (dx / r) * 0.375) * v + (c.vx || 0) * 0.5;
      out.z += (tz * 0.927 - (dz / r) * 0.375) * v + (c.vz || 0) * 0.5;
    }
  }

  // ---- queries ------------------------------------------------------------------------

  /**
   * Wind vector (m/s) at a point, gusts and storms included. The returned object is reused.
   * Called for every person, bird and piece of debris each frame, so the gust comes from the
   * 10 Hz map (one lookup) unless `exact` asks for the smooth analytic value.
   */
  windAt(x, z, out = this._w, exact = false) {
    out.x = this._ax; out.z = this._az;
    if (this.cyclones.length) this._stormWind(x, z, out);
    const g = this.gust;
    if (g > 0) {
      const n = exact ? this.gustAt(x, z) : this.gustMap[this._cell(x, z)];
      // gusts are relatively strongest in a light breeze, but gain metres per second with the wind
      const sp = Math.sqrt(out.x * out.x + out.z * out.z);
      const f = 1 + g * (0.55 - 0.33 * (sp > 45 ? 1 : sp / 45)) * n;
      out.x *= f; out.z *= f;
    }
    return out;
  }

  windSpeedAt(x, z) { const w = this.windAt(x, z); return Math.sqrt(w.x * w.x + w.z * w.z); }

  _cell(x, z) {
    const i = Math.min(WMAP - 1, Math.max(0, (((x + this.half) / (2 * this.half)) * WMAP) | 0));
    const j = Math.min(WMAP - 1, Math.max(0, (((z + this.half) / (2 * this.half)) * WMAP) | 0));
    return j * WMAP + i;
  }

  /** Rain intensity in mm/h. */
  rainAt(x, z) { return this.rain[this._cell(x, z)]; }

  /** Storm cloud cover overhead, 0..1 (rain cells, storm decks, fog). */
  overcastAt(x, z) {
    let o = 0;
    for (const c of this.cells) {
      const d = Math.hypot(x - c.x, z - c.z) / (c.r * 1.35);
      if (d >= 1) continue;
      const v = Math.min(1, (1 - d * d * d) * 1.4) * Math.min(1, (c.cloud?.deck?.userData.opacity.value ?? 0.9) / 0.85);
      if (v > o) o = v;
    }
    for (const s of this.cyclones) {
      let v;
      if (s.overcastAt) v = s.overcastAt(x, z);
      else { const d = Math.hypot(x - s.x, z - s.z) / ((s.rm || 200) * 4.7); v = d < 1 ? Math.min(1, (1 - d) * 3) * (s.strength ?? 1) : 0; }
      if (v > o) o = v;
    }
    o = Math.max(o, this.fog * 0.7);
    return o > 1 ? 1 : o > 0 ? o : 0;
  }

  /** Flood silt left on the ground (the water module calls this as a flood recedes). Stays until clear(). */
  addMud(x, z, radius = 20, amount = 0.2) {
    if (!(amount > 0)) return;
    const N = WMAP, half = this.half, cs = (2 * half) / N, mud = this.mud, r = Math.max(radius, 1);
    if (r <= cs * 0.75) { const k = this._cell(x, z); mud[k] = Math.min(1, mud[k] + amount); return; }   // smaller than a cell
    const i0 = Math.max(0, Math.floor((x - r + half) / cs)), i1 = Math.min(N - 1, Math.floor((x + r + half) / cs));
    const j0 = Math.max(0, Math.floor((z - r + half) / cs)), j1 = Math.min(N - 1, Math.floor((z + r + half) / cs));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const d = Math.hypot(-half + (i + 0.5) * cs - x, -half + (j + 0.5) * cs - z) / r;
      if (d < 1) mud[j * N + i] = Math.min(1, mud[j * N + i] + amount * (1 - d * d));
    }
  }

  // ---- clouds ---------------------------------------------------------------------------

  _makeCloud(x, z, opts = {}) {
    const n = opts.n ?? 3 + ((Math.random() * 3) | 0);
    const spread = opts.spread ?? 90 + Math.random() * 110;
    const puffs = [];
    for (let i = 0; i < n; i++) {
      const a = Math.random() * 6.28, r = Math.sqrt(Math.random()) * spread;
      puffs.push({
        dx: Math.cos(a) * r, dz: Math.sin(a) * r, dy: (Math.random() - 0.3) * (opts.thick ?? 60),
        size: (opts.size ?? 210) * (0.7 + Math.random() * 0.8), rot: Math.random() * 6.28, shade: (opts.shade ?? 1) * (0.9 + Math.random() * 0.1),
      });
    }
    return { x, z, y: opts.y ?? 620 + Math.random() * 380, puffs, alpha: opts.alpha ?? 0.7, fade: 0, fair: !opts.storm };
  }

  /** One flat, textured cloud layer. Returns a mesh whose `opacity` uniform can be animated. */
  makeDeck(tex, size, y, shade = 0.6) {
    const opacity = uniform(0), under = uniform(0);
    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, fog: false, side: THREE.DoubleSide });
    const t = texture(tex, uv());
    const n = texture(smoothNoise(), uv().mul(5.0));
    // from above: a bright, lumpy cloud top that is darker where the cloud is deep.
    // from underneath: a dark slate ceiling, torn into rags where the layer is thin.
    const top = t.rgb.mul(shade).mul(n.g.mul(0.34).add(0.8)).mul(mix(float(1.0), float(0.8), t.a));
    const base = vec3(0.34, 0.36, 0.41).mul(n.r.mul(0.6).add(0.55)).mul(mix(float(1.0), float(0.6), t.a));
    const rag = smoothstep(0.16, 0.6, t.a.mul(n.g.mul(0.9).add(0.55)));
    m.colorNode = vec4(mix(top, base, under).mul(this.cloudLight), 1.0);
    m.opacityNode = mix(t.a, rag, under).mul(opacity);
    const geo = new THREE.PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI / 2);
    const mesh = new THREE.Mesh(geo, m);
    mesh.scale.set(size, 1, size);
    mesh.position.y = y;
    mesh.frustumCulled = false;
    mesh.renderOrder = 28;
    mesh.userData.opacity = opacity;
    mesh.userData.under = under;         // 0 seen from above .. 1 seen from below (set every frame)
    this.city.group.add(mesh);
    this.decks.push(mesh);
    return mesh;
  }

  dropDeck(mesh) {
    this.city.group.remove(mesh);
    mesh.geometry.dispose(); mesh.material.dispose();
    this.decks = this.decks.filter((d) => d !== mesh);
  }

  /** Place a rain cell: a dark cloud that pours for `duration` simulated seconds. */
  addRain(x, z, radius = 320, intensity = 120, duration = 240) {
    const deck = this.makeDeck(this.stormTex, radius * 2.9, 560, 0.55);
    deck.rotation.y = Math.random() * 6.28;
    const cloud = { x, z, y: 560, r: radius, deck, alpha: 0.9 };
    const cell = { x, z, r: radius, intensity, life: duration, total: duration, cloud };
    this.cells.push(cell);
    this.city.touched = true;
    return cell;
  }

  removeRain(cell) { cell.life = Math.min(cell.life, 4); }

  // ---- per frame ---------------------------------------------------------------------------

  update(dt, simDt) {
    const city = this.city, half = this.half, t = city.time;

    // ambient wind: eases towards the base wind, which wanders slowly in direction and strength
    const a = this.ambient, b = this.wind, ph = this._wph;
    const tDir = b.dir + 0.3 * Math.sin(t * 0.011 + ph[0]) + 0.14 * Math.sin(t * 0.037 + ph[1]);
    const tSpd = b.speed * (1 + 0.12 * Math.sin(t * 0.017 + ph[2]) + 0.06 * Math.sin(t * 0.061 + ph[3]));
    const ease = 1 - Math.exp(-dt * 0.9);
    a.speed += (tSpd - a.speed) * ease;
    a.dir = (a.dir + Math.atan2(Math.sin(tDir - a.dir), Math.cos(tDir - a.dir)) * ease + TAU) % TAU;
    const wxA = this._ax = Math.sin(a.dir) * a.speed, wzA = this._az = -Math.cos(a.dir) * a.speed;
    this._setGustWaves(simDt);

    // wind at the view centre drives tree sway, litter and the uniforms other shaders read
    const f = city.focus;
    const wf = this.windAt(f.x, f.z, this._w2, true);
    const wfx = wf.x, wfz = wf.z, wsp = Math.hypot(wfx, wfz);
    city.uWind.value.set(wfx, wsp, wfz);
    this.uRainWind.value.set(wfx, 0, wfz);
    this.uFocus.value.copy(f);
    this.uRainT.value += simDt;
    this.gustNow = this.gust > 0 ? this.gustAt(f.x, f.z) : 0;

    // rain cells drift with the breeze and die out
    let dead = false;
    for (const c of this.cells) {
      c.life -= simDt;
      c.x += wxA * simDt * 0.6; c.z += wzA * simDt * 0.6;
      c.cloud.x = c.x; c.cloud.z = c.z;
      c.cloud.deck.position.set(c.x, c.cloud.y, c.z);
      c.cloud.deck.userData.opacity.value = c.cloud.alpha * Math.max(0, Math.min(1, c.life / 6)) * Math.min(1, (c.total - c.life) / 3);
      if (c.life <= 0) { this.dropDeck(c.cloud.deck); dead = true; }
    }
    if (dead) this.cells = this.cells.filter((c) => c.life > 0);

    // fair-weather clouds drift and wrap around the patch
    if (simDt > 0) {
      const lim = half * 1.45;
      for (const c of this.clouds) {
        c.x += wxA * simDt * 1.4; c.z += wzA * simDt * 1.4;
        if (c.x > lim) c.x -= 2 * lim; if (c.x < -lim) c.x += 2 * lim;
        if (c.z > lim) c.z -= 2 * lim; if (c.z < -lim) c.z += 2 * lim;
      }
    }
    // nothing moves while paused, so the sprite buffers are only rewritten when something changed
    const puffKey = this.cloudiness * 1000 + this.cyclones.length;
    if (simDt > 0 || puffKey !== this._puffKey) { this._puffKey = puffKey; this._writePuffs(); }

    // the two 64x64 maps are rebuilt at 10 Hz, on different frames
    this._mapT += dt; this._simAcc += simDt;
    if (this._windDue && this._mapT > 0.05) { this._rebuildWind(); this._windDue = false; }
    else if (this._mapT > 0.1) { this._rebuildMap(this._simAcc); this._mapT = 0; this._simAcc = 0; this._windDue = true; }

    // lightning under violent rain and inside violent storms
    const fx = this.fx;
    this._ltGap += dt;
    if (simDt > 0 && this._ltGap > 1.3 && !fx.striking) {
      const stormy = this.cyclones.length > 0 && this.peakWind > 30;
      const rate = Math.max(Math.min(0.4, (this.maxRain - 60) / 700), stormy ? 0.07 : 0);
      if (rate > 0 && Math.random() < dt * rate && this._strike(stormy)) this._ltGap = 0;
    }

    fx.update(dt, simDt, wfx, wfz, wsp);
    // the flash follows the flicker of the bolt, then dies away
    this.flash = Math.max(0, this.flash - dt * 14, fx.boltI * this._flashK);

    // clouds take the colour of the daylight
    const day = city.day ?? 1;
    const k = (0.12 + 0.88 * day) * (1 - 0.22 * (city.overcast || 0)) + this.flash * 0.8;
    this.cloudLight.value.setRGB(k, k * (0.92 + 0.08 * day), k * (0.86 + 0.14 * day));
    // where the Sun is on screen: the side of each puff that faces it is brighter
    const cam = city.app.camera, sun = city.sunLocal;
    if (cam && sun && city.rot) {
      const e = cam.matrixWorld.elements, v = this._v;
      const sx = v.set(e[0], e[1], e[2]).applyMatrix3(city.rot).dot(sun);
      const sy = v.set(e[4], e[5], e[6]).applyMatrix3(city.rot).dot(sun);
      this.uSunScr.value.set(sx * 0.24 * day, sy * 0.24 * day);
    }
    // decks show their dark, ragged underside to a camera below them
    const blend = Math.min(1, dt * 6);
    for (const d of this.decks) { const u = d.userData.under; if (u) u.value += ((city.cam.y < d.position.y ? 1 : 0) - u.value) * blend; }
  }

  /** Pick a spot under the worst of the weather and hit it. Returns false when there is nowhere to strike. */
  _strike(stormy) {
    const city = this.city, half = this.half, f = city.focus;
    let x = 0, z = 0, best = 0;
    // candidates: half anywhere on the map, half near the view so the user gets to see some
    for (let i = 0; i < 12; i++) {
      const near = i & 1;
      const cx = near ? f.x + (Math.random() * 2 - 1) * 450 : (Math.random() * 2 - 1) * half;
      const cz = near ? f.z + (Math.random() * 2 - 1) * 450 : (Math.random() * 2 - 1) * half;
      if (!city.inside(cx, cz)) continue;
      const r = this.rainAt(cx, cz) * (0.6 + Math.random() * 0.8);
      if (r > best) { best = r; x = cx; z = cz; }
    }
    if (best < 55) {
      if (!stormy) return false;
      // a violent storm without much rain still throws bolts around its core
      const s = this.cyclones[(Math.random() * this.cyclones.length) | 0];
      const ang = Math.random() * TAU, r = (s.rm || 200) * (0.5 + Math.random() * 1.6);
      x = s.x + Math.cos(ang) * r; z = s.z + Math.sin(ang) * r;
      if (!city.inside(x, z)) return false;
      best = 110;
    }
    // lightning likes the tallest thing around
    let y = city.heightAt(x, z), hit = null;
    const B = city.buildings, around = B?.near?.(x, z, 70);
    if (around) for (const bd of around) if (bd.state !== 'destroyed' && bd.h > 14 && (!hit || bd.top > hit.top)) hit = bd;
    if (hit && Math.random() < Math.min(0.95, 0.35 + hit.h / 60)) { x = hit.cx; z = hit.cz; y = hit.top; } else hit = null;

    const power = Math.min(1.2, 0.5 + best / 380 + Math.random() * 0.25);
    this.fx.strike(x, y, z, power, Math.max(580, y + 160));
    // a strike far from the view lights the scene less
    this._flashK = Math.min(1, power) * (0.4 + 0.6 * Math.exp(-Math.hypot(x - f.x, z - f.z) / 900));
    this.lastStrike = { x, z, y, power, time: city.time };
    city.emit('lightning', { x, z, power });
    if (hit && hit.power !== false && Math.random() < 0.2) { B.setPower?.(hit, false); city.touched = true; }
    return true;
  }

  _writePuffs() {
    const pos = this.puffPos, info = this.puffInfo, max = this.maxPuffs;
    let n = 0;
    const put = (x, y, z, size, alpha, shade, rot) => {
      if (n >= max || !(alpha > 0.005)) return;
      pos[n * 3] = x; pos[n * 3 + 1] = y; pos[n * 3 + 2] = z;
      info[n * 4] = size; info[n * 4 + 1] = alpha; info[n * 4 + 2] = shade ?? 1; info[n * 4 + 3] = rot || 0;
      n++;
    };
    const emit = (c, alpha) => { for (const p of c.puffs) put(c.x + p.dx, c.y + p.dy, c.z + p.dz, p.size, alpha, p.shade, p.rot); };
    // low spray under cyclones first, then fair-weather cumulus
    for (const cy of this.cyclones) cy.emitPuffs?.(put);
    const fair = this.cloudiness;
    this.clouds.forEach((c, i) => { if (i / this.clouds.length < fair * 1.6) emit(c, c.alpha * Math.min(1, fair * 2.2)); });
    this.puffs.count = n;
    this.nPuffs = n;
    this.posAttr.needsUpdate = true;
    this.infoAttr.needsUpdate = true;
  }

  /** Rasterise rain, cloud shadow, wetness and silt into the weather map shared by all materials. */
  _rebuildMap(simElapsed) {
    const N = WMAP, half = this.half, cs = (2 * half) / N;
    const rain = this.rain, sh = this.shadow, wet = this.wet, mud = this.mud;
    rain.fill(0); sh.fill(0);
    const stamp = (arr, x, z, r, v, soft = 1) => {
      const i0 = Math.max(0, Math.floor((x - r + half) / cs)), i1 = Math.min(N - 1, Math.floor((x + r + half) / cs));
      const j0 = Math.max(0, Math.floor((z - r + half) / cs)), j1 = Math.min(N - 1, Math.floor((z + r + half) / cs));
      const ir2 = 1 / (r * r);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const dx = -half + (i + 0.5) * cs - x, dz = -half + (j + 0.5) * cs - z, d2 = (dx * dx + dz * dz) * ir2;
        if (d2 >= 1) continue;
        const k = v * (soft ? 1 - d2 : 1);
        if (k > arr[j * N + i]) arr[j * N + i] = k;
      }
    };
    for (const c of this.cells) stamp(rain, c.x, c.z, c.r, c.intensity * Math.max(0, Math.min(1, c.life / 8)) * Math.min(1, (c.total - c.life) / 4));
    for (const cy of this.cyclones) cy.stampRain?.(rain, N, half, cs);

    // cloud shadows: storm decks and every puff darken the ground where their shadow falls
    const sun = this.city.sunLocal;
    const sy = sun ? Math.max(0.25, sun.y) : 1;
    const kx = sun ? -sun.x / sy : 0, kz = sun ? -sun.z / sy : 0;
    for (const c of this.cells) stamp(sh, c.x + kx * c.cloud.y, c.z + kz * c.cloud.y, c.r * 1.25, 0.8 * c.cloud.deck.userData.opacity.value);
    for (const cy of this.cyclones) { const y = cy.deck?.position?.y ?? 700; cy.stampShadow?.(sh, N, half, cs, kx * y, kz * y); }
    const pos = this.puffPos, info = this.puffInfo;
    for (let p = 0; p < (this.nPuffs || 0); p++) {
      const y = pos[p * 3 + 1];
      stamp(sh, pos[p * 3] + kx * y, pos[p * 3 + 2] + kz * y, info[p * 4] * 0.42, info[p * 4 + 1] * (1.25 - info[p * 4 + 2] * 0.6));
    }

    // Wetness builds under rain and dries over minutes: faster in sunshine and wind, slowly in
    // cloud shadow and at night. Puddles are drawn from this channel, so they outlast the shower.
    const day = this.city.day ?? 1, spd = this.windSpd;
    const dry = (simElapsed / 260) * (0.4 + 0.9 * day), soak = simElapsed * 0.11 / 60;
    let maxRain = 0, anyWet = false;
    for (let k = 0; k < N * N; k++) {
      const r = rain[k];
      if (r > maxRain) maxRain = r;
      let w = wet[k];
      if (r > 0.5) { w += r * soak; if (w > 1) w = 1; }
      else if (w > 0) { w -= dry * (1 - 0.55 * Math.min(1, sh[k])) * (1 + Math.min(2.5, spd[k] / 10)); if (w < 0) w = 0; }
      wet[k] = w;
      if (w > 0.5) anyWet = true;
    }
    // water runs a little way out from where it fell
    if (anyWet && simElapsed > 0) {
      const w2 = this._wet2, rate = Math.min(1, simElapsed * 0.3);
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
        const k = j * N + i, w = wet[k];
        let m = i > 0 ? wet[k - 1] : 0;
        if (i < N - 1 && wet[k + 1] > m) m = wet[k + 1];
        if (j > 0 && wet[k - N] > m) m = wet[k - N];
        if (j < N - 1 && wet[k + N] > m) m = wet[k + N];
        w2[k] = m - 0.5 > w ? w + (m - 0.5 - w) * rate : w;
      }
      wet.set(w2);
    }

    const m = this.map;
    for (let k = 0, o = 0; k < N * N; k++, o += 4) {
      const r = rain[k] * 0.85, s = sh[k] * 255;
      m[o] = r > 255 ? 255 : r;                        // 0..255 = 0..300 mm/h
      m[o + 1] = s > 255 ? 255 : s;
      m[o + 2] = wet[k] * 255;
      m[o + 3] = mud[k] * 255;
    }
    this.maxRain = maxRain;
    this.tex.needsUpdate = true;
  }

  /** Fill the wind-field texture (RG = v / 160 + 0.5) and find the strongest wind on the map. */
  _rebuildWind() {
    const N = WMAP, half = this.half, cs = (2 * half) / N;
    const d = this.city.windTex.image.data, spd = this.windSpd, gm = this.gustMap, o = this._w2;
    const ax = this._ax, az = this._az, g = this.gust, storms = this.cyclones.length > 0;
    // each gust wave is sin(A(x) + B(z)): tabulate the two halves per column and row
    const [sA, cA, sB, cB] = this._gt, gk = this._gk, gp = this._gph;
    if (g > 0) for (let w = 0; w < 3; w++) for (let i = 0; i < N; i++) {
      const c = -half + (i + 0.5) * cs, A = gk[w * 2] * c - gp[w], B = gk[w * 2 + 1] * c;
      sA[w * N + i] = Math.sin(A); cA[w * N + i] = Math.cos(A); sB[w * N + i] = Math.sin(B); cB[w * N + i] = Math.cos(B);
    }
    const N2 = N * 2, SN = N / 2 + 1, sw = this._sw;
    let peak = 0;
    // Storm wind is the costly part, so it is evaluated on every other cell corner (33 x 33) and
    // interpolated; the exact lattice values still count towards the peak.
    if (storms) for (let b = 0, q = 0; b < SN; b++) for (let a = 0; a < SN; a++, q += 2) {
      o.x = 0; o.z = 0;
      this._stormWind(-half + a * 2 * cs, -half + b * 2 * cs, o);
      sw[q] = o.x; sw[q + 1] = o.z;
      const sx = o.x + ax, sz = o.z + az, s2 = sx * sx + sz * sz;
      if (s2 > peak) peak = s2;
    }
    peak = Math.sqrt(peak);
    for (let j = 0, k = 0; j < N; j++) {
      const q0 = (j >> 1) * SN * 2, tz = j & 1 ? 0.75 : 0.25;
      for (let i = 0; i < N; i++, k++) {
        let vx = ax, vz = az;
        if (storms) {
          const q = q0 + (i >> 1) * 2, q1 = q + SN * 2, tx = i & 1 ? 0.75 : 0.25;
          vx += (sw[q] * (1 - tx) + sw[q + 2] * tx) * (1 - tz) + (sw[q1] * (1 - tx) + sw[q1 + 2] * tx) * tz;
          vz += (sw[q + 1] * (1 - tx) + sw[q + 3] * tx) * (1 - tz) + (sw[q1 + 1] * (1 - tx) + sw[q1 + 3] * tx) * tz;
        }
        let sp = Math.sqrt(vx * vx + vz * vz);
        if (g > 0) {
          let n = G0 * (sA[i] * cB[j] + cA[i] * sB[j]) + G1 * (sA[N + i] * cB[N + j] + cA[N + i] * sB[N + j]) + G2 * (sA[N2 + i] * cB[N2 + j] + cA[N2 + i] * sB[N2 + j]);
          n = n > 0 ? n * 1.3 : n * 0.7;
          gm[k] = n;
          const fac = 1 + g * (0.55 - 0.33 * (sp > 45 ? 1 : sp / 45)) * n;
          vx *= fac; vz *= fac; sp *= fac;
        }
        if (sp > peak) peak = sp;
        spd[k] = sp;
        // (v / 160 + 0.5) * 255, rounded. One byte step is 0.63 m/s, so neighbouring cells round at
        // different points (2x2 ordered dither): the filtered field then changes in finer steps.
        const dth = (i & 1) * 0.5 + (j & 1) * 0.25 - 0.375;
        const r = vx * 1.59375 + 128 + dth, b = vz * 1.59375 + 128 + dth;
        d[k * 4] = r < 0 ? 0 : r > 255 ? 255 : r;
        d[k * 4 + 1] = b < 0 ? 0 : b > 255 ? 255 : b;
      }
    }
    this.peakWind = peak;
    this.city.windTex.needsUpdate = true;
  }

  /** Stop the rain and put the weather back to a calm, dry, clear day (cells fade out over a few seconds). */
  clear() {
    for (const c of this.cells) { c.life = Math.min(c.life, 6); c.intensity = 0; }
    this.wet.fill(0);
    this.mud.fill(0);
    this.fog = 0;
    this.gust = GUST_DEFAULT;
    this.setWind(this._calm.speed, this._calm.dir);
  }

  /** Reset city: everything gone at once. */
  reset() {
    for (const c of this.cells) if (c.cloud?.deck && this.decks.includes(c.cloud.deck)) this.dropDeck(c.cloud.deck);
    this.cells = [];
    this.clear();
    this.ambient.speed = this.wind.speed; this.ambient.dir = this.wind.dir;
    this._ax = Math.sin(this.ambient.dir) * this.ambient.speed; this._az = -Math.cos(this.ambient.dir) * this.ambient.speed;
    this.flash = 0;
    this.lastStrike = null;
    this.fx.clear();
    this._puffKey = -1;
    this._rebuildMap(0);
    this._rebuildWind();
  }

  dispose() {
    this.fx.dispose();
    this.puffTex.dispose(); this.stormTex.dispose();
  }
}
