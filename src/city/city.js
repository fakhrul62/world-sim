// A simulated patch of the real world: local frame, terrain, photo ground, lights,
// and every subsystem that lives inside it (buildings, roads, traffic, weather, water …).
import * as THREE from 'three/webgpu';
import { texture, uv, vec2, uniform, positionLocal } from 'three/tsl';
import { R, DEG, enu, clamp } from '../core/geo.js';
import { U, lightModel } from '../core/shared.js';
import { loadOSM } from './osm.js';
import { Ground } from './ground.js';
import { Buildings } from './buildings.js';
import { Roads } from './roads.js';

export const DEM_N = 129;
const IDENTITY = new THREE.Matrix4();

export class City {
  constructor(app, lat, lon) {
    this.app = app;
    this.lat = lat; this.lon = lon;
    this.half = app.quality.tier === 'low' ? 800 : app.quality.tier === 'medium' ? 1000 : app.quality.tier === 'high' ? 1200 : 1500;
    this.ready = false;
    this.disposed = false;
    this.systems = [];
    this.time = 0;                       // simulated seconds since load
    this.name = 'Simulated area';

    this.group = new THREE.Group();
    this.group.matrixAutoUpdate = false;
    this.group.visible = false;
    app.scene.add(this.group);

    // weather map shared by all ground-level materials: R rain, G cloud shadow, B wetness
    this.weatherTex = new THREE.DataTexture(new Uint8Array(64 * 64 * 4), 64, 64, THREE.RGBAFormat);
    this.weatherTex.magFilter = this.weatherTex.minFilter = THREE.LinearFilter;
    this.weatherTex.needsUpdate = true;
    this.sunLocal = new THREE.Vector3(0, 1, 0);

    // wind field shared with vertex shaders: RG = local wind (x, z) encoded as v / 160 + 0.5
    const wd = new Uint8Array(64 * 64 * 4);
    for (let i = 0; i < wd.length; i += 4) { wd[i] = wd[i + 1] = 128; wd[i + 3] = 255; }
    this.windTex = new THREE.DataTexture(wd, 64, 64, THREE.RGBAFormat);
    this.windTex.magFilter = this.windTex.minFilter = THREE.LinearFilter;
    this.windTex.needsUpdate = true;

    // shared uniforms for city materials
    this.uNight = uniform(0);            // 0 day .. 1 night
    this.uLitFrac = uniform(0.5);        // share of windows lit at night
    this.uWind = uniform(new THREE.Vector3());          // wind at the view centre: (x, speed, z) m/s
    this.uCam = uniform(new THREE.Vector3());           // camera position, local metres
    this.uSky = uniform(new THREE.Color(0.6, 0.72, 0.9));   // colour of the sky dome right now (reflections, fog)
    this.uSunDir = uniform(new THREE.Vector3(0, 1, 0)); // direction to the Sun, local frame
    this.uDay = uniform(1);                             // 1 day .. 0 night
    this.uTime = uniform(0);                            // simulated seconds (pauses with the simulation)

    // CPU-side view info, refreshed every frame before the systems update
    this.cam = new THREE.Vector3();      // camera position, local metres
    this.focus = new THREE.Vector3();    // view centre on the ground, local metres (clamped to the patch)
    this.viewDist = 500;                 // camera to view centre, metres
    this.camAlt = 500;                   // camera height above the view centre, metres
    this.skyColor = new THREE.Color(0.6, 0.72, 0.9);
    this.fogDensity = 0.012;             // per km (see U.fogDensity)
    this.overcast = 0;                   // 0..1 at the view centre
    this._handlers = new Map();
  }

  // ---- events: systems talk to each other through these instead of reaching into internals ----
  on(ev, fn) { if (!this._handlers.has(ev)) this._handlers.set(ev, []); this._handlers.get(ev).push(fn); }
  emit(ev, data) { const l = this._handlers.get(ev); if (l) for (const fn of l) { try { fn(data); } catch (e) { console.error('city event', ev, e); } } }

  // ---- frame ----------------------------------------------------------------------

  _setFrame(h0m) {
    const { east, north, up } = enu(this.lat, this.lon);
    this.h0 = h0m;
    this.east = east; this.north = north; this.up = up;
    this.south = north.clone().negate();
    this.origin = up.clone().multiplyScalar(R + h0m / 1000);
    const m = new THREE.Matrix4().makeBasis(east, up, this.south);
    m.scale(new THREE.Vector3(0.001, 0.001, 0.001));
    m.setPosition(this.origin);
    this.group.matrix.copy(m);
    this.group.matrixWorld.copy(m);
    this.group.matrixWorldNeedsUpdate = true;
    this.inv = m.clone().invert();
    this.rot = new THREE.Matrix3().setFromMatrix4(new THREE.Matrix4().makeBasis(east, up, this.south)).transpose();
  }

  /** Brightness factor from cloud shadow and wet ground at a weather-map uv (u east, v south). */
  weatherDim(wuv, wetDark = 0.3) {
    const w = texture(this.weatherTex, wuv);
    return w.g.mul(0.52).oneMinus().mul(w.b.mul(wetDark).oneMinus());
  }

  /** Weather-map uv of a vertex given in local metres. */
  weatherUV() {
    return vec2(positionLocal.x.add(this.half).div(2 * this.half), positionLocal.z.add(this.half).div(2 * this.half));
  }

  /** World (km) -> local (m). */
  toLocal(world, out = new THREE.Vector3()) { return out.copy(world).applyMatrix4(this.inv); }
  toWorld(local, out = new THREE.Vector3()) { return out.copy(local).applyMatrix4(this.group.matrix); }
  localRay(ray) {
    const o = this.toLocal(ray.origin);
    const d = ray.direction.clone().applyMatrix3(this.rot).normalize();
    return new THREE.Ray(o, d);
  }

  /** Terrain height (m, local y). Interpolates exactly like the ground mesh triangles. */
  heightAt(x, z) {
    const n = DEM_N - 1, s = this.half;
    const fx = clamp(((x + s) / (2 * s)) * n, 0, n - 1e-4), fz = clamp(((z + s) / (2 * s)) * n, 0, n - 1e-4);
    const i = fx | 0, j = fz | 0, tx = fx - i, tz = fz - j, d = this.dem, w = DEM_N;
    const a = d[j * w + i], b = d[j * w + i + 1], c = d[(j + 1) * w + i], e = d[(j + 1) * w + i + 1];
    return tx + tz <= 1 ? a + (b - a) * tx + (c - a) * tz : e + (c - e) * (1 - tx) + (b - e) * (1 - tz);
  }

  /** Where a local ray meets the terrain (few refinement steps; terrain is gentle at this scale). */
  groundHit(ray) {
    let y = 0, p = null;
    for (let k = 0; k < 4; k++) {
      if (Math.abs(ray.direction.y) < 1e-6) return null;
      const t = (y - ray.origin.y) / ray.direction.y;
      if (t < 0) return null;
      p = ray.origin.clone().addScaledVector(ray.direction, t);
      y = this.heightAt(p.x, p.z);
    }
    p.y = y;
    return p;
  }

  inside(x, z, margin = 0) { return Math.abs(x) <= this.half - margin && Math.abs(z) <= this.half - margin; }

  /** Colour of the satellite photo at a local position (linear RGB 0..1). */
  photoColor(x, z, out = [0, 0, 0]) {
    const W = this.photoW, px = clamp(Math.round(((x + this.half) / (2 * this.half)) * (W - 1)), 0, W - 1);
    const py = clamp(Math.round(((z + this.half) / (2 * this.half)) * (W - 1)), 0, W - 1);
    const k = (py * W + px) * 4, d = this.photo;
    out[0] = d[k] / 255; out[1] = d[k + 1] / 255; out[2] = d[k + 2] / 255;
    return out;
  }

  // ---- loading ---------------------------------------------------------------------

  async load(onProgress = () => {}) {
    const { app, lat, lon, half } = this;
    onProgress('Reading terrain…', 0.05);

    // elevation grid (row 0 = north), padded a little beyond the simulated square
    const span = half;
    const dLat = (span / 1000 / R) / DEG, dLon = dLat / Math.cos(lat * DEG);
    const demJob = app.tiles.heightGrid({ west: lon - dLon, east: lon + dLon, south: lat - dLat, north: lat + dLat, cols: DEM_N, rows: DEM_N, z: 13 })
      .catch(() => new Float32Array(DEM_N * DEM_N));
    const osmJob = loadOSM(lat, lon, half, (f) => onProgress('Downloading map data…', 0.05 + f * 0.25));
    this.groundSys = new Ground(this);
    const photoJob = this.groundSys.loadPhoto((f) => onProgress('Downloading satellite imagery…', 0.3 + f * 0.3));

    const [demRaw, osm] = await Promise.all([demJob, osmJob, photoJob]);
    if (this.disposed) return;

    // smooth sensor noise out of the elevation, then make it relative to the centre
    const dem = Float32Array.from(demRaw);
    const tmp = new Float32Array(dem.length);
    for (let pass = 0; pass < 2; pass++) {
      for (let j = 0; j < DEM_N; j++) for (let i = 0; i < DEM_N; i++) {
        let s = 0, c = 0;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
          const a = i + di, b = j + dj;
          if (a < 0 || b < 0 || a >= DEM_N || b >= DEM_N) continue;
          s += dem[b * DEM_N + a]; c++;
        }
        tmp[j * DEM_N + i] = s / c;
      }
      dem.set(tmp);
    }
    const mid = (DEM_N * DEM_N - 1) / 2;
    const h0 = Math.max(0, dem[mid]);
    for (let i = 0; i < dem.length; i++) dem[i] = Math.max(dem[i], 0) - h0;
    this.dem = dem;
    this._setFrame(h0);
    this.osm = osm;

    const place = osm.places.filter((p) => ['suburb', 'quarter', 'neighbourhood', 'city', 'town', 'village'].includes(p.cls))
      .sort((a, b) => Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z))[0];
    if (place) this.name = place.name;

    onProgress('Building terrain…', 0.62);
    this.groundSys.build();
    this.systems.push(this.groundSys);
    await tick();
    if (this.disposed) return;

    onProgress(`Raising ${osm.buildings.length.toLocaleString('en-US')} buildings…`, 0.7);
    this.buildings = new Buildings(this, osm.buildings);
    await tick();
    if (this.disposed) return;

    onProgress('Paving roads…', 0.8);
    this.roads = new Roads(this, osm.roads, osm.roadNames);
    await tick();

    if (this.disposed) return;
    for (const init of this.app.cityPlugins || []) {
      const sys = await init(this, onProgress);
      if (sys) this.systems.push(sys);
      if (this.disposed) return;
    }

    // nearly everything is modelled in place: spare the renderer from recomputing hundreds of identity matrices per frame
    this.group.traverse((o) => { if (o !== this.group && o.matrix.equals(IDENTITY) && o.position.lengthSq() === 0) o.matrixAutoUpdate = false; });

    this.ready = true;
    onProgress('Ready', 1);
  }

  /** Take the square over from the map tiles. Call it once the previous patch has been disposed. */
  show() {
    this.app.tiles.setCutout(this.origin, this.east, this.north, (this.half - 1.5) / 1000);
    this.group.visible = this.shown = true;
  }

  // ---- per frame ---------------------------------------------------------------------

  update(dt, simDt, camTarget) {
    if (!this.ready) return;
    this.time += simDt;
    const app = this.app;

    // lighting: same model as the planet shaders, delivered through real lights so shadows work
    const cs = this.up.dot(U.sunDir.value);
    this.sunLocal.copy(U.sunDir.value).applyMatrix3(this.rot);
    const L = lightModel(cs, U.nightFloor.value);
    // storms dim the Sun; lightning lifts the ambient light for an instant
    const wx = this.weather;
    const stormDim = wx ? 1 - 0.55 * Math.min(1, wx.maxRain / 160) : 1;
    const flash = wx ? wx.flash : 0;
    this.day = L.day;
    this.uNight.value = 1 - L.day;
    this.buildings.setNight(L.day < 0.97);
    this._viewInfo(camTarget, L, wx);
    const hour = ((app.clock.ms / 3600e3 + this.lon / 15) % 24 + 24) % 24;       // local solar time
    this.hour = hour;
    this.uLitFrac.value = hour >= 17 && hour < 23 ? 0.62 : hour >= 23 || hour < 5 ? 0.16 : 0.4;

    const sun = app.sky.sunLight, amb = app.ambient, moon = app.sky.moonLight;
    amb.color.setRGB(L.amb[0] * 1.02, L.amb[1] * 1.06, L.amb[2] * 1.14);
    if (amb.groundColor) amb.groundColor.setRGB(L.amb[0] * 0.58, L.amb[1] * 0.52, L.amb[2] * 0.45);
    amb.intensity = Math.PI * (0.62 + 0.45 * stormDim) * (1 + flash * 3.5);
    sun.color.setRGB(L.sun[0] * 1.04, L.sun[1] * 1.01, L.sun[2] * 0.96);
    sun.intensity = Math.PI * 1.28 * stormDim;
    sun.visible = L.day > 0.002;
    const moonUp = Math.max(0, this.up.dot(U.moonDir.value));
    moon.intensity = 0.35 * (1 - L.day) * Math.min(1, moonUp * 3) * (0.2 + 0.8 * app.sky.moonPhase);
    moon.visible = moon.intensity > 0.003;

    // Shadow frustum follows the view centre and scales tightly down to street level for crisp shadows.
    const focus = this.toLocal(camTarget);
    const ext = clamp(app.controls.cur.dist * 0.9, 0.055, (this.half * 1.25) / 1000);
    const snap = (ext * 1000) / 3;
    focus.x = clamp(Math.round(focus.x / snap) * snap, -this.half, this.half);
    focus.z = clamp(Math.round(focus.z / snap) * snap, -this.half, this.half);
    focus.y = this.heightAt(focus.x, focus.z);
    const fw = this.toWorld(focus);
    const sdir = U.sunDir.value.clone();
    // keep long evening shadows inside the map: never let the light go below ~8 degrees
    if (cs < 0.14) sdir.addScaledVector(this.up, 0.14 - cs).normalize();
    if (sun.castShadow) {
      const sh = sun.shadow, c = sh.camera, st = this._sh ??= { x: 1e9, z: 1e9, ext: 0, dir: new THREE.Vector3() };
      const extStep = Math.abs(st.ext - ext) > st.ext * 0.2;
      if (extStep || st.x !== focus.x || st.z !== focus.z || st.dir.angleTo(sdir) > 0.004 || this.shadowDirty) {
        if (extStep) { st.ext = ext; c.left = -ext * 1.5; c.right = ext * 1.5; c.top = ext * 1.5; c.bottom = -ext * 1.5; c.near = 0.5; c.far = 6; c.updateProjectionMatrix(); }
        st.x = focus.x; st.z = focus.z; st.dir.copy(sdir);
        sun.position.copy(fw).addScaledVector(sdir, 3);
        sun.target.position.copy(fw);
        sun.target.updateMatrixWorld();
        sh.autoUpdate = false;
        sh.needsUpdate = true;
        this.shadowDirty = false;
      }
    } else {
      sun.position.copy(fw).addScaledVector(sdir, 3);
      sun.target.position.copy(fw);
      sun.target.updateMatrixWorld();
    }
    moon.position.copy(fw).addScaledVector(U.moonDir.value, 3);
    moon.target.position.copy(fw);
    moon.target.updateMatrixWorld();

    for (const s of this.systems) s.update?.(dt, simDt);
    this.buildings.flush();
  }

  /** Camera / sky / fog facts that every system and shader shares for this frame. */
  _viewInfo(camTarget, L, wx) {
    const app = this.app;
    this.toLocal(app.camera.position, this.cam);
    this.toLocal(camTarget, this.focus);
    this.focus.x = clamp(this.focus.x, -this.half, this.half);
    this.focus.z = clamp(this.focus.z, -this.half, this.half);
    this.focus.y = this.heightAt(this.focus.x, this.focus.z);
    this.viewDist = this.cam.distanceTo(this.focus);
    this.camAlt = this.cam.y - this.focus.y;
    this.uCam.value.copy(this.cam);
    this.uSunDir.value.copy(this.sunLocal);
    this.uDay.value = L.day;
    this.uTime.value = this.time;

    // overcast / visibility come from the weather system when it provides them
    const oc = clamp(wx?.overcastAt ? wx.overcastAt(this.focus.x, this.focus.z) : Math.min(1, (wx?.maxRain || 0) / 120), 0, 1);
    this.overcast += (oc - this.overcast) * 0.06;
    const flash = wx ? wx.flash || 0 : 0;
    // sky: blue by day, warm at low Sun, slate under storm cloud, near black at night
    const day = L.day, low = 1 - clamp((this.up.dot(U.sunDir.value)) / 0.3, 0, 1);
    const r = (0.62 + 0.3 * low * day) * day, g = (0.74 - 0.12 * low) * day, b = (0.92 - 0.3 * low) * day;
    const grey = 0.5 * day + 0.012;
    const k = this.overcast;
    this.skyColor.setRGB(r + (grey * 0.95 - r) * k + 0.012 + flash, g + (grey - g) * k + 0.016 + flash, b + (grey * 1.06 - b) * k + 0.03 + flash);
    this.uSky.value.copy(this.skyColor);
    const extraFog = wx?.fog || 0;                                  // 0..1 set by a fog / haze tool
    const rain = wx?.rainAt ? wx.rainAt(this.focus.x, this.focus.z) : 0;
    this.fogDensity = 0.012 + (rain / 300) * 1.3 + extraFog * 7 + k * 0.05;
    U.overcast.value = k;
    U.fogDensity.value = this.fogDensity;
    U.fogColor.value.copy(this.skyColor).multiplyScalar(0.96);
  }

  dispose() {
    this.disposed = true;
    this.ready = false;
    for (const s of this.systems) s.dispose?.();
    this.buildings?.dispose();
    this.roads?.dispose();
    this.app.scene.remove(this.group);
    this.group.traverse((o) => {
      o.geometry?.dispose();
      if (o.material) for (const m of [].concat(o.material)) m.dispose?.();
      if (o.isInstancedMesh) o.dispose();            // the only thing that frees its instance matrices and colours
    });
    this.photoTex?.dispose();
    this.photo = this.photoCanvas = this.osm = this.labelItems = null;    // tens of MB, should anything still hold this patch
    this.weatherTex.dispose(); this.windTex.dispose();
    if (!this.shown) return;             // never took over: the tiles and the fog belong to another patch
    U.overcast.value = 0; U.fogDensity.value = 0.012; U.fogColor.value.setRGB(0.62, 0.74, 0.92);
    this.app.tiles.setCutout(new THREE.Vector3(), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), 0);
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));
