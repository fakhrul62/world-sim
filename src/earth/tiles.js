// Quadtree of satellite-imagery tiles draped on the sphere with real elevation.
// One shared material; each tile mesh carries its own texture via userData.
import * as THREE from 'three/webgpu';
import { userData, attribute, uniform, positionWorld, dot, abs, max, Discard, Fn } from 'three/tsl';
import { R, DEG, llToVec3, lonToTile, latToTile, clamp } from '../core/geo.js';
import { shadeSurface, shadeSurfaceNear } from './globe.js';

const SEGS = 32;
const MAX_Z = 18;
const ROOT_Z = 2;
const NEAR_Z = 12;            // from this zoom on, tiles use the cheap close-up shader
const MAX_INFLIGHT = 14;
const CACHE_SOFT_LIMIT = 420;

const NONE = 0, LOADING = 1, READY = 2, FAILED = 3;

let sharedIndex = null;
function gridIndex(n) {
  if (sharedIndex) return sharedIndex;
  const idx = [];
  const w = n + 1;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = j * w + i, b = a + 1, c = a + w, d = c + 1;
    idx.push(a, c, b, b, c, d);
  }
  const nv = w * w;
  const strip = (edge, sk) => {           // edge(i) -> grid vertex, sk -> first skirt vertex
    for (let i = 0; i < n; i++) {
      const a = edge(i), b = edge(i + 1), c = sk + i, d = sk + i + 1;
      idx.push(a, c, b, b, c, d);
    }
  };
  strip((i) => i, nv);
  strip((i) => n * w + i, nv + w);
  strip((j) => j * w, nv + 2 * w);
  strip((j) => j * w + n, nv + 3 * w);
  sharedIndex = new THREE.BufferAttribute(new Uint16Array(idx), 1);
  return sharedIndex;
}

class Node {
  constructor(z, x, y, parent) {
    this.z = z; this.x = x; this.y = y; this.parent = parent;
    this.children = null;
    this.state = NONE;
    this.mesh = null;
    this.heights = null;
    this.lastUsed = 0;
    this.reqId = 0;
    this.failedAt = 0;

    const dim = 2 ** z;
    const lonW = (x / dim) * 360 - 180, lonE = ((x + 1) / dim) * 360 - 180;
    const latOf = (ty) => Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / dim))) / DEG;
    const latN = y === 0 ? 90 : latOf(y), latS = y === dim - 1 ? -90 : latOf(y + 1);
    const latC = latOf(y + 0.5), lonC = (lonW + lonE) / 2;
    this.center = llToVec3(latC, lonC, R);
    this.dir = this.center.clone().normalize();
    let ang = 0, rad = 0;
    for (const [la, lo] of [[latN, lonW], [latN, lonE], [latS, lonW], [latS, lonE], [latN, lonC], [latS, lonC]]) {
      const p = llToVec3(la, lo, R);
      ang = Math.max(ang, p.angleTo(this.center));
      rad = Math.max(rad, p.distanceTo(this.center));
    }
    this.ang = ang;
    this.flat = rad;                                         // horizontal half-diagonal
    this.radius = rad + 9;                                   // room for the highest mountains
    const latEq = Math.min(Math.abs(latN), Math.abs(latS));  // edge nearest the equator
    this.texelKm = (40075 * Math.cos(latEq * DEG)) / dim / 256;
    this.sphere = new THREE.Sphere(this.center, this.radius);
  }

  split() {
    if (this.children) return;
    const z = this.z + 1, x = this.x * 2, y = this.y * 2;
    this.children = [new Node(z, x, y, this), new Node(z, x + 1, y, this), new Node(z, x, y + 1, this), new Node(z, x + 1, y + 1, this)];
  }
}

export class TileGlobe {
  constructor(scene, tex, renderer, quality) {
    this.scene = scene;
    this.group = new THREE.Group();
    scene.add(this.group);
    this.roots = [];
    const dim = 2 ** ROOT_Z;
    for (let y = 0; y < dim; y++) for (let x = 0; x < dim; x++) this.roots.push(new Node(ROOT_Z, x, y, null));
    this.byId = new Map();
    this.nextId = 1;
    this.inflight = 0;
    this.done = [];
    this.readyCount = 0;
    this.frame = 0;
    this.rendered = [];
    this.wanted = [];
    this.rootsReady = false;
    this.frustum = new THREE.Frustum();
    this.pm = new THREE.Matrix4();
    this.maxAniso = Math.min(8, renderer.getMaxAnisotropy?.() ?? 8);
    this.detail = quality?.tileDetail ?? 1;       // >1 = sharper (more tiles)
    this.stats = { drawn: 0, loaded: 0, loading: 0 };

    // "hole" where the detailed city ground replaces the tiles (half-size 0 = disabled)
    this.cutCenter = uniform(new THREE.Vector3());
    this.cutEast = uniform(new THREE.Vector3(1, 0, 0));
    this.cutNorth = uniform(new THREE.Vector3(0, 1, 0));
    this.cutHalf = uniform(0);

    const cutCenter = this.cutCenter, cutEast = this.cutEast, cutNorth = this.cutNorth, cutHalf = this.cutHalf;
    // far tiles get the full planet shading; close-up tiles a single texture read
    this.material = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide, fog: false });
    this.material.colorNode = shadeSurface(tex, userData('map', 'texture').rgb, attribute('guv', 'vec2'));
    this.materialNear = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide, fog: false });
    this.materialNear.colorNode = Fn(() => {
      const rel = positionWorld.sub(cutCenter);
      Discard(max(abs(dot(rel, cutEast)), abs(dot(rel, cutNorth))).lessThan(cutHalf));
      return shadeSurfaceNear(userData('map', 'texture').rgb);
    })();

    this.worker = new Worker(new URL('./tileWorker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this._onMessage(e.data);
    this.gridJobs = new Map();
  }

  // ---- worker plumbing --------------------------------------------------------

  _request(node) {
    node.state = LOADING;
    node.reqId = this.nextId++;
    this.byId.set(node.reqId, node);
    this.inflight++;
    this.worker.postMessage({ id: node.reqId, z: node.z, x: node.x, y: node.y, n: SEGS });
  }

  _onMessage(m) {
    const job = this.gridJobs.get(m.id);
    if (job) { this.gridJobs.delete(m.id); m.ok ? job.resolve(m.grid) : job.reject(new Error(m.error)); return; }
    const node = this.byId.get(m.id);
    if (!node) return;
    this.byId.delete(m.id);
    this.inflight--;
    if (!m.ok) { node.state = m.aborted ? NONE : FAILED; node.failedAt = performance.now(); return; }
    this.done.push({ node, m });
  }

  /** Elevation samples (metres) over a lat/lon box, row 0 = north. */
  heightGrid(box) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.gridJobs.set(id, { resolve, reject });
      this.worker.postMessage({ type: 'grid', id, ...box });
    });
  }

  _finalize({ node, m }) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(m.pos, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(m.uv, 2));
    g.setAttribute('guv', new THREE.BufferAttribute(m.guv, 2));
    g.setIndex(gridIndex(SEGS));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), m.radius);

    const t = new THREE.Texture(m.bitmap);
    t.colorSpace = THREE.SRGBColorSpace;
    t.flipY = false;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.anisotropy = this.maxAniso;
    t.needsUpdate = true;

    const mesh = new THREE.Mesh(g, node.z >= NEAR_Z ? this.materialNear : this.material);
    mesh.userData.map = t;
    mesh.position.fromArray(m.center);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.frustumCulled = false;
    mesh.visible = false;
    this.group.add(mesh);

    node.mesh = mesh;
    node.heights = m.heights;
    node.radius = m.radius + 0.5;
    node.sphere.radius = node.radius;
    node.sphere.center.fromArray(m.center);
    node.state = READY;
    this.readyCount++;
  }

  _dispose(node) {
    if (node.mesh) {
      this.group.remove(node.mesh);
      node.mesh.geometry.dispose();
      node.mesh.userData.map.source.data?.close?.();
      node.mesh.userData.map.dispose();
      node.mesh = null;
    }
    node.heights = null;
    node.state = NONE;
    this.readyCount--;
  }

  // ---- selection -----------------------------------------------------------------

  update(camera, viewportH) {
    this.frame++;
    const now = performance.now();

    // upload a few finished tiles per frame so big batches never stall rendering
    let budget = 6;
    while (this.done.length && budget-- > 0) this._finalize(this.done.shift());

    if (!this.rootsReady) {
      for (const r of this.roots) if (r.state === NONE) this._request(r);
      this.rootsReady = this.roots.every((r) => r.state === READY || r.state === FAILED);
    }

    this.pm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.pm, camera.coordinateSystem, camera.reversedDepth);
    const cam = camera.position;
    const camR = cam.length();
    this._camDir = cam.clone().divideScalar(camR);
    this._horizon = Math.acos(Math.min(1, R / camR)) + 0.045;      // + slack for mountains
    this._alt = Math.max(0.02, camR - R);
    this._k = viewportH / (2 * Math.tan((camera.fov * DEG) / 2));
    this._tau = 1.45 / this.detail;
    // at eye level the map beyond the simulated city is seen edge-on, mostly behind houses: one zoom step less will do
    this._graze = 3.2 + 6 * clamp((0.12 - this._alt) / 0.08, 0, 1);
    this._cam = cam;
    this._now = now;

    for (const n of this.rendered) n.mesh && (n.mesh.visible = false);
    this.rendered.length = 0;
    this.wanted.length = 0;
    for (const r of this.roots) this._visit(r);
    for (const n of this.rendered) n.mesh.visible = true;

    // start the most useful downloads first: coarse before fine, near before far
    if (this.wanted.length && this.inflight < MAX_INFLIGHT) {
      this.wanted.sort((a, b) => a.pri - b.pri);
      for (const w of this.wanted) {
        if (this.inflight >= MAX_INFLIGHT) break;
        this._request(w.node);
      }
    }

    if (this.frame % 90 === 0 && this.readyCount > CACHE_SOFT_LIMIT) this._evict(now);
    this.stats.drawn = this.rendered.length;
    this.stats.loaded = this.readyCount;
    this.stats.loading = this.inflight;
  }

  _visible(node) {
    const a = Math.acos(clamp(node.dir.dot(this._camDir), -1, 1));
    if (a - node.ang > this._horizon) return false;
    return this.frustum.intersectsSphere(node.sphere);
  }

  _visit(node) {
    if (!this._visible(node)) return;
    // tiles lying completely under the simulated city ground are never seen
    const cut = this.cutHalf.value;
    if (cut > 0 && node.flat < cut) {
      const rx = node.center.x - this.cutCenter.value.x, ry = node.center.y - this.cutCenter.value.y, rz = node.center.z - this.cutCenter.value.z;
      const e = this.cutEast.value, n = this.cutNorth.value;
      if (Math.max(Math.abs(rx * e.x + ry * e.y + rz * e.z), Math.abs(rx * n.x + ry * n.y + rz * n.z)) + node.flat < cut) return;
    }
    node.lastUsed = this._now;
    const d = Math.max(node.center.distanceTo(this._cam) - node.radius, this._alt);
    // ground far beyond the camera's height (towards the horizon) may be coarser
    const far = Math.min(1, Math.max(0, (d / this._alt - 1.6) / 5));
    const texelPx = ((node.texelKm / d) * this._k) / (1 + this._graze * far);

    if (node.z < MAX_Z && texelPx > this._tau) {
      node.split();
      let ready = true;
      for (const c of node.children) {
        if (c.state === READY) { c.lastUsed = this._now; continue; }
        if (!this._visible(c)) continue;
        ready = false;
        if (c.state === NONE) this.wanted.push({ node: c, pri: c.z * 1e7 + c.center.distanceTo(this._cam) });
        else if (c.state === FAILED) {
          // imagery may simply not exist at this zoom here; retry rarely
          if (this._now - c.failedAt > 30000) c.state = NONE;
        }
      }
      if (ready) { for (const c of node.children) this._visit(c); return; }
    }
    if (node.state === READY) this.rendered.push(node);
    else if (node.state === NONE) this.wanted.push({ node, pri: node.z * 1e7 });
  }

  _evict(now) {
    const victims = [];
    // returns true when the subtree holds at least one loaded tile
    const walk = (n) => {
      let sub = false;
      if (n.children) {
        for (const c of n.children) sub = walk(c) || sub;
        if (!sub && n.children.every((c) => c.state === NONE)) n.children = null;
      }
      if (n.state === READY && !sub && n.z > ROOT_Z && now - n.lastUsed > 4000) victims.push(n);
      return sub || n.state === READY;
    };
    for (const r of this.roots) walk(r);
    victims.sort((a, b) => a.lastUsed - b.lastUsed);
    const excess = this.readyCount - Math.floor(CACHE_SOFT_LIMIT * 0.8);
    for (let i = 0; i < Math.min(excess, victims.length); i++) this._dispose(victims[i]);
  }

  // ---- queries -------------------------------------------------------------------

  /** Ground elevation in km from the most detailed loaded tile. */
  getElevation(lat, lon) {
    if (lat > 85 || lat < -85) return 0;
    let best = null;
    let nodes = this.roots, z = ROOT_Z;
    for (;;) {
      const tx = Math.floor(lonToTile(lon, z)), ty = Math.floor(latToTile(lat, z));
      let hit = null;
      for (const n of nodes) if (n.x === tx && n.y === ty) { hit = n; break; }
      if (!hit) break;
      if (hit.heights) best = hit;
      if (!hit.children) break;
      nodes = hit.children; z++;
    }
    if (!best) return 0;
    const n = SEGS, w = n + 1;
    const fx = clamp((lonToTile(lon, best.z) - best.x) * n, 0, n - 1e-6);
    const fy = clamp((latToTile(lat, best.z) - best.y) * n, 0, n - 1e-6);
    const i = fx | 0, j = fy | 0, tx = fx - i, ty = fy - j, h = best.heights;
    const a = h[j * w + i], b = h[j * w + i + 1], c = h[(j + 1) * w + i], d = h[(j + 1) * w + i + 1];
    return ((a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty) / 1000;
  }

  setCutout(center, east, north, halfKm) {
    this.cutCenter.value.copy(center);
    this.cutEast.value.copy(east);
    this.cutNorth.value.copy(north);
    this.cutHalf.value = halfKm;
  }
}
