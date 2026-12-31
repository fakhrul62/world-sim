// "Where am I": asks the browser for the device position, keeps the most accurate of several
// fixes, lets the user correct it by hand, and marks it at every zoom level (label) and on the
// ground of a simulated area (accuracy ring).
// The position stays in this page and in this browser's localStorage. The only thing here that
// sends it anywhere is the "Look up my address" action, which says so.
import * as THREE from 'three/webgpu';
import { vec4 } from 'three/tsl';
import { h, icon, topStack } from './dom.js';
import { R, llToVec3, haversine, wrapLon } from '../core/geo.js';
import { reverseGeocode, llToLocal } from './places.js';

const ME_KEY = 'ws.me';
const WATCH_MS = 20000;            // how long the device is given to improve its fix
const GOOD_M = 25;                 // accuracy at which listening stops early
const SOURCES = { device: 'This device (browser location)', view: 'Set by you (view centre)', typed: 'Set by you (typed coordinates)', picked: 'Set by you (picked on the map)' };
const fmtM = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`);

/** "23.8015, 90.3520", "23.8015 90.3520", "23.8015N 90.3520E", "(-33.86, 151.21)" -> { lat, lon } or null. */
export function parseLatLon(text) {
  const m = /^\(?\s*([+-]?\d+(?:\.\d+)?)\s*°?\s*([NS])?\s*[,;\s]\s*([+-]?\d+(?:\.\d+)?)\s*°?\s*([EW])?\s*\)?$/i.exec(String(text).trim());
  if (!m) return null;
  let lat = parseFloat(m[1]), lon = parseFloat(m[3]);
  if (m[2]) lat = Math.abs(lat) * (m[2].toUpperCase() === 'S' ? -1 : 1);
  if (m[4]) lon = Math.abs(lon) * (m[4].toUpperCase() === 'W' ? -1 : 1);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

export function setupLocate(app) {
  const root = document.getElementById('ui');
  const toast = h('div', { class: 'city-toast panel locate-toast', style: { display: 'none' } });
  topStack().appendChild(toast);
  let toastTimer = 0;
  const say = (text, ms = 5000, extra = null) => {
    toast.replaceChildren(h('div', { class: 'row' }, icon('locate', 15), h('span', {}, text)));
    if (extra) toast.appendChild(extra);
    toast.style.display = '';
    clearTimeout(toastTimer);
    if (ms) toastTimer = setTimeout(() => { toast.style.display = 'none'; }, ms);
  };

  const btn = h('button', { class: 'icon-btn locate-btn', title: 'Find my location (L)', onclick: () => locate() }, icon('locate', 17));
  document.querySelector('.brand-bar')?.appendChild(btn);

  // marks the exact middle of the screen while the panel is open: that is "the view centre"
  const cross = h('div', { class: 'me-cross', style: { display: 'none' } });
  root.appendChild(cross);

  // ---- the remembered position ---------------------------------------------------------------------
  /** null | { lat, lon, acc (metres; 0 when set by hand), src: 'device' | 'view' | 'typed' | 'picked', t } */
  app.myLocation = null;
  const remember = () => {
    try {
      if (app.myLocation) localStorage.setItem(ME_KEY, JSON.stringify(app.myLocation));
      else localStorage.removeItem(ME_KEY);
    } catch { /* private mode: the position simply is not remembered */ }
  };
  const recall = () => {
    try {
      const j = JSON.parse(localStorage.getItem(ME_KEY) || 'null');
      if (!j || !Number.isFinite(j.lat) || !Number.isFinite(j.lon) || Math.abs(j.lat) > 90 || Math.abs(j.lon) > 180) return null;
      return { lat: j.lat, lon: j.lon, acc: Number.isFinite(j.acc) && j.acc > 0 ? j.acc : 0, src: SOURCES[j.src] ? j.src : 'typed', t: +j.t || 0 };
    } catch { return null; }
  };

  // ---- marker: a label at every zoom level ------------------------------------------------------------
  const pos = new THREE.Vector3(), tmp = new THREE.Vector3(), loc = { x: 0, z: 0 };
  const prev = app.labels.extra;
  app.labels.extra = () => {
    const out = prev();
    const me = app.myLocation;
    if (me) {
      // inside a simulated area the label stands on the simulated ground, so it does not drift when the view tilts
      const city = app.city;
      let onPatch = false;
      if (city?.ready && city.group.visible) {
        llToLocal(city, me.lat, me.lon, loc);
        if (city.inside(loc.x, loc.z)) { city.toWorld(tmp.set(loc.x, city.heightAt(loc.x, loc.z) + 1.5, loc.z), pos); onPatch = true; }
      }
      if (!onPatch) llToVec3(me.lat, me.lon, R + app.tiles.getElevation(me.lat, me.lon) + 0.003, pos);
      out.push({ text: 'You are here', pos, cls: 'me', pri: 9000, item: { onPick: () => select(true) } });
    }
    return out;
  };

  // ---- marker: accuracy circle on the ground of the simulated area -------------------------------------
  let ring = null;
  const dropRing = () => {
    if (!ring) return;
    ring.parent?.remove(ring);
    ring.geometry.dispose(); ring.material.dispose();
    ring = null;
  };
  function drawRing() {
    dropRing();
    const me = app.myLocation, city = app.city;
    if (!me || !city?.ready || !city.group || !city.dem) return;
    const c = llToLocal(city, me.lat, me.lon);
    if (!Number.isFinite(c.x) || !Number.isFinite(c.z) || !city.inside(c.x, c.z)) return;
    const p = [], idx = [];
    // a band draped over the terrain; pieces that would fall outside the patch are left out
    const band = (r0, r1, n) => {
      const base = p.length / 3;
      for (let i = 0; i <= n; i++) {
        const a = (i / n) * Math.PI * 2, cs = Math.cos(a), sn = Math.sin(a);
        for (const r of [r0, r1]) { const x = c.x + cs * r, z = c.z + sn * r; p.push(x, city.heightAt(x, z) + 0.45, z); }
      }
      for (let i = 0; i < n; i++) {
        const a = ((i + 0.5) / n) * Math.PI * 2;
        if (!city.inside(c.x + Math.cos(a) * r1, c.z + Math.sin(a) * r1, 1)) continue;
        const v = base + i * 2;
        idx.push(v, v + 1, v + 2, v + 1, v + 3, v + 2);
      }
    };
    band(0, 1.4, 20);                                             // the spot itself
    const r = me.src === 'device' ? me.acc : 0;
    if (r > 4 && r < city.half * 2.5) {
      const w = Math.min(4, Math.max(0.7, r * 0.015));
      band(r - w / 2, r + w / 2, Math.min(200, Math.max(48, Math.round(r * 0.5))));
    }
    if (!idx.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
    const up = new Float32Array(p.length);
    for (let i = 1; i < up.length; i += 3) up[i] = 1;
    g.setAttribute('normal', new THREE.BufferAttribute(up, 3));
    g.setIndex(idx);
    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -12 });
    m.colorNode = vec4(0.16, 0.56, 1.0, 1.0);
    m.opacity = 0.9;
    ring = new THREE.Mesh(g, m);
    ring.renderOrder = 80;
    ring.frustumCulled = false;
    city.group.add(ring);
  }
  app.on('cityEnter', () => { try { drawRing(); } catch (e) { console.error('location ring failed', e); } });
  app.on('cityLeave', dropRing);

  // ---- the panel ----------------------------------------------------------------------------------------
  let typing = false, typed = '', typeError = '', address = null;     // address: { key, text }
  const shown = () => app.selection === meSel;
  const redraw = () => { if (shown()) app.refreshInspector?.(); };
  const fmt = (v, p, n) => `${Math.abs(v).toFixed(5)}°${v >= 0 ? p : n}`;
  const fly = () => { const me = app.myLocation; if (me) app.controls.flyTo({ lat: me.lat, lon: me.lon, dist: Math.max(1.2, (me.acc / 1000) * 2.5), tilt: 0.6 }); };

  function describe() {
    const me = app.myLocation;
    if (!me) return null;
    let near = null, best = Infinity;
    for (const c of app.labels.cities || []) { const d = haversine(me.lat, me.lon, c.lat, c.lon); if (d < best) { best = d; near = c; } }
    const country = app.borders.countryAt(me.lat, me.lon);
    const device = me.src === 'device';
    const grade = me.acc <= 30 ? 'GPS-grade' : me.acc <= 200 ? 'Wi-Fi estimate' : 'rough network estimate';

    const box = h('div', { class: 'me-box' });
    if (typing) {
      const quiet = (e) => e.stopPropagation();            // typing must not trigger the app's keyboard shortcuts
      const input = h('input', {
        class: 'rw-input', type: 'text', placeholder: '23.8015, 90.3520', autocomplete: 'off', value: typed,
        oninput: () => { typed = input.value; },
        onkeydown: (e) => { quiet(e); if (e.key === 'Enter') submit(); if (e.key === 'Escape') { typing = false; redraw(); } },
        onkeyup: quiet,
      });
      const submit = () => {
        const ll = parseLatLon(input.value);
        if (!ll) { typeError = 'Write latitude, longitude in decimal degrees, for example 23.8015, 90.3520'; redraw(); return; }
        typing = false; typed = ''; typeError = '';
        setMyLocation(ll.lat, ll.lon, { src: 'typed', fly: true });
      };
      box.append(
        h('div', { class: 'row' }, input, h('button', { class: 'btn primary', onclick: submit }, 'Set'), h('button', { class: 'btn', onclick: () => { typing = false; typeError = ''; redraw(); } }, 'Cancel')),
        h('div', { class: 'rw-fine' + (typeError ? ' me-err' : '') }, typeError || 'Latitude, longitude. In Google Maps or OpenStreetMap, right-click your real spot to see and copy them.'));
      setTimeout(() => { if (input.isConnected) input.focus(); }, 0);
    }
    if (address && address.key === me.lat + ',' + me.lon) {
      box.append(h('div', { class: 'rw-addr' }, address.text), h('div', { class: 'rw-fine' }, 'Address: © OpenStreetMap contributors, via Nominatim.'));
    }

    return {
      kicker: device ? 'Device location' : 'Location set by you', title: 'You are here',
      rows: [
        ['Latitude', fmt(me.lat, 'N', 'S')], ['Longitude', fmt(me.lon, 'E', 'W')],
        ['Source', SOURCES[me.src] || me.src],
        device ? ['Accuracy (as reported)', `± ${fmtM(me.acc)} · ${grade}`] : ['Accuracy', 'the exact spot you chose'],
        ['Country', country ? country.name : '–'],
        ['Nearest city', near ? `${near.name} (${best < 10 ? best.toFixed(1) : Math.round(best)} km)` : '–'],
      ],
      live: () => [['Solar time', new Date(app.clock.ms + (me.lon / 15) * 3600e3).toISOString().slice(11, 16)]],
      actions: [
        { label: 'Simulate my area', icon: 'bolt', primary: true, onClick: () => app.enterCity(me.lat, me.lon) },
        { label: 'Fly here', icon: 'locate', onClick: fly },
        { label: 'Set my location to the view centre', icon: 'target', onClick: () => { const c = app.controls.cur; setMyLocation(c.lat, c.lon, { src: 'view' }); } },
        { label: 'Type coordinates', icon: 'plus', onClick: () => { typing = !typing; typeError = ''; redraw(); } },
        { label: 'Look up my address', icon: 'search', onClick: lookUpAddress },
        { label: 'Ask this device again', icon: 'reset', onClick: () => locate() },
        { label: 'Forget', icon: 'close', onClick: forget },
      ],
      custom: box.childNodes.length ? box : null,
      note: (device
        ? `Desktop computers have no GPS: the browser estimates the position from nearby Wi-Fi and the internet connection, so it can be off by hundreds of metres or more, sometimes further than the accuracy it reports. A phone gives a far better fix${me.acc > 100 ? ' (open Google Maps on your phone, long-press where you are and copy the coordinates into “Type coordinates”)' : ''}. `
        : 'You placed this marker yourself. ')
        + 'To correct it, move the map until your real spot is under the small circle in the middle of the screen and press “Set my location to the view centre”, type the coordinates, or click your building or street and press “I am here”. '
        + 'The position is remembered in this browser only. “Look up my address” sends it to OpenStreetMap’s Nominatim service; nothing else here sends it anywhere.',
    };
  }

  const meSel = {
    type: 'me', name: 'My location', sticky: true, describe,
    onSelect: () => { cross.style.display = ''; },
    onDeselect: () => { cross.style.display = 'none'; typing = false; typeError = ''; },
  };
  function select(flyThere) {
    if (!app.myLocation) return;
    app.setSelection(meSel);
    if (flyThere) fly();
  }

  /**
   * Put the "You are here" marker somewhere and remember it.
   * opts: acc (metres, 0 = exact), src ('device' | 'view' | 'typed' | 'picked'), fly (move the camera), show (open the panel).
   */
  function setMyLocation(lat, lon, { acc = 0, src = 'picked', fly: flyThere = false, show = true } = {}) {
    lat = +lat; lon = wrapLon(+lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90) return false;
    if (src !== 'device' && stopWatch()) toast.style.display = 'none';      // a late device fix must not overwrite a correction
    app.myLocation = { lat, lon, acc: Number.isFinite(acc) && acc > 0 ? acc : 0, src: SOURCES[src] ? src : 'picked', t: Date.now() };
    address = null;
    remember();
    btn.classList.add('on');
    try { drawRing(); } catch (e) { console.error('location ring failed', e); }
    if (show) select(flyThere); else { redraw(); if (flyThere) fly(); }
    return true;
  }
  app.setMyLocation = setMyLocation;

  function forget() {
    if (stopWatch()) toast.style.display = 'none';
    app.myLocation = null;
    address = null; typing = false;
    remember();
    dropRing();
    btn.classList.remove('on');
    if (shown()) app.setSelection(null);
  }
  app.forgetMyLocation = forget;

  // explicit click only: this is the one place the position leaves the page
  function lookUpAddress() {
    const me = app.myLocation;
    if (!me) return;
    const key = me.lat + ',' + me.lon;
    address = { key, text: 'Asking OpenStreetMap (Nominatim) for the address…' };
    redraw();
    reverseGeocode(me.lat, me.lon)
      .then((a) => a.name, (err) => 'Address lookup failed (' + (err?.message || 'network') + ').')
      .then((text) => { if (address?.key === key) { address.text = text; redraw(); } });
  }

  // ---- asking the device ------------------------------------------------------------------------------
  let watchId = null, watchTimer = 0;
  /** Stops listening to the device; true when it was listening. */
  function stopWatch() {
    const was = watchId != null;
    if (was) { try { navigator.geolocation.clearWatch(watchId); } catch { /* already gone */ } }
    watchId = null;
    clearTimeout(watchTimer);
    btn.classList.remove('busy');
    return was;
  }

  function locate() {
    if (!('geolocation' in navigator)) { say('This browser has no location service.', 9000, byHand()); return; }
    stopWatch();
    btn.classList.add('busy');
    say('Finding your location… listening for up to 20 seconds and keeping the most accurate fix.', 0);
    // a spot set by hand is trusted over a device fix whose own error circle contains it
    let manual = app.myLocation && app.myLocation.src !== 'device' ? app.myLocation : null;
    let best = null, kept = null, lastErr = null;

    const finish = () => {
      if (watchId == null) return;
      stopWatch();
      if (!best) {
        const code = lastErr?.code;
        say(code === 1 ? 'Location is blocked. Allow location for this page (lock icon in the address bar) and turn on Windows Location, then try again.'
          : code === 3 || !lastErr ? 'The device did not report a position in time.'
            : 'Your location is not available right now.', 12000, byHand());
        return;
      }
      if (kept) { say(`The device reports a position ${fmtM(kept.d)} from the spot you set by hand, accurate only to ± ${fmtM(best.acc)}, so your own spot is kept.`, 9000); return; }
      say(best.acc <= 30 ? `Location found, accurate to about ± ${fmtM(best.acc)}.`
        : `Best fix: ± ${fmtM(best.acc)}. That is a Wi-Fi / network estimate, not GPS, and can be further off than that. If the marker is not where you are, correct it in the panel.`, best.acc <= 30 ? 5000 : 11000);
    };

    const onFix = (p) => {
      const c = p?.coords;
      if (watchId == null || !c || !Number.isFinite(c.latitude) || !Number.isFinite(c.longitude)) return;
      const acc = Number.isFinite(c.accuracy) && c.accuracy > 0 ? c.accuracy : 5000;      // unknown counts as poor
      if (best && acc >= best.acc) return;
      const first = !best;
      best = { lat: c.latitude, lon: c.longitude, acc };
      const d = manual ? haversine(manual.lat, manual.lon, best.lat, best.lon) * 1000 : Infinity;
      if (manual && d <= Math.max(acc, 30)) {
        kept = { d };
        if (first) select(true);
      } else {
        kept = null; manual = null;
        // later, better fixes move the marker; they re-open the panel or move the camera only if the user is still on it
        setMyLocation(best.lat, best.lon, { acc, src: 'device', show: first, fly: first || shown() });
      }
      if (acc < GOOD_M) finish();
      else say(`± ${fmtM(acc)} so far… still listening for a more accurate fix.`, 0);
    };
    const onError = (err) => {
      lastErr = err;
      if (err?.code === 1) finish();                       // permission denied: nothing more will come
    };

    watchTimer = setTimeout(finish, WATCH_MS);
    try {
      watchId = navigator.geolocation.watchPosition(onFix, onError, { enableHighAccuracy: true, timeout: WATCH_MS, maximumAge: 0 });
    } catch (e) {
      watchId = -1; lastErr = e;
      finish();
    }
  }
  app.locateMe = locate;

  // offered when the device cannot help: start from the middle of the screen and correct from there
  const byHand = () => h('div', { class: 'row' }, h('button', {
    class: 'btn', onclick: () => { toast.style.display = 'none'; const c = app.controls.cur; setMyLocation(c.lat, c.lon, { src: 'view' }); },
  }, icon('target', 14), 'Set it by hand: use the view centre'));

  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.code === 'KeyL' && !e.ctrlKey && !e.metaKey && !e.altKey) locate();
  });

  // a remembered position shows its marker again, without moving the camera
  const saved = recall();
  if (saved) { app.myLocation = saved; btn.classList.add('on'); }
}
