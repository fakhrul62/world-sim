import * as THREE from 'three/webgpu';
import { GlobeControls } from './core/controls.js';
import { SimClock } from './core/clock.js';
import { U, state } from './core/shared.js';
import { R, vec3ToLL, enu } from './core/geo.js';
import { detectQuality } from './core/quality.js';
import { Sky } from './space/sky.js';
import { Globe, loadEarthTextures } from './earth/globe.js';
import { TileGlobe } from './earth/tiles.js';
import { Borders } from './earth/borders.js';
import { Labels } from './earth/labels.js';
import { Satellites } from './space/satellites.js';
import { setupSelection } from './core/select.js';
import { initUI } from './ui/ui.js';
import { setupCity } from './city/manager.js';
import { registerCitySystems } from './city/plugins.js';
import { setupTools } from './ui/tools.js';
import { setupHelp } from './ui/help.js';
import { setupLocate } from './ui/locate.js';
import { setupPlaces } from './ui/places.js';
import { setupCameraUI } from './ui/camera.js';
import { setupGtaWalk } from './ui/gtaWalk.js';
import { setupSandbox } from './ui/sandbox.js';
import { setupLiveData } from './ui/live.js';
import { setupCountrySim } from './earth/countrySim.js';
import { setupPhotogrammetry } from './earth/photogrammetry.js';
import { setupAudio } from './audio/audio.js';
import { setupPost } from './core/post.js';
import { setTextureTier } from './city/lib/textures.js';

const boot = {
  el: document.getElementById('boot'),
  msg: document.getElementById('boot-msg'),
  fill: document.getElementById('boot-fill'),
  set(text, pct) { this.msg.textContent = text; this.fill.style.width = pct + '%'; },
  done() { this.el.classList.add('hide'); setTimeout(() => this.el.remove(), 1000); },
};

async function start() {
  const canvas = document.getElementById('scene');
  const quality = await detectQuality();
  const renderer = new THREE.WebGPURenderer({ canvas, antialias: quality.aa, powerPreference: 'high-performance' });
  await renderer.init();
  renderer.highPrecision = true;                      // planet-sized coordinates need CPU-side model-view
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, quality.maxPixelRatio));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  renderer.setClearColor(0x000000, 1);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 1, 4e5);
  scene.add(camera);

  const manager = new THREE.LoadingManager();
  manager.onProgress = (_u, done, total) => boot.set('Loading planet textures…', 10 + (done / total) * 70);
  const loader = new THREE.TextureLoader(manager);

  const clock = new SimClock();
  const controls = new GlobeControls(camera, canvas);
  const sky = new Sky(scene, loader, quality);
  const tex = loadEarthTextures(loader, quality);
  const globe = new Globe(scene, tex);
  const tiles = new TileGlobe(scene, tex, renderer, quality);
  controls.groundElev = (lat, lon) => tiles.getElevation(lat, lon);

  const borders = new Borders(scene);
  const labels = new Labels(document.getElementById('ui'), borders);
  const satellites = new Satellites(scene);

  const app = {
    renderer, scene, camera, controls, clock, sky, globe, tiles, tex, state, U, THREE, quality, borders, labels, satellites,
    backend: renderer.backend?.isWebGPUBackend ? 'WebGPU' : 'WebGL2',
    fps: 60, simSeconds: 0, frameHooks: [],
  };
  window.app = app;

  // real lights are only used by the lit materials of the city view: HemisphereLight gives sky/ground bounce depth
  app.ambient = new THREE.HemisphereLight(0xa6ccff, 0x5c4f42, 0);
  scene.add(app.ambient);
  renderer.shadowMap.enabled = quality.shadows;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  sky.sunLight.castShadow = quality.shadows;
  sky.sunLight.shadow.mapSize.set(quality.shadowSize, quality.shadowSize);
  sky.sunLight.shadow.bias = -0.0004;
  sky.sunLight.shadow.normalBias = 0.00004;

  setTextureTier(quality.tier);
  // the one place a frame is drawn; post-processing may replace this
  app.render = () => renderer.render(scene, camera);

  app.inspectorExtras = [];
  app.extraTools = [];
  app.toolExtras = {};
  setupSelection(app);
  registerCitySystems(app);
  setupCity(app);
  // notable spacecraft get a name tag
  labels.extra = () => {
    if (!satellites.ready || satellites.visible === false || state.altKm < 400) return [];
    const out = [];
    for (let i = 0; i < satellites.count; i++) {
      if (satellites.kinds[i] !== 'station') continue;
      out.push({ text: satellites.meta[i].name.replace(/ \(.*\)/, ''), pos: satellites.worldPos(i), cls: 'sat', pri: 5000, item: { onPick: () => app.setSelection({ type: 'satellite', name: satellites.meta[i].name, index: i }) } });
    }
    return out;
  };
  const baseExtra = labels.extra;
  labels.extra = () => {
    const out = baseExtra();
    const city = app.city;
    if (city?.ready && city.group.visible && state.altKm < 6) {
      city.labelItems ??= buildCityLabels(city);
      const close = state.altKm < 1.1;
      for (const l of city.labelItems) if (close || l.cls !== 'city') out.push(l);
    }
    return out;
  };
  function buildCityLabels(city) {
    const items = [];
    const mk = (x, z, text, cls, pri, h = 30) => {
      const pos = city.toWorld(new THREE.Vector3(x, city.heightAt(x, z) + h, z));
      items.push({ text, pos, cls, pri, occlude: false, item: { onPick: () => {} } });
    };
    for (const p of city.osm.places) mk(p.x, p.z, p.name, 'region', 3000 - (p.rank || 0) * 10, 60);
    const major = new Set(['hospital', 'college', 'school', 'stadium', 'park', 'railway', 'town_hall', 'castle', 'museum', 'place_of_worship', 'lodging', 'bus']);
    let n = 0;
    for (const p of city.osm.pois) { if (p.name && major.has(p.cls) && n++ < 120) mk(p.x, p.z, p.name, 'city', 900 - n, 25); }
    const seen = new Set();
    for (const s of city.roads.segs) {
      if (!s.name || s.rank < 3 || seen.has(s.name) || s.len < 60) continue;
      seen.add(s.name);
      const p = city.roads.pointOnSeg(s, s.len / 2);
      mk(p.x, p.z, s.name, 'sat street', 1500 + s.rank * 20, 8);
    }
    return items;
  }

  const dataReady = Promise.all([
    borders.load().catch((e) => console.warn('borders failed', e)),
    labels.load().catch((e) => console.warn('cities failed', e)),
  ]);
  satellites.load().catch((e) => console.warn('satellites failed', e));

  await Promise.all([new Promise((res) => { manager.onLoad = res; }), dataReady]);
  boot.set('Compiling shaders…', 85);

  window.addEventListener('resize', () => {
    renderer.setSize(window.innerWidth, window.innerHeight, false);
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
  });

  let last = performance.now(), acc = 0, frames = 0;
  const up = new THREE.Vector3();

  let forcedDt = null;
  function frame() {
    const now = performance.now();
    const dt = forcedDt ?? Math.min(0.1, (now - last) / 1000);
    last = now;
    acc += dt; frames++;
    if (acc >= 0.5) { app.fps = frames / acc; acc = 0; frames = 0; }

    const simDt = clock.tick(dt);
    app.simSeconds += simDt;
    U.time.value += dt;

    controls.update(dt);
    state.altKm = controls.altKm;
    up.copy(camera.position).normalize();
    state.dayAtCamera = THREE.MathUtils.smoothstep(up.dot(U.sunDir.value), -0.12, 0.18);

    sky.update(clock.date, camera);
    globe.update(state.altKm, clock.ms / 1000);
    tiles.update(camera, window.innerHeight);
    borders.update(state.altKm);
    satellites.update(clock.ms, sky.gast, U.sunDir.value, state.altKm);
    labels.update(camera, state.altKm, window.innerWidth, window.innerHeight);
    if (globe.fallback.visible && tiles.rootsReady && tiles.readyCount > 0) globe.fallback.visible = false;

    for (const h of app.frameHooks) h(dt, simDt);
    beginGpuTimer();
    app.render();
    governor(dt);
  }

  // ---- dynamic resolution + 100% Full-Res lock ---------------------------------------------
  // Real GPU time comes from timestamp queries, so it is unaffected by vsync or by the browser
  // throttling a background window. Resolution drops only when the GPU truly cannot keep up,
  // unless the user enables Full-Res 100% mode.
  const basePR = Math.min(window.devicePixelRatio, quality.maxPixelRatio);
  const gpuTimer = renderer.backend?.hasTimestamp ? new THREE.GPUTimer(renderer) : null;
  app.gpuMs = 0; app.resScale = 1; app.autoRes = localStorage.getItem('ws.fullres') !== '1';
  app.setFullRes = (on) => {
    app.autoRes = !on;
    localStorage.setItem('ws.fullres', on ? '1' : '0');
    if (on) {
      app.resScale = 1;
      const pr = Math.min(window.devicePixelRatio || 1, 2.5);
      renderer.setPixelRatio(pr);
      renderer.setSize(window.innerWidth, window.innerHeight, false);
    } else {
      renderer.setPixelRatio(basePR * app.resScale);
      renderer.setSize(window.innerWidth, window.innerHeight, false);
    }
  };
  if (!app.autoRes) app.setFullRes(true);
  let timing = false, timerBusy = false, sinceChange = 0, frameNo = 0;
  function beginGpuTimer() {
    timing = !!gpuTimer && !timerBusy && (frameNo++ & 1) === 0;
    if (timing) { try { gpuTimer.begin(); } catch { timing = false; } }
  }
  function governor(dt) {
    if (timing) {
      timerBusy = true;
      gpuTimer.end().then((r) => { if (r && r.delta > 0) app.gpuMs = app.gpuMs ? app.gpuMs * 0.85 + r.delta * 0.15 : r.delta; })
        .catch(() => {}).finally(() => { timerBusy = false; });
    }
    sinceChange += dt;
    if (!gpuTimer || !app.autoRes || app.busy || sinceChange < 1.4 || !app.gpuMs) return;
    let s = app.resScale;
    const minScale = quality.tier === 'ultra' ? 0.92 : quality.tier === 'high' ? 0.85 : 0.72;
    if (app.gpuMs > 22) s = Math.max(minScale, s * (app.gpuMs > 35 ? 0.9 : 0.95));
    else if (app.gpuMs < 15 && s < 1) s = Math.min(1, s * 1.08);
    if (Math.abs(s - app.resScale) > 0.01) {
      app.resScale = s; sinceChange = 0; app.gpuMs = 0;
      renderer.setPixelRatio(basePR * s);
      renderer.setSize(window.innerWidth, window.innerHeight, false);
    }
  }

  // GPU cost probe for tuning: average true GPU time of n frames (ms)
  app.bench = async (n = 12) => {
    if (!gpuTimer) return -1;
    while (timerBusy) await new Promise((r) => setTimeout(r, 5));
    let sum = 0, k = 0;
    for (let i = 0; i < n; i++) {
      gpuTimer.begin();
      renderer.render(scene, camera);
      const r = await gpuTimer.end();
      if (r && i > 1) { sum += r.delta; k++; }
    }
    return +(sum / Math.max(1, k)).toFixed(2);
  };

  // Test hook: browsers stop animation frames for windows that are not on screen. pump() runs
  // frames by hand with a fixed time step so the simulation can be exercised regardless.
  app.pump = async (n = 30, dt = 1 / 30) => {
    forcedDt = dt;
    try { for (let i = 0; i < n; i++) { frame(); await new Promise((r) => setTimeout(r, 0)); } } finally { forcedDt = null; }
  };

  await renderer.compileAsync?.(scene, camera).catch(() => {});
  renderer.setAnimationLoop(frame);
  boot.set('Ready', 100);
  setTimeout(() => boot.done(), 350);

  initUI(app);
  setupSandbox(app);
  setupTools(app);
  setupGtaWalk(app);
  setupCameraUI(app);
  setupLiveData(app);
  setupCountrySim(app);
  setupPhotogrammetry(app);
  setupHelp(app);
  setupLocate(app);
  for (const [name, fn] of [['places', setupPlaces], ['audio', setupAudio], ['post', setupPost]]) {
    try { await fn(app); } catch (e) { console.error(`optional module "${name}" failed to start`, e); }
  }
}

start().catch((err) => {
  console.error(err);
  boot.set('Failed to start: ' + (err?.message || err), 0);
});
