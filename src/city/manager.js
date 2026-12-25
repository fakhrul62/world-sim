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
  let loading = null, still = 0, lastLat = 0, lastLon = 0;

  async function enter(lat, lon, { fly = false } = {}) {
    if (loading) return;
    if (fly) app.controls.flyTo({ lat, lon, dist: 1.6, tilt: 0.85 });
    const old = app.city;
    const city = new City(app, lat, lon);
    loading = city;
    app.busy = true;
    toast.style.display = '';
    pill.style.display = 'none';
    try {
      await city.load((text, f) => { msg.textContent = text; bar.style.width = Math.round(f * 100) + '%'; });
      if (old) { app.emit('cityLeave', old); old.dispose(); }
      app.city = city;
      app.emit('cityEnter', city);
    } catch (err) {
      console.error('city load failed', err);
      msg.textContent = 'Could not load this area (network?)';
      city.dispose();
      await new Promise((r) => setTimeout(r, 2200));
    }
    loading = null;
    setTimeout(() => { app.busy = false; }, 1500);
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

    const wants = alt < ENTER_ALT && !inside && !loading && Math.abs(c.lat) < 84;
    pill.style.display = wants && city?.touched ? '' : 'none';
    if (wants && still > 0.7 && !(city?.touched)) enter(c.lat, c.lon);

    if (city?.ready && city.group.visible) {
      const simDt = app.clock.paused ? 0 : Math.min(dt, 0.05) * app.citySpeed;
      city.update(dt, simDt, app.controls.target);
      app.ambient.visible = true;
      // distance haze / rain murk for everything in the city (planet-scale materials opt out with fog: false)
      app.scene.fog.density = city.fogDensity;
      app.scene.fog.color.copy(city.skyColor).multiplyScalar(0.96);
    } else {
      app.scene.fog.density = 0;
      app.ambient.visible = false;
      app.sky.sunLight.visible = false;
      app.sky.moonLight.visible = false;
    }
  });
}
