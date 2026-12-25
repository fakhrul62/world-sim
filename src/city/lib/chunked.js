// Near-field instancing. Thousands of small things (roof tanks, lamp posts, signs, bushes …)
// exist across the whole patch, but only those near the view centre are sent to the GPU.
// Items live in a spatial grid; the instance buffer is rewritten only when the view centre
// moves to another cell, the zoom changes noticeably, or something was marked dirty.
import * as THREE from 'three/webgpu';

const _m = new THREE.Matrix4(), _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0), _c = new THREE.Color();

export class ChunkedInstances {
  /**
   * @param city     the City
   * @param opts.geometry / opts.material   what to draw (geometry origin = the item's base point)
   * @param opts.cell      grid cell size in metres (default 64)
   * @param opts.radius    largest draw radius around the view centre in metres (default 240)
   * @param opts.max       instance budget (default 3000); nearest cells win when it is exceeded
   * @param opts.hideAbove camera height (m above the view centre) beyond which nothing is drawn
   * @param opts.castShadow / opts.receiveShadow
   */
  constructor(city, { geometry, material, cell = 64, radius = 240, max = 3000, hideAbove = 1500, castShadow = false, receiveShadow = false, colors = true } = {}) {
    this.city = city;
    this.cell = cell; this.radius = radius; this.max = max; this.hideAbove = hideAbove;
    this.grid = new Map();
    this.items = [];
    this.dirty = true;
    this._key = '';
    this.mesh = new THREE.InstancedMesh(geometry, material, max);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = castShadow;
    this.mesh.receiveShadow = receiveShadow;
    if (colors) this.mesh.setColorAt(0, _c.set(1, 1, 1));
    this.colors = colors;
    this.drawn = [];                 // items currently on the GPU, index = instance id (for picking)
    city.group.add(this.mesh);
  }

  /** Add one item. Returns the item; change its fields later and call markDirty(). */
  add(x, y, z, rotY = 0, sx = 1, sy = sx, sz = sx, color = null, data = null) {
    const it = { x, y, z, rot: rotY, sx, sy, sz, color, data, hidden: false, quat: null };
    const k = Math.floor(x / this.cell) * 8192 + Math.floor(z / this.cell);
    let c = this.grid.get(k);
    if (!c) this.grid.set(k, c = []);
    c.push(it);
    this.items.push(it);
    this.dirty = true;
    return it;
  }

  markDirty() { this.dirty = true; }

  /** Items within r metres of (x, z). */
  near(x, z, r, out = []) {
    const cs = this.cell;
    for (let gx = Math.floor((x - r) / cs); gx <= Math.floor((x + r) / cs); gx++) for (let gz = Math.floor((z - r) / cs); gz <= Math.floor((z + r) / cs); gz++) {
      const c = this.grid.get(gx * 8192 + gz);
      if (c) for (const it of c) if (!it.hidden && Math.hypot(it.x - x, it.z - z) <= r) out.push(it);
    }
    return out;
  }

  /** Call every frame. Cheap unless the visible set has to change. */
  update() {
    const city = this.city, f = city.focus;
    if (!f) return;
    const alt = city.camAlt ?? 0;
    const r = alt > this.hideAbove ? 0 : Math.min(this.radius, Math.max(90, (city.viewDist ?? 300) * 1.25 + 60));
    const cs = this.cell;
    const cx = Math.floor(f.x / cs), cz = Math.floor(f.z / cs), rq = Math.round(r / (cs * 0.5));
    const key = cx + ',' + cz + ',' + rq;
    if (key === this._key && !this.dirty) return;
    this._key = key; this.dirty = false;

    const a = this.mesh.instanceMatrix.array, col = this.colors ? this.mesh.instanceColor.array : null;
    const drawn = this.drawn;
    drawn.length = 0;
    let n = 0;
    const R = Math.ceil(r / cs);
    // walk outward ring by ring so the closest cells are kept when the budget runs out
    outer: for (let ring = 0; ring <= R && r > 0; ring++) {
      for (let dz = -ring; dz <= ring; dz++) for (let dx = -ring; dx <= ring; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
        const c = this.grid.get((cx + dx) * 8192 + (cz + dz));
        if (!c) continue;
        for (const it of c) {
          if (it.hidden) continue;
          if (n >= this.max) break outer;
          if (it.quat) _q.copy(it.quat); else _q.setFromAxisAngle(_up, it.rot);
          _m.compose(_p.set(it.x, it.y, it.z), _q, _s.set(it.sx, it.sy, it.sz));
          _m.toArray(a, n * 16);
          if (col) { const k = it.color; col[n * 3] = k ? k.r : 1; col[n * 3 + 1] = k ? k.g : 1; col[n * 3 + 2] = k ? k.b : 1; }
          drawn[n++] = it;
        }
      }
    }
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (col) this.mesh.instanceColor.needsUpdate = true;
    if (this.mesh.castShadow) city.shadowDirty = true;
  }

  dispose() {
    this.city.group.remove(this.mesh);
    this.mesh.dispose?.();
  }
}
