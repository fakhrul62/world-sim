// Real Photogrammetry 3D Cities — Native OGC 3D Tiles (tileset.json + .glb / .b3dm) streamer.
// Supports Google Photorealistic 3D Tiles (worldwide with user's Google Map Tiles API key),
// free keyless official SwissTopo National 3D Cities (Zurich, Geneva, Bern), and any custom
// OGC 3D Tiles URL. Aligns WGS84 ECEF tiles flush onto World Sim's R = 6371 km sphere.
import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { R, DEG, llToVec3, vec3ToLL } from '../core/geo.js';
import { h, icon } from '../ui/dom.js';

const KEY_STORAGE = 'ws.google3d.key';
const MAX_CONCURRENT = 8;
const MAX_TILES_CACHE = 180;
const TARGET_SSE = 14; // screen-space error threshold in pixels

// WGS84 ECEF (metres: +X=lon0, +Y=lon90E, +Z=North) -> World Sim (km: +X=lon0, +Y=North, -Z=lon90E)
const ECEF_TO_WORLD = new THREE.Matrix4().set(
  0.001, 0, 0, 0,
  0, 0, 0.001, 0,
  0, -0.001, 0, 0,
  0, 0, 0, 1,
);
const Y_TO_Z_UP = new THREE.Matrix4().makeRotationX(Math.PI / 2);

const PRESETS = [
  { name: 'Zurich (Free 3D)', lat: 47.3769, lon: 8.5417, url: 'https://3d.geo.admin.ch/ch.swisstopo.swissbuildings3d.3d/v1/tileset.json' },
  { name: 'Geneva (Free 3D)', lat: 46.2044, lon: 6.1432, url: 'https://3d.geo.admin.ch/ch.swisstopo.swissbuildings3d.3d/v1/tileset.json' },
  { name: 'Bern (Free 3D)', lat: 46.9480, lon: 7.4474, url: 'https://3d.geo.admin.ch/ch.swisstopo.swissbuildings3d.3d/v1/tileset.json' },
];

/** Convert geodetic (lat deg, lon deg, height m) on WGS84 ellipsoid to ECEF_TO_WORLD scene km. */
function wgs84ToScene(latDeg, lonDeg, hM = 0, out = new THREE.Vector3()) {
  const a = 6378137.0, e2 = 0.00669437999014;
  const la = latDeg * DEG, lo = lonDeg * DEG;
  const s = Math.sin(la), c = Math.cos(la);
  const N = a / Math.sqrt(1 - e2 * s * s);
  const x = (N + hM) * c * Math.cos(lo);
  const y = (N + hM) * c * Math.sin(lo);
  const z = (N * (1 - e2) + hM) * s;
  // ECEF_TO_WORLD: (x, z, -y) * 0.001
  return out.set(x * 0.001, z * 0.001, -y * 0.001);
}

/** Convert an OGC boundingVolume (sphere, box, or region) into an unshifted ECEF_TO_WORLD Sphere (km). */
function parseBoundSphere(bv, ecefMat) {
  if (!bv) return null;
  const center = new THREE.Vector3();
  let radiusM = 1000;
  if (bv.sphere) {
    center.set(bv.sphere[0], bv.sphere[1], bv.sphere[2]);
    radiusM = bv.sphere[3];
  } else if (bv.box) {
    center.set(bv.box[0], bv.box[1], bv.box[2]);
    const hx = Math.hypot(bv.box[3], bv.box[4], bv.box[5]);
    const hy = Math.hypot(bv.box[6], bv.box[7], bv.box[8]);
    const hz = Math.hypot(bv.box[9], bv.box[10], bv.box[11]);
    radiusM = Math.hypot(hx, hy, hz);
  } else if (bv.region) {
    const [w, s, e, n, minH, maxH] = bv.region;
    const lat = ((s + n) * 0.5) / DEG, lon = ((w + e) * 0.5) / DEG;
    const hM = ((minH || 0) + (maxH || 0)) * 0.5;
    const wp = wgs84ToScene(lat, lon, hM);
    const dLatKm = Math.abs(n - s) * R;
    const dLonKm = Math.abs(e - w) * R * Math.max(0.1, Math.cos(lat * DEG));
    return new THREE.Sphere(wp, Math.max(0.15, Math.hypot(dLatKm, dLonKm) * 0.6));
  } else {
    return null;
  }
  if (ecefMat) center.applyMatrix4(ecefMat);
  center.applyMatrix4(ECEF_TO_WORLD);
  return new THREE.Sphere(center, Math.max(0.05, radiusM * 0.001));
}

/** Unpack a .glb or .b3dm binary tile buffer -> { glb: ArrayBuffer, rtcCenter: [x,y,z]|null }. */
function unpackTileBuffer(buf) {
  const view = new DataView(buf);
  if (buf.byteLength < 12) return null;
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic === 'glTF') return { glb: buf, rtcCenter: null };
  if (magic === 'b3dm') {
    const ftJsonLen = view.getUint32(12, true);
    const ftBinLen = view.getUint32(16, true);
    const btJsonLen = view.getUint32(20, true);
    const btBinLen = view.getUint32(24, true);
    let rtcCenter = null;
    if (ftJsonLen > 0) {
      try {
        const txt = new TextDecoder().decode(new Uint8Array(buf, 28, ftJsonLen));
        const ft = JSON.parse(txt.replace(/\0+$/, ''));
        if (Array.isArray(ft.RTC_CENTER)) rtcCenter = ft.RTC_CENTER;
      } catch { /* ignore malformed feature table */ }
    }
    const offset = 28 + ftJsonLen + ftBinLen + btJsonLen + btBinLen;
    if (offset >= buf.byteLength) return null;
    return { glb: buf.slice(offset), rtcCenter };
  }
  return null;
}

export function setupPhotogrammetry(app) {
  const root = document.getElementById('ui');
  const { scene, camera, controls } = app;

  const tilesGroup = new THREE.Group();
  tilesGroup.visible = false;
  scene.add(tilesGroup);

  const gltfLoader = new GLTFLoader();
  const draco = new DRACOLoader();
  draco.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/');
  gltfLoader.setDRACOLoader(draco);

  const engine = {
    active: false,
    url: '',
    queryParams: '',     // preserved ?key=...&session=... for Google Photorealistic 3D Tiles
    rootNode: null,
    inflight: 0,
    loadedCount: 0,
    visibleCount: 0,
    heightOffsetM: 0,
    hideProceduralBuildings: true,
    allNodes: new Set(),
    lastCheck: 0,
  };

  // ---- UI Modal / Drawer for Real Photogrammetry 3D Cities ------------------
  const statusEl = h('div', { class: 'dim tiny', style: { marginTop: '6px' } }, 'Ready — choose a free 3D city or enter a Google Map Tiles key.');
  const keyInp = h('input', {
    class: 'rw-input', type: 'password', placeholder: 'Google Map Tiles API key (stored locally)',
    value: localStorage.getItem(KEY_STORAGE) || '',
  });
  const urlInp = h('input', {
    class: 'rw-input', type: 'text', placeholder: 'Custom OGC 3D Tiles URL (tileset.json)',
  });
  const offVal = h('span', { class: 'mono' }, '0 m');
  const offInp = h('input', {
    type: 'range', min: -120, max: 120, step: 2, value: 0,
    oninput: () => { engine.heightOffsetM = +offInp.value; offVal.textContent = `${engine.heightOffsetM} m`; updateAlignment(); },
  });

  const modal = h('div', { class: 'panel photo3d-panel', style: { display: 'none' } },
    h('div', { class: 'insp-head' },
      h('div', {}, h('div', { class: 'kicker' }, 'OGC 3D TILES STREAMER'), h('div', { class: 'title' }, 'Real Photogrammetry 3D Cities')),
      h('button', { class: 'icon-btn', onclick: () => { modal.style.display = 'none'; } }, icon('close', 15))),
    h('div', { class: 'dim tiny', style: { marginBottom: '6px' } }, 'FREE PUBLIC 3D CITIES (NO API KEY)'),
    h('div', { class: 'row', style: { flexWrap: 'wrap', gap: '5px', marginBottom: '10px' } },
      ...PRESETS.map((p) => h('button', {
        class: 'chip',
        onclick: () => {
          loadTileset(p.url);
          controls.flyTo({ lat: p.lat, lon: p.lon, dist: 0.9, tilt: 55 * DEG });
        },
      }, p.name))),
    h('div', { class: 'dim tiny', style: { marginBottom: '4px' } }, 'GOOGLE PHOTOREALISTIC 3D TILES (WORLDWIDE)'),
    h('div', { class: 'row', style: { gap: '5px', marginBottom: '10px' } },
      keyInp,
      h('button', {
        class: 'btn primary',
        onclick: () => {
          const k = keyInp.value.trim();
          if (!k) { statusEl.textContent = 'Paste a Google Map Tiles API key first.'; return; }
          localStorage.setItem(KEY_STORAGE, k);
          loadTileset(`https://tile.googleapis.com/v1/3dtiles/root.json?key=${encodeURIComponent(k)}`);
        },
      }, 'Load Google 3D')),
    h('div', { class: 'dim tiny', style: { marginBottom: '4px' } }, 'CUSTOM OGC 3D TILES URL'),
    h('div', { class: 'row', style: { gap: '5px', marginBottom: '8px' } },
      urlInp,
      h('button', {
        class: 'btn',
        onclick: () => { const u = urlInp.value.trim(); if (u) loadTileset(u); },
      }, 'Load')),
    h('label', { class: 'field' },
      h('div', { class: 'row' }, h('span', { class: 'dim grow' }, 'Elevation align'), offVal),
      offInp),
    h('div', { class: 'row', style: { marginTop: '8px', gap: '6px' } },
      h('button', { class: 'btn', onclick: () => unload() }, icon('close', 14), 'Disable 3D Tiles')),
    statusEl);
  root.appendChild(modal);

  // Add "3D Photo" button right into the existing top-center .live-bar
  const photoBtn = h('button', {
    class: 'chip',
    title: 'Real Photogrammetry 3D Cities (OGC 3D Tiles / Google Photorealistic 3D)',
    onclick: () => { modal.style.display = modal.style.display === 'none' ? '' : 'none'; },
  }, '3D Photo');
  const mountBtn = (tries = 0) => {
    const bar = document.querySelector('.live-bar');
    if (bar) bar.appendChild(photoBtn);
    else if (tries < 20) setTimeout(() => mountBtn(tries + 1), 250);
  };
  mountBtn();

  function resolveUrl(baseUrl, uri) {
    const u = new URL(uri, baseUrl);
    if (engine.queryParams) {
      const extra = new URLSearchParams(engine.queryParams);
      for (const [k, v] of extra.entries()) if (!u.searchParams.has(k)) u.searchParams.set(k, v);
    }
    return u.toString();
  }

  function makeNode(raw, baseUrl, parentEcefMat, upAxis, parentRefine = 'REPLACE') {
    const ecefMat = parentEcefMat ? parentEcefMat.clone() : new THREE.Matrix4();
    if (Array.isArray(raw.transform) && raw.transform.length === 16) {
      const local = new THREE.Matrix4().fromArray(raw.transform);
      ecefMat.multiply(local);
    }
    const sphere = parseBoundSphere(raw.boundingVolume, ecefMat);
    const refine = (raw.refine || parentRefine || 'REPLACE').toUpperCase();
    const uri = raw.content?.uri || raw.content?.url || raw.contents?.[0]?.uri || null;
    const node = {
      raw,
      baseUrl,
      ecefMat,
      upAxis: upAxis || 'Y',
      sphere,
      geometricError: raw.geometricError ?? 0,
      refine,
      uri,
      children: null,
      state: 'idle', // idle | loading | ready | failed
      mesh: null,
      lastUsed: performance.now(),
    };
    if (Array.isArray(raw.children) && raw.children.length) {
      node.children = raw.children.map((c) => makeNode(c, baseUrl, ecefMat, node.upAxis, refine));
    }
    engine.allNodes.add(node);
    return node;
  }

  function unload() {
    engine.active = false;
    engine.rootNode = null;
    engine.url = '';
    engine.queryParams = '';
    engine.inflight = 0;
    engine.loadedCount = 0;
    engine.visibleCount = 0;
    for (const n of engine.allNodes) disposeNodeMesh(n);
    engine.allNodes.clear();
    tilesGroup.visible = false;
    photoBtn.classList.remove('on');
    statusEl.textContent = '3D Photogrammetry disabled.';
    syncProceduralVisibility();
  }

  function disposeNodeMesh(n) {
    if (!n.mesh) return;
    tilesGroup.remove(n.mesh);
    n.mesh.traverse((o) => {
      o.geometry?.dispose();
      if (o.material) for (const m of [].concat(o.material)) {
        m.map?.dispose?.();
        m.dispose?.();
      }
    });
    n.mesh = null;
    if (n.state === 'ready') { n.state = 'idle'; engine.loadedCount = Math.max(0, engine.loadedCount - 1); }
  }

  async function loadTileset(url) {
    unload();
    engine.url = url;
    engine.active = true;
    tilesGroup.visible = true;
    photoBtn.classList.add('on');
    statusEl.textContent = 'Loading root tileset.json…';
    try {
      const parsedUrl = new URL(url);
      engine.queryParams = parsedUrl.search.replace(/^\?/, '');
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!engine.active || engine.url !== url) return;
      const upAxis = json.asset?.gltfUpAxis || 'Y';
      engine.rootNode = makeNode(json.root, url, null, upAxis);
      statusEl.textContent = 'Tileset connected — streaming 3D geometry as you zoom in…';
      updateAlignment();
    } catch (e) {
      statusEl.textContent = `Failed to load tileset: ${e.message}`;
      engine.active = false;
      photoBtn.classList.remove('on');
    }
  }

  // Exact 3D WGS84-ellipsoid -> World-Sim-sphere alignment at the camera's geodetic (lat, lon).
  // Eliminates both the radial ellipsoid difference (~4.4 km) AND the geodetic-vs-geocentric
  // latitude shift (~21 km at mid-latitudes) in one pure translation!
  const _wgsP = new THREE.Vector3();
  const _sphP = new THREE.Vector3();
  const _alignDir = new THREE.Vector3();
  function updateAlignment() {
    if (!engine.active) return;
    const { lat, lon } = controls.cur;
    wgs84ToScene(lat, lon, 0, _wgsP);
    llToVec3(lat, lon, R, _sphP);
    llToVec3(lat, lon, 1, _alignDir);
    tilesGroup.position.copy(_sphP).sub(_wgsP).addScaledVector(_alignDir, engine.heightOffsetM * 0.001);
  }

  async function fetchNodeContent(node) {
    if (!node.uri || node.state !== 'idle' || engine.inflight >= MAX_CONCURRENT) return;
    node.state = 'loading';
    engine.inflight++;
    const fullUrl = resolveUrl(node.baseUrl, node.uri);
    try {
      // Capture Google Photorealistic 3D Tiles session token if present in child URI
      const u = new URL(fullUrl);
      if (u.searchParams.has('session') && !engine.queryParams.includes('session=')) {
        engine.queryParams = engine.queryParams ? `${engine.queryParams}&session=${u.searchParams.get('session')}` : `session=${u.searchParams.get('session')}`;
      }
      if (u.pathname.endsWith('.json')) {
        const res = await fetch(fullUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const sub = await res.json();
        if (!engine.active) return;
        const subNode = makeNode(sub.root, fullUrl, node.ecefMat, sub.asset?.gltfUpAxis || node.upAxis, node.refine);
        node.children = [subNode];
        node.state = 'ready';
      } else {
        const res = await fetch(fullUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        if (!engine.active) return;
        const unpacked = unpackTileBuffer(buf);
        if (!unpacked) { node.state = 'failed'; return; }
        const gltf = await new Promise((resolve, reject) => gltfLoader.parse(unpacked.glb, '', resolve, reject));
        if (!engine.active) return;
        const g = gltf.scene;
        // Convert glTF materials to WebGPU NodeMaterials:
        // - Photogrammetry tiles with photographic textures use MeshBasicNodeMaterial (true photo colors)
        // - Untextured architectural 3D tiles (like SwissTopo) use lit MeshPhongNodeMaterial with crisp roof normals
        g.traverse((o) => {
          if (!o.isMesh) return;
          if (!o.geometry.attributes.normal) o.geometry.computeVertexNormals();
          const old = o.material;
          if (old?.map) {
            old.map.colorSpace = THREE.SRGBColorSpace;
            o.material = new THREE.MeshBasicNodeMaterial({ map: old.map, side: THREE.DoubleSide });
          } else {
            const col = old?.color ? old.color.clone() : new THREE.Color(0xe6e0d6);
            if (col.r + col.g + col.b < 0.25) col.setHex(0xe6e0d6);
            o.material = new THREE.MeshPhongNodeMaterial({ color: col, specular: 0x333333, shininess: 22, side: THREE.DoubleSide });
          }
          old?.dispose?.();
        });
        // Apply OGC 3D Tiles transform: ECEF_TO_WORLD * ecefMat * RTC * Y_TO_Z_UP
        const mat = ECEF_TO_WORLD.clone().multiply(node.ecefMat);
        if (unpacked.rtcCenter) {
          mat.multiply(new THREE.Matrix4().makeTranslation(unpacked.rtcCenter[0], unpacked.rtcCenter[1], unpacked.rtcCenter[2]));
        }
        if (node.upAxis === 'Y') mat.multiply(Y_TO_Z_UP);
        g.matrixAutoUpdate = false;
        g.matrix.copy(mat);
        g.matrixWorldNeedsUpdate = true;
        g.visible = false;
        tilesGroup.add(g);
        node.mesh = g;
        node.state = 'ready';
        engine.loadedCount++;
      }
    } catch {
      node.state = 'failed';
    } finally {
      engine.inflight--;
    }
  }

  const _frustum = new THREE.Frustum();
  const _projScreen = new THREE.Matrix4();
  const _tmpSphere = new THREE.Sphere();

  function traverse(node, sseDenom, now) {
    if (!node) return false;
    if (node.sphere) {
      _tmpSphere.copy(node.sphere);
      _tmpSphere.center.add(tilesGroup.position);
      if (!_frustum.intersectsSphere(_tmpSphere)) {
        hideSubtree(node);
        return false;
      }
    }
    node.lastUsed = now;
    const dist = node.sphere ? Math.max(0.01, camera.position.distanceTo(_tmpSphere.center) - _tmpSphere.radius) : 1;
    const sse = (node.geometricError * 0.001) / (dist * sseDenom);
    const isJsonContainer = node.uri && node.uri.toLowerCase().includes('.json');
    const wantsChildren = node.children?.length && (sse > TARGET_SSE || isJsonContainer || (!node.uri && !node.mesh));

    // In ADD refinement, a parent with its own geometry must load and render alongside its children
    if (node.uri && !isJsonContainer && node.state === 'idle' && (!wantsChildren || node.refine === 'ADD')) {
      fetchNodeContent(node);
    }

    if (wantsChildren) {
      let anyChildDrawn = false;
      for (const ch of node.children) {
        if (traverse(ch, sseDenom, now)) anyChildDrawn = true;
      }
      if (node.mesh) {
        const showSelf = node.refine === 'ADD' || !anyChildDrawn;
        node.mesh.visible = showSelf;
        if (showSelf) engine.visibleCount++;
      }
      return anyChildDrawn || !!node.mesh?.visible;
    }

    // Leaf or coarse enough: hide children and show/load self
    if (node.children) for (const ch of node.children) hideSubtree(ch);
    if (node.uri && node.state === 'idle') fetchNodeContent(node);
    if (node.mesh) {
      node.mesh.visible = true;
      engine.visibleCount++;
      return true;
    }
    return false;
  }

  function hideSubtree(node) {
    if (node.mesh) node.mesh.visible = false;
    if (node.children) for (const ch of node.children) hideSubtree(ch);
  }

  function pruneCache() {
    if (engine.loadedCount <= MAX_TILES_CACHE) return;
    const candidates = [...engine.allNodes].filter((n) => n.mesh && !n.mesh.visible).sort((a, b) => a.lastUsed - b.lastUsed);
    for (const n of candidates) {
      if (engine.loadedCount <= MAX_TILES_CACHE * 0.8) break;
      disposeNodeMesh(n);
    }
  }

  function syncProceduralVisibility() {
    const city = app.city;
    if (!city?.ready || !city.buildings) return;
    const hide = engine.active && engine.visibleCount > 0 && engine.hideProceduralBuildings;
    for (const m of city.buildings.wallMeshes || []) if (m) m.visible = !hide;
    if (city.buildings.roofs) city.buildings.roofs.visible = !hide;
    if (city.buildings.parapets) city.buildings.parapets.visible = !hide;
    if (city.buildings.roofCaps) city.buildings.roofCaps.visible = !hide;
    if (city.facades) city.facades.hidden = hide;
  }

  app.frameHooks.push(() => {
    if (!engine.active || !engine.rootNode) return;
    const now = performance.now();
    if (now - engine.lastCheck < 140) return;
    engine.lastCheck = now;

    updateAlignment();
    _projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_projScreen);
    const sseDenom = (2 * Math.tan((camera.fov * DEG) / 2)) / Math.max(1, window.innerHeight);

    engine.visibleCount = 0;
    traverse(engine.rootNode, sseDenom, now);
    pruneCache();
    syncProceduralVisibility();

    if (engine.visibleCount > 0 || engine.inflight > 0) {
      statusEl.textContent = `Streaming 3D Tiles · ${engine.visibleCount} visible · ${engine.loadedCount} cached${engine.inflight ? ` · ${engine.inflight} loading` : ''}`;
    }
  });

  app.photogrammetry = {
    get active() { return engine.active; },
    loadTileset,
    unload,
    openPanel: () => { modal.style.display = ''; },
  };
}
