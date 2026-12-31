// Decides when and where a simulated city patch exists, and shows loading progress.
import * as THREE from 'three/webgpu';
import { h, icon } from '../ui/dom.js';
import { City } from './city.js';
import { haversine, vec3ToLL } from '../core/geo.js';

const ENTER_ALT = 3.4;         // km: below this the area under the camera comes alive
const SHOW_ALT = 28;           // km: above this the city patch is hidden (map tiles take over)

export function setupCity(app) {
  const ui = document.getElementById('ui');
  const bar = h('i');
  const msg = h('span', {}, '');
  const toast = h('div', { class: 'city-toast panel', style: { display: 'none' } }, h('div', { class: 'row' }, icon('bolt', 15), msg), h('div', { class: 'boot-bar' }, bar));
  const pill = h('button', { class: 'city-pill panel', style: { display: 'none' }, onclick: () => enter(app.controls.cur.lat, app.controls.cur.lon) }, icon('bolt', 15), h('span', {}, 'Simulate this area'));
  ui.append(toast, pill);

  app.scene.fog = new THREE.FogExp2(0x9fb4d0, 0);
  app.city = null;
  app.citySpeed = 1;
  app.cityPlugins ??= [];
  let loading = null, retryAt = 0, still = 0, lastLat = 0, lastLon = 0;

  async function enter(lat, lon, { fly = false, silent = false } = {}) {
    if (loading) return;
    if (fly) app.gtaWalk?.setActive(false);
    if (fly) app.controls.flyTo({ lat, lon, dist: 1.6, tilt: 0.85 });
    const old = app.city;
    const city = new City(app, lat, lon);
    loading = city;
    app.busy = !silent;
    toast.style.display = '';
    pill.style.display = 'none';
    if (silent) msg.textContent = 'Streaming next city sector…';
    try {
      await city.load((text, f) => {
        msg.textContent = silent ? `Streaming next sector… ${Math.round(f * 100)}%` : text;
        bar.style.width = Math.round(f * 100) + '%';
      });
      if (city.disposed) throw new Error('patch was dropped while loading');
      // a player on the street (and the cars they left) step across into the new patch
      const arrive = old && app.gtaWalk?.carry(old, city);
      // the old patch gives the tile cutout back before the new one claims it; the other way round the
      // cutout would end up at the Earth's centre and map tiles would show through the new ground
      if (old) { app.emit('cityLeave', old); old.dispose(); }
      app.city = city;
      city.show();
      arrive?.();
      // Inherit active Whole-Country Macro Simulation disasters seamlessly at street level
      const macro = app.countrySim?.stateAt?.(lat, lon);
      if (macro) {
        if (macro.rainMm > 10) city.weather?.addRain(0, 0, city.half * 0.9, macro.rainMm, 300);
        if (macro.windKmh > 110) city.cyclones?.spawn({ x: -320, z: 220, vx: 12, vz: -8, category: 4, rm: 260 });
        if (macro.flood > 0.3) city.water?.addSource(0, 0, 220);
        if (macro.blackout) city.props?.setPower?.(0, 0, city.half, false);
      }
      app.emit('cityEnter', city);
    } catch (err) {
      console.error('city load failed', err);
      msg.textContent = 'Could not load this area (network?)';
      if (app.city !== city) city.dispose();
      retryAt = performance.now() + 10000;
      await new Promise((r) => setTimeout(r, 2200));
    }
    loading = null;
    setTimeout(() => { app.busy = false; }, silent ? 300 : 1500);
    toast.style.display = 'none';
  }
  app.enterCity = (lat, lon) => enter(lat, lon, { fly: true });
  app.leaveCity = () => { if (app.city) { app.emit('cityLeave', app.city); app.city.dispose(); app.city = null; } };

  const tmp = new THREE.Vector3();
  app.frameHooks.push((dt) => {
    const c = app.controls.cur, alt = app.state.altKm, city = app.city;

    // is the view centre inside the simulated square?
    let inside = false;
    if (city?.ready) {
      const l = city.toLocal(app.controls.target, tmp);
      inside = city.inside(l.x, l.z, 120);
      const near = Math.hypot(l.x, l.z) < 30000;
      city.group.visible = alt < SHOW_ALT && near;
      app.tiles.cutHalf.value = city.group.visible ? (city.half - 1.5) / 1000 : 0;
    }

    // camera settled?
    const moved = Math.abs(c.lat - lastLat) + Math.abs(c.lon - lastLon) > 2e-6;
    lastLat = c.lat; lastLon = c.lon;
    still = moved || app.controls.flying || app.controls.drag ? 0 : still + dt;

    // street game: fetch the next sector well before its player reaches the edge of this one
    if (app.gtaWalk?.active) {
      pill.style.display = 'none';
      const next = !loading && !city?.touched && performance.now() > retryAt && app.gtaWalk.nextSector();
      if (next) enter(next.lat, next.lon, { silent: true });
    }

    const wants = !app.gtaWalk?.active && alt < ENTER_ALT && !inside && !loading && Math.abs(c.lat) < 84;
    if (!app.gtaWalk?.active) pill.style.display = wants && city?.touched ? '' : 'none';
    // Seamless border-free streaming: if already in an untouched city and crossing its edge, stream next sector silently
    if (wants && !(city?.touched) && (city?.ready ? still > 0.25 : still > 0.7)) {
      enter(c.lat, c.lon, { silent: !!city?.ready });
    }

    if (city?.ready && city.group.visible) {
      const simDt = app.clock.paused ? 0 : Math.min(dt, 0.05) * app.citySpeed;
      city.update(dt, simDt, app.controls.target);
      app.ambient.visible = true;
      // distance haze / rain murk for everything in the city (planet-scale materials opt out with fog: false)
      app.scene.fog.density = city.fogDensity;
      app.scene.fog.color.copy(city.skyColor).multiplyScalar(0.96);
    } else {
      app.scene.fog.density = 0;
      const lit3d = !!app.photogrammetry?.active;
      app.ambient.visible = lit3d;
      if (lit3d && app.ambient.intensity < 0.5) app.ambient.intensity = Math.PI * 0.85;
      app.sky.sunLight.visible = lit3d;
      if (lit3d && app.sky.sunLight.intensity < 0.5) app.sky.sunLight.intensity = Math.PI * 1.1;
      app.sky.moonLight.visible = false;
    }
  });
}
