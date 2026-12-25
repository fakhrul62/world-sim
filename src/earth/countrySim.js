// Layer 1 of the 3-Layer Whole-Country Architecture:
// Loads an entire country's national highways, railways, major rivers, city power grid,
// animated inter-city traffic pulses, and country-scale cyclones / monsoon floods / blackout cascades.
// Any local 3D street simulation entered inside the country inherits live wind, flood, and power state.
import * as THREE from 'three/webgpu';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { R, DEG, llToVec3, haversine, clamp } from '../core/geo.js';
import { h, icon, fmtNum } from '../ui/dom.js';

let _tplPromise = null;
const tileTemplate = () => (_tplPromise ??= fetch('https://tiles.openfreemap.org/planet').then((r) => r.json()).then((j) => j.tiles[0]));

const mercX = (lon) => (lon + 180) / 360;
const mercY = (lat) => { const s = Math.sin(clamp(lat, -85, 85) * DEG); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };
const tileLon = (tx, dim) => (tx / dim) * 360 - 180;
const tileLat = (ty, dim) => Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / dim))) / DEG;

function pointInCountry(lon, lat, country) {
  const b = country.bbox;
  if (lon < b[0] - 0.1 || lon > b[2] + 0.1 || lat < b[1] - 0.1 || lat > b[3] + 0.1) return false;
  for (const poly of country.polys) {
    let inside = false;
    for (const ring of poly) {
      for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
        const xi = ring[i], yi = ring[i + 1], xj = ring[j], yj = ring[j + 1];
        if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
      }
    }
    if (inside) return true;
  }
  return false;
}

const MAJOR_ROADS = new Set(['motorway', 'trunk', 'primary', 'secondary']);
const RAIL_CLASSES = new Set(['rail', 'transit']);

export function setupCountrySim(app) {
  const root = document.getElementById('ui');
  const { scene, controls, borders, labels } = app;

  const group = new THREE.Group();
  group.visible = false;
  scene.add(group);

  const sim = {
    active: false,
    country: null,
    cities: [],        // { name, lat, lon, pop, pos, power: true, flooded: 0, mesh }
    roadPaths: [],     // [[lat0, lon0, lat1, lon1, ...]]
    cyclone: null,     // { lat, lon, vLat, vLon, radiusKm, vmaxKmh, mesh, ring }
    floodLevel: 0,     // 0..1 country monsoon surge
    blackoutActive: false,
    trafficAgents: [], // { pathIdx, segIdx, t, speed, dir }
    trafficGeo: null,
    trafficPos: null,
    trafficCol: null,
    roadMesh: null,
    riverMesh: null,
    gridMesh: null,
    cityGroup: null,
    stats: { highways: 0, rivers: 0, citiesOnline: 0, citiesTotal: 0, affectedPop: 0, maxWindKmh: 0 },
  };

  // ---- HUD Panel (left side when Country Sim is active) ---------------------
  const titleEl = h('div', { class: 'title' }, 'Country Simulation');
  const subEl = h('div', { class: 'dim tiny', style: { marginBottom: '8px' } }, '');
  const statsBox = h('div', { class: 'kvs', style: { marginTop: '8px' } });
  const cycBtn = h('button', { class: 'chip', onclick: () => toggleCountryCyclone() }, 'Country Cyclone');
  const floodBtn = h('button', { class: 'chip', onclick: () => toggleMonsoonFlood() }, 'Monsoon Flood');
  const gridBtn = h('button', { class: 'chip', onclick: () => triggerBlackoutCascade() }, 'Grid Blackout');
  const resetBtn = h('button', { class: 'btn', onclick: () => resetDisasters() }, icon('reset', 14), 'Clear disasters');
  const exitBtn = h('button', { class: 'btn', onclick: () => stop() }, icon('close', 14), 'Exit country');

  const panel = h('div', { class: 'country-panel panel', style: { display: 'none' } },
    h('div', { class: 'kicker' }, 'WHOLE-COUNTRY MACRO SIM'),
    titleEl,
    subEl,
    h('div', { class: 'row', style: { flexWrap: 'wrap', gap: '5px' } }, cycBtn, floodBtn, gridBtn),
    statsBox,
    h('div', { class: 'row', style: { marginTop: '10px', gap: '6px' } }, resetBtn, exitBtn));
  root.appendChild(panel);

  function clearMeshes() {
    while (group.children.length) {
      const ch = group.children[0];
      group.remove(ch);
      ch.traverse((o) => {
        o.geometry?.dispose();
        if (o.material) for (const m of [].concat(o.material)) m.dispose?.();
      });
    }
    sim.roadMesh = sim.riverMesh = sim.gridMesh = sim.cityGroup = sim.trafficGeo = sim.cyclone = null;
    sim.roadPaths = [];
    sim.cities = [];
    sim.trafficAgents = [];
  }

  function stop() {
    clearMeshes();
    sim.active = false;
    sim.country = null;
    sim.floodLevel = 0;
    sim.blackoutActive = false;
    group.visible = false;
    panel.style.display = 'none';
    cycBtn.classList.remove('on');
    floodBtn.classList.remove('on');
    gridBtn.classList.remove('on');
  }

  async function start(country) {
    if (!country) return;
    stop();
    sim.country = country;
    sim.active = true;
    panel.style.display = '';
    titleEl.textContent = country.long || country.name;
    subEl.textContent = 'Streaming national highways, rivers & power grid…';
    group.visible = true;

    const [minLon, minLat, maxLon, maxLat] = country.bbox;
    const spanDeg = Math.max(maxLon - minLon, maxLat - minLat);
    // Choose vector zoom so the whole country fits in ~12-36 tiles
    let z = spanDeg > 28 ? 6 : spanDeg > 14 ? 7 : spanDeg > 6 ? 8 : spanDeg > 2.5 ? 9 : 10;
    const dim = 2 ** z;
    let tx0 = Math.floor(mercX(minLon) * dim), tx1 = Math.floor(mercX(maxLon) * dim);
    let ty0 = Math.floor(mercY(maxLat) * dim), ty1 = Math.floor(mercY(minLat) * dim);
    while ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 42 && z > 5) {
      z--;
      const d2 = 2 ** z;
      tx0 = Math.floor(mercX(minLon) * d2); tx1 = Math.floor(mercX(maxLon) * d2);
      ty0 = Math.floor(mercY(maxLat) * d2); ty1 = Math.floor(mercY(minLat) * d2);
    }
    const finalDim = 2 ** z;

    const tpl = await tileTemplate();
    const jobs = [];
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const url = tpl.replace('{z}', z).replace('{x}', tx).replace('{y}', ty);
        jobs.push(fetch(url).then((r) => (r.ok ? r.arrayBuffer() : null)).then((buf) => ({ tx, ty, buf })).catch(() => ({ tx, ty, buf: null })));
      }
    }
    const tiles = await Promise.all(jobs);
    if (!sim.active || sim.country !== country) return;

    const roadSegs = [], riverSegs = [];
    const vA = new THREE.Vector3(), vB = new THREE.Vector3();
    const rRoad = R + 0.35, rRiver = R + 0.25;

    for (const { tx, ty, buf } of tiles) {
      if (!buf) continue;
      let vt;
      try { vt = new VectorTile(new PbfReader(new Uint8Array(buf))); } catch { continue; }

      const readLines = (layerName, filterFn, destVerts, rad, keepPaths) => {
        const layer = vt.layers[layerName];
        if (!layer) return;
        for (let i = 0; i < layer.length; i++) {
          const f = layer.feature(i);
          if (f.type !== 2) continue;
          if (!filterFn(f.properties || {})) continue;
          const ext = f.extent || 4096;
          for (const line of f.loadGeometry()) {
            if (line.length < 2) continue;
            // Sample midpoint to check if inside country
            const mid = line[line.length >> 1];
            const mLon = tileLon(tx + mid.x / ext, finalDim);
            const mLat = tileLat(ty + mid.y / ext, finalDim);
            if (!pointInCountry(mLon, mLat, country)) continue;
            const path = keepPaths ? [] : null;
            for (let k = 0; k < line.length - 1; k++) {
              const p0 = line[k], p1 = line[k + 1];
              const lon0 = tileLon(tx + p0.x / ext, finalDim), lat0 = tileLat(ty + p0.y / ext, finalDim);
              const lon1 = tileLon(tx + p1.x / ext, finalDim), lat1 = tileLat(ty + p1.y / ext, finalDim);
              llToVec3(lat0, lon0, rad, vA);
              llToVec3(lat1, lon1, rad, vB);
              destVerts.push(vA.x, vA.y, vA.z, vB.x, vB.y, vB.z);
              if (path) {
                if (k === 0) path.push(lat0, lon0);
                path.push(lat1, lon1);
              }
            }
            if (path && path.length >= 4) sim.roadPaths.push(path);
          }
        }
      };

      readLines('transportation', (p) => MAJOR_ROADS.has(p.class) || RAIL_CLASSES.has(p.class), roadSegs, rRoad, true);
      readLines('waterway', () => true, riverSegs, rRiver, false);
    }

    // ---- 1. National Highways Mesh ------------------------------------------
    if (roadSegs.length) {
      const rg = new THREE.BufferGeometry();
      rg.setAttribute('position', new THREE.Float32BufferAttribute(roadSegs, 3));
      const rm = new THREE.LineBasicNodeMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.72, fog: false });
      sim.roadMesh = new THREE.LineSegments(rg, rm);
      sim.roadMesh.renderOrder = 60;
      group.add(sim.roadMesh);
    }

    // ---- 2. National River Network Mesh -------------------------------------
    if (riverSegs.length) {
      const wg = new THREE.BufferGeometry();
      wg.setAttribute('position', new THREE.Float32BufferAttribute(riverSegs, 3));
      const wm = new THREE.LineBasicNodeMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.65, fog: false });
      sim.riverMesh = new THREE.LineSegments(wg, wm);
      sim.riverMesh.renderOrder = 59;
      group.add(sim.riverMesh);
    }

    // ---- 3. City Hubs + National Power Grid Backbone (MST) ------------------
    const cList = (labels.cities || [])
      .filter((c) => c.country === country.long || c.country === country.name || pointInCountry(c.lon, c.lat, country))
      .sort((a, b) => (b.pop || 0) - (a.pop || 0))
      .slice(0, 65);

    sim.cityGroup = new THREE.Group();
    const ringGeo = new THREE.RingGeometry(1, 1.55, 20);
    const upZ = new THREE.Vector3(0, 0, 1);

    for (const c of cList) {
      const pos = llToVec3(c.lat, c.lon, R + 0.65);
      const mat = new THREE.MeshBasicNodeMaterial({ color: 0x34d399, side: THREE.DoubleSide, transparent: true, opacity: 0.9, fog: false });
      const m = new THREE.Mesh(ringGeo, mat);
      const sc = clamp(Math.log10(Math.max(10000, c.pop || 50000)) * 2.4, 4, 15);
      m.scale.setScalar(sc);
      m.position.copy(pos);
      m.quaternion.setFromUnitVectors(upZ, pos.clone().normalize());
      sim.cityGroup.add(m);
      sim.cities.push({ name: c.name, lat: c.lat, lon: c.lon, pop: c.pop || 50000, pos, power: true, flooded: 0, mesh: m, mat, baseScale: sc });
    }
    group.add(sim.cityGroup);

    // Prim's MST to connect cities into a national power transmission grid
    if (sim.cities.length >= 2) {
      const n = sim.cities.length;
      const used = new Uint8Array(n);
      used[0] = 1;
      const gridVerts = [];
      for (let step = 1; step < n; step++) {
        let bestD = Infinity, bi = -1, bj = -1;
        for (let i = 0; i < n; i++) {
          if (!used[i]) continue;
          for (let j = 0; j < n; j++) {
            if (used[j]) continue;
            const d = sim.cities[i].pos.distanceToSquared(sim.cities[j].pos);
            if (d < bestD) { bestD = d; bi = i; bj = j; }
          }
        }
        if (bj < 0) break;
        used[bj] = 1;
        const a = sim.cities[bi].pos, b = sim.cities[bj].pos;
        const mid = a.clone().add(b).multiplyScalar(0.5).normalize().multiplyScalar(R + 1.8);
        gridVerts.push(a.x, a.y, a.z, mid.x, mid.y, mid.z, mid.x, mid.y, mid.z, b.x, b.y, b.z);
      }
      const gg = new THREE.BufferGeometry();
      gg.setAttribute('position', new THREE.Float32BufferAttribute(gridVerts, 3));
      const gm = new THREE.LineBasicNodeMaterial({ color: 0x60a5fa, transparent: true, opacity: 0.5, fog: false });
      sim.gridMesh = new THREE.LineSegments(gg, gm);
      sim.gridMesh.renderOrder = 61;
      group.add(sim.gridMesh);
    }

    // ---- 4. Inter-City Animated Highway Traffic Pulses ----------------------
    const N_AGENTS = Math.min(2400, sim.roadPaths.length * 4);
    if (N_AGENTS > 0) {
      sim.trafficPos = new Float32Array(N_AGENTS * 3);
      sim.trafficCol = new Float32Array(N_AGENTS * 3);
      for (let i = 0; i < N_AGENTS; i++) {
        const pIdx = (Math.random() * sim.roadPaths.length) | 0;
        const path = sim.roadPaths[pIdx];
        const segs = (path.length / 2) - 1;
        sim.trafficAgents.push({
          pIdx,
          segIdx: (Math.random() * segs) | 0,
          t: Math.random(),
          dir: Math.random() < 0.5 ? 1 : -1,
          speed: 0.4 + Math.random() * 0.9,
        });
        sim.trafficCol[i * 3] = 1.0; sim.trafficCol[i * 3 + 1] = 0.92; sim.trafficCol[i * 3 + 2] = 0.55;
      }
      sim.trafficGeo = new THREE.BufferGeometry();
      sim.trafficGeo.setAttribute('position', new THREE.BufferAttribute(sim.trafficPos, 3));
      sim.trafficGeo.setAttribute('color', new THREE.BufferAttribute(sim.trafficCol, 3));
      const tm = new THREE.PointsMaterial({ size: 3.5, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.9, fog: false });
      const pts = new THREE.Points(sim.trafficGeo, tm);
      pts.renderOrder = 63;
      group.add(pts);
    }

    sim.stats.highways = Math.round(roadSegs.length / 6);
    sim.stats.rivers = Math.round(riverSegs.length / 6);
    sim.stats.citiesTotal = sim.cities.length;
    subEl.textContent = `Zoom ${z} · ${tiles.length} vector tiles · ${sim.stats.highways.toLocaleString()} highway segments · ${sim.cities.length} cities live`;
    refreshStats();

    // Frame the country nicely so the whole network is visible
    app.flyToSelection({ type: 'country', name: country.name, items: [country], bbox: country.bbox });
  }

  // ---- Country-Scale Disasters ----------------------------------------------
  function toggleCountryCyclone() {
    if (!sim.active || !sim.country) return;
    if (sim.cyclone) {
      group.remove(sim.cyclone.mesh);
      sim.cyclone.mesh.traverse((o) => { o.geometry?.dispose(); o.material?.dispose?.(); });
      sim.cyclone = null;
      cycBtn.classList.remove('on');
      refreshStats();
      return;
    }
    const [minLon, minLat, maxLon, maxLat] = sim.country.bbox;
    const lat0 = minLat + (maxLat - minLat) * 0.15;
    const lon0 = minLon + (maxLon - minLon) * 0.55;
    const radiusKm = clamp(haversine(minLat, minLon, maxLat, maxLon) * 0.24, 90, 320);

    // Spiral visual cyclone mesh sitting above the country
    const cycGroup = new THREE.Group();
    const sCanvas = document.createElement('canvas');
    sCanvas.width = sCanvas.height = 256;
    const g = sCanvas.getContext('2d');
    const grd = g.createRadialGradient(128, 128, 12, 128, 128, 124);
    grd.addColorStop(0, 'rgba(255,255,255,0)');
    grd.addColorStop(0.16, 'rgba(226,238,255,0.92)');
    grd.addColorStop(0.55, 'rgba(180,205,235,0.55)');
    grd.addColorStop(1, 'rgba(150,180,220,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, 256, 256);
    g.strokeStyle = 'rgba(255,255,255,0.6)';
    g.lineWidth = 6;
    for (let arm = 0; arm < 4; arm++) {
      g.beginPath();
      for (let t = 0.2; t < 4.5; t += 0.15) {
        const a = arm * (Math.PI / 2) + t * 1.4;
        const r = 14 + t * 24;
        const x = 128 + Math.cos(a) * r, y = 128 + Math.sin(a) * r;
        if (t === 0.2) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
    }
    const tex = new THREE.CanvasTexture(sCanvas);
    const mat = new THREE.MeshBasicNodeMaterial({ map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false });
    const disc = new THREE.Mesh(new THREE.PlaneGeometry(radiusKm * 2.2, radiusKm * 2.2), mat);
    cycGroup.add(disc);
    group.add(cycGroup);

    sim.cyclone = {
      lat: lat0, lon: lon0,
      vLat: (maxLat - minLat) * 0.028,
      vLon: -(maxLon - minLon) * 0.008,
      radiusKm, vmaxKmh: 215,
      spin: 0, mesh: cycGroup, disc,
    };
    cycBtn.classList.add('on');
  }

  function toggleMonsoonFlood() {
    if (!sim.active) return;
    sim.floodLevel = sim.floodLevel > 0 ? 0 : 1;
    floodBtn.classList.toggle('on', sim.floodLevel > 0);
    if (sim.riverMesh) {
      sim.riverMesh.material.color.setHex(sim.floodLevel > 0 ? 0x0ea5e9 : 0x38bdf8);
      sim.riverMesh.material.opacity = sim.floodLevel > 0 ? 0.98 : 0.65;
    }
    refreshStats();
  }

  function triggerBlackoutCascade() {
    if (!sim.active || !sim.cities.length) return;
    sim.blackoutActive = !sim.blackoutActive;
    gridBtn.classList.toggle('on', sim.blackoutActive);
    if (!sim.blackoutActive) {
      for (const c of sim.cities) c.power = true;
      refreshStats();
      return;
    }
    // Knock out hubs in a rolling wave starting from the capital/largest city
    sim.cities.forEach((c, idx) => {
      setTimeout(() => {
        if (!sim.active || !sim.blackoutActive) return;
        c.power = false;
        refreshStats();
      }, idx * 80);
    });
  }

  function resetDisasters() {
    if (sim.cyclone) toggleCountryCyclone();
    if (sim.floodLevel > 0) toggleMonsoonFlood();
    sim.blackoutActive = false;
    gridBtn.classList.remove('on');
    for (const c of sim.cities) { c.power = true; c.flooded = 0; }
    refreshStats();
  }

  function refreshStats() {
    let online = 0, affectedPop = 0;
    for (const c of sim.cities) {
      if (c.power) online++;
      if (!c.power || c.flooded > 0.3) affectedPop += c.pop;
    }
    sim.stats.citiesOnline = online;
    sim.stats.affectedPop = affectedPop;
    sim.stats.maxWindKmh = sim.cyclone ? sim.cyclone.vmaxKmh : 18;
    const rows = [
      ['Highways', sim.stats.highways.toLocaleString()],
      ['Rivers', sim.stats.rivers.toLocaleString()],
      ['Cities Online', `${online} / ${sim.stats.citiesTotal}`],
      ['Peak Wind', `${sim.stats.maxWindKmh} km/h`],
      ['Affected Pop.', fmtNum(affectedPop)],
    ];
    statsBox.replaceChildren(...rows.map(([k, v]) => h('div', { class: 'kv' }, h('span', { class: 'dim' }, k), h('span', { class: 'mono' }, v))));
  }

  /** Query macro disaster state at any lat/lon so local 3D street simulations inherit it seamlessly. */
  function stateAt(lat, lon) {
    if (!sim.active || !sim.country) return null;
    if (!pointInCountry(lon, lat, sim.country)) return null;
    let windKmh = 15, rainMm = 0, blackout = false;
    if (sim.cyclone) {
      const d = haversine(lat, lon, sim.cyclone.lat, sim.cyclone.lon);
      if (d < sim.cyclone.radiusKm * 1.4) {
        const k = Math.max(0, 1 - d / (sim.cyclone.radiusKm * 1.4));
        windKmh = Math.max(windKmh, sim.cyclone.vmaxKmh * k);
        rainMm = Math.max(rainMm, 180 * k);
      }
    }
    if (sim.floodLevel > 0) rainMm = Math.max(rainMm, 120 * sim.floodLevel);
    // Nearest city power state
    let bestD = Infinity;
    for (const c of sim.cities) {
      const d = haversine(lat, lon, c.lat, c.lon);
      if (d < bestD) { bestD = d; blackout = !c.power; }
    }
    return { windKmh, rainMm, flood: sim.floodLevel, blackout, cyclone: sim.cyclone };
  }

  // ---- Inspector Integration: "Simulate whole country" button ---------------
  app.inspectorExtras.push((sel) => {
    if (!sel || sel.type !== 'country' || !sel.items?.[0]) return null;
    const c = sel.items[0];
    return h('div', { class: 'actions', style: { marginBottom: '8px' } },
      h('button', {
        class: 'btn primary',
        onclick: () => start(c),
      }, icon('bolt', 14), `Simulate whole ${c.name}`));
  });

  // ---- Per-frame update -----------------------------------------------------
  const _p = new THREE.Vector3(), _upZ = new THREE.Vector3(0, 0, 1);
  let _statAcc = 0;

  app.frameHooks.push((dt, simDt) => {
    if (!sim.active) return;
    // Fade macro overlay smoothly out when zoomed into street level (< 6 km) so it doesn't clutter streets
    const showMacro = app.state.altKm > 4.5;
    group.visible = showMacro;
    const stepDt = app.clock.paused ? 0 : Math.min(dt, 0.05) * 1.2;

    // 1. Move country-scale cyclone
    if (sim.cyclone && stepDt > 0) {
      const cyc = sim.cyclone;
      cyc.lat += cyc.vLat * stepDt;
      cyc.lon += cyc.vLon * stepDt;
      cyc.spin += stepDt * 1.6;
      const [minLon, minLat, maxLon, maxLat] = sim.country.bbox;
      if (cyc.lat > maxLat + 1.5 || cyc.lon < minLon - 2) {
        cyc.lat = minLat;
        cyc.lon = minLon + (maxLon - minLon) * 0.55;
      }
      const pos = llToVec3(cyc.lat, cyc.lon, R + 12, _p);
      cyc.mesh.position.copy(pos);
      cyc.mesh.quaternion.setFromUnitVectors(_upZ, pos.clone().normalize());
      cyc.disc.rotation.z = cyc.spin;

      // Knock out cities caught inside the cyclone eyewall
      for (const c of sim.cities) {
        const d = haversine(c.lat, c.lon, cyc.lat, cyc.lon);
        if (d < cyc.radiusKm * 0.65) { c.power = false; c.flooded = Math.min(1, c.flooded + stepDt * 0.4); }
      }
    }

    // 2. Pulse city hub beacons (emerald = online, red/dim = blackout, blue = flooded)
    const now = performance.now() * 0.003;
    for (let i = 0; i < sim.cities.length; i++) {
      const c = sim.cities[i];
      if (!c.power) c.mat.color.setHex(0xef4444);
      else if (sim.floodLevel > 0 || c.flooded > 0.3) c.mat.color.setHex(0x38bdf8);
      else c.mat.color.setHex(0x34d399);
      const pulse = c.power ? 0.9 + 0.18 * Math.sin(now + i) : 0.72;
      c.mesh.scale.setScalar(c.baseScale * pulse);
    }

    // 3. Animate inter-city highway traffic light pulses
    if (showMacro && sim.trafficGeo && sim.trafficAgents.length && stepDt > 0) {
      const posArr = sim.trafficPos, colArr = sim.trafficCol;
      for (let i = 0; i < sim.trafficAgents.length; i++) {
        const a = sim.trafficAgents[i];
        const path = sim.roadPaths[a.pIdx];
        const nSegs = (path.length >> 1) - 1;
        a.t += a.speed * stepDt * a.dir;
        if (a.t > 1) { a.t -= 1; a.segIdx++; if (a.segIdx >= nSegs) { a.segIdx = nSegs - 1; a.dir = -1; a.t = 1; } }
        else if (a.t < 0) { a.t += 1; a.segIdx--; if (a.segIdx < 0) { a.segIdx = 0; a.dir = 1; a.t = 0; } }
        const k = a.segIdx * 2;
        const lat = path[k] + (path[k + 2] - path[k]) * a.t;
        const lon = path[k + 1] + (path[k + 3] - path[k + 1]) * a.t;
        llToVec3(lat, lon, R + 0.5, _p);
        posArr[i * 3] = _p.x; posArr[i * 3 + 1] = _p.y; posArr[i * 3 + 2] = _p.z;
        if (sim.blackoutActive) { colArr[i * 3] = 0.95; colArr[i * 3 + 1] = 0.35; colArr[i * 3 + 2] = 0.35; }
        else { colArr[i * 3] = 1.0; colArr[i * 3 + 1] = 0.9; colArr[i * 3 + 2] = 0.55; }
      }
      sim.trafficGeo.attributes.position.needsUpdate = true;
      sim.trafficGeo.attributes.color.needsUpdate = true;
    }

    _statAcc += dt;
    if (_statAcc > 0.75) { _statAcc = 0; refreshStats(); }
  });

  app.countrySim = {
    get active() { return sim.active; },
    get country() { return sim.country; },
    start, stop, stateAt,
  };
}
