// Live real-world data overlays: Open-Meteo weather, USGS 24h earthquakes, OpenSky flights.
import * as THREE from 'three/webgpu';
import { h } from './dom.js';
import { R, llToVec3 } from '../core/geo.js';

export function setupLiveData(app) {
  const root = document.getElementById('ui');
  const { scene, controls } = app;

  const badge = h('div', { class: 'live-badge panel', style: { display: 'none' } });
  root.appendChild(badge);
  const showBadge = (text) => { badge.textContent = text; badge.style.display = text ? '' : 'none'; };

  // ---- 1. Live Weather (Open-Meteo) -----------------------------------------
  async function syncWeather() {
    const { lat, lon } = controls.cur;
    showBadge('Fetching live weather…');
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&current=temperature_2m,precipitation,cloud_cover,wind_speed_10m`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { current } = await res.json();
      const temp = Math.round(current.temperature_2m);
      const wind = Math.round(current.wind_speed_10m);
      const rain = current.precipitation || 0;
      const clouds = current.cloud_cover ?? 0;
      showBadge(`Live: ${temp}°C · ${wind} km/h · ${clouds}% clouds${rain > 0 ? ` · ${rain} mm` : ''}`);
      if (app.city?.weather) {
        app.city.weather.cloudiness = Math.min(1, clouds / 100);
        if (rain > 0.1) {
          const fx = app.city.focus?.x || 0, fz = app.city.focus?.z || 0;
          app.city.weather.addRain(fx, fz, 900, Math.min(250, rain * 35), 300);
        }
      }
    } catch (e) {
      showBadge('Live weather unavailable');
      console.warn('Open-Meteo failed', e);
    }
  }

  // ---- 2. Live Earthquakes (USGS 24h M2.5+) ---------------------------------
  let quakeGroup = null;
  let quakesOn = false;
  async function toggleQuakes(btn) {
    quakesOn = !quakesOn;
    btn.classList.toggle('on', quakesOn);
    if (!quakesOn) {
      if (quakeGroup) quakeGroup.visible = false;
      return;
    }
    if (quakeGroup) { quakeGroup.visible = true; return; }
    showBadge('Loading USGS earthquakes…');
    try {
      const res = await fetch('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson');
      const data = await res.json();
      quakeGroup = new THREE.Group();
      const ringGeo = new THREE.RingGeometry(1, 1.45, 24);
      const up = new THREE.Vector3(0, 0, 1);
      for (const f of data.features || []) {
        const [lon, lat] = f.geometry.coordinates;
        const mag = f.properties.mag || 2.5;
        const pos = llToVec3(lat, lon, R + 8);
        const col = mag >= 5.5 ? 0xef4444 : mag >= 4 ? 0xf97316 : 0xfacc15;
        const mat = new THREE.MeshBasicNodeMaterial({ color: col, side: THREE.DoubleSide, transparent: true, opacity: 0.85 });
        const m = new THREE.Mesh(ringGeo, mat);
        const scale = Math.pow(1.65, mag - 1.5) * 18;
        m.scale.setScalar(scale);
        m.position.copy(pos);
        m.quaternion.setFromUnitVectors(up, pos.clone().normalize());
        m.userData.baseScale = scale;
        m.userData.phase = Math.random() * Math.PI * 2;
        quakeGroup.add(m);
      }
      scene.add(quakeGroup);
      showBadge(`USGS: ${quakeGroup.children.length} earthquakes (24h M2.5+)`);
    } catch (e) {
      quakesOn = false;
      btn.classList.remove('on');
      showBadge('USGS feed unavailable');
      console.warn('USGS failed', e);
    }
  }

  // ---- 3. Live Flights (OpenSky Network) ------------------------------------
  let flightPoints = null;
  let flightsOn = false;
  async function toggleFlights(btn) {
    flightsOn = !flightsOn;
    btn.classList.toggle('on', flightsOn);
    if (!flightsOn) {
      if (flightPoints) flightPoints.visible = false;
      return;
    }
    showBadge('Loading live flights…');
    try {
      const { lat, lon } = controls.cur;
      const d = controls.altKm > 4000 ? 45 : 12;
      const url = `https://opensky-network.org/api/states/all?lamin=${Math.max(-85, lat - d).toFixed(1)}&lomin=${Math.max(-180, lon - d).toFixed(1)}&lamax=${Math.min(85, lat + d).toFixed(1)}&lomax=${Math.min(180, lon + d).toFixed(1)}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const states = (data.states || []).filter((s) => s[5] != null && s[6] != null).slice(0, 1500);
      const pos = new Float32Array(states.length * 3);
      for (let i = 0; i < states.length; i++) {
        const p = llToVec3(states[i][6], states[i][5], R + 12 + (states[i][7] || 9000) * 0.001);
        pos[i * 3] = p.x; pos[i * 3 + 1] = p.y; pos[i * 3 + 2] = p.z;
      }
      if (flightPoints) scene.remove(flightPoints);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      const mat = new THREE.PointsMaterial({ color: 0x38bdf8, size: 4, sizeAttenuation: false });
      flightPoints = new THREE.Points(geo, mat);
      scene.add(flightPoints);
      showBadge(`OpenSky: ${states.length} live flights in region`);
    } catch (e) {
      flightsOn = false;
      btn.classList.remove('on');
      showBadge('OpenSky rate-limited — try again shortly');
      console.warn('OpenSky failed', e);
    }
  }

  // ---- UI Bar (top-center, compact) -----------------------------------------
  const countryBtn = h('button', {
    class: 'chip',
    title: 'Simulate the whole country under the camera (highways, rivers, power grid, macro disasters)',
    onclick: () => {
      if (app.countrySim?.active) { app.countrySim.stop(); countryBtn.classList.remove('on'); return; }
      const c = app.borders.countryAt(controls.cur.lat, controls.cur.lon)
        || (app.selection?.type === 'country' ? app.selection.items[0] : null);
      if (!c) { showBadge('Move over a country or select one first'); return; }
      app.countrySim?.start(c);
      countryBtn.classList.add('on');
    },
  }, 'Country Sim');
  const wxBtn = h('button', { class: 'chip', title: 'Apply real-time weather at current location (Open-Meteo)', onclick: syncWeather }, 'Live Wx');
  const eqBtn = h('button', { class: 'chip', title: 'Toggle live 24h earthquakes (USGS)', onclick: () => toggleQuakes(eqBtn) }, 'Quakes');
  const flBtn = h('button', { class: 'chip', title: 'Toggle live regional flights (OpenSky)', onclick: () => toggleFlights(flBtn) }, 'Flights');
  const bar = h('div', { class: 'live-bar panel' }, countryBtn, wxBtn, eqBtn, flBtn);
  root.appendChild(bar);

  app.frameHooks.push(() => {
    if (quakeGroup?.visible) {
      const t = performance.now() * 0.003;
      for (const m of quakeGroup.children) {
        const s = m.userData.baseScale * (0.85 + 0.35 * Math.sin(t + m.userData.phase));
        m.scale.setScalar(s);
      }
    }
  });
}
