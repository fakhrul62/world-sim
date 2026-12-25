// Background enrichment from OpenStreetMap's Overpass API: the vector tiles the patch is built
// from drop most tags, so real building heights / names / materials, street details, mapped
// trees, lamps, signals and crossings are fetched once per area and applied a little per frame.
// Only the bounding box of the patch is sent (snapped to a coarse grid), never the user's position.
import { Color } from 'three/webgpu';
import { DEG } from '../core/geo.js';

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
const WORLD_M = 40075016.686;
const SNAP = 0.002;                 // degrees (~220 m): bbox grid, so nearby patches share one cache entry
const BUCKET_MS = 30 * 86400e3;     // cached answers are reused for 30 days
const BUDGET_MS = 2;                // main-thread time per frame while applying
const EDITS_PER_FRAME = 24;         // buildings whose vertices change per frame (keeps the buffer upload small)
const START_DELAY = 3000;
const FETCH_TIMEOUT = 60000;
const RETRY_WAITS = [20000];        // the public servers are often "at capacity": try the list once more, later
const MAX_TREES = 2000;
const DB_NAME = 'ws-realdata', DB_STORE = 'overpass';
const MAX_CACHED = 30;              // areas kept in the browser's database
const GRID = 32;                    // metres, cell of the OSM road-span index

const BUILDING_TAGS = ['name', 'name:en', 'int_name', 'building', 'building:levels', 'roof:levels', 'height', 'building:material',
  'building:colour', 'roof:colour', 'roof:shape', 'roof:material', 'amenity', 'shop', 'tourism', 'office', 'leisure', 'healthcare',
  'religion', 'operator', 'start_date', 'addr:housenumber', 'addr:street', 'addr:housename', 'addr:full'];
const ROAD_TAGS = ['highway', 'name', 'name:en', 'int_name', 'ref', 'lanes', 'maxspeed', 'surface', 'lit', 'oneway', 'sidewalk', 'bridge', 'tunnel'];
const NODE_TAGS = ['name', 'name:en', 'int_name', 'amenity', 'shop', 'crossing', 'crossing:markings', 'height', 'leaf_type', 'species', 'genus'];

// OSM highway=* -> the road classes the simulation uses (OpenMapTiles schema)
const HIGHWAY_CLASS = {
  motorway: 'motorway', motorway_link: 'motorway', trunk: 'trunk', trunk_link: 'trunk', primary: 'primary', primary_link: 'primary',
  secondary: 'secondary', secondary_link: 'secondary', tertiary: 'tertiary', tertiary_link: 'tertiary',
  residential: 'minor', unclassified: 'minor', living_street: 'minor', road: 'minor', service: 'service', track: 'track',
  footway: 'path', path: 'path', pedestrian: 'path', cycleway: 'path', steps: 'path', bridleway: 'path',
};
const FOOT = new Set(['path', 'track']);

const mercX = (lon) => (lon + 180) / 360;
const mercY = (lat) => { const s = Math.sin(lat * DEG); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };
const pickTags = (t, keys) => { const o = {}; for (const k of keys) if (t[k] != null && t[k] !== '') o[k] = String(t[k]).slice(0, 120); return o; };
const nameOf = (t) => t['name:en'] || t.int_name || t.name || null;

function parseHeight(v) {
  if (v == null) return 0;
  const m = /^(\d+(?:[.,]\d+)?)\s*(m|metres?|meters?|ft|feet|')?/.exec(String(v).trim().toLowerCase());
  if (!m) return 0;
  const h = parseFloat(m[1].replace(',', '.'));
  return m[2] === 'ft' || m[2] === 'feet' || m[2] === "'" ? h * 0.3048 : h;
}

function parseSpeed(v) {            // -> km/h, 0 when not a plain number
  if (v == null) return 0;
  const m = /^(\d+(?:\.\d+)?)\s*(mph|km\/h|kmh|kph)?$/.exec(String(v).trim().toLowerCase());
  if (!m) return 0;
  return m[2] === 'mph' ? parseFloat(m[1]) * 1.609344 : parseFloat(m[1]);
}

function parseColour(v) {           // only plain hex or a handful of words, so odd values never reach THREE
  if (!v) return null;
  const s = String(v).trim().toLowerCase();
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(s)) return new Color(s);
  const named = { white: '#e9e7e1', grey: '#9a9a98', gray: '#9a9a98', black: '#2e2e2e', red: '#a8463a', brown: '#7b5a44', yellow: '#d6bf6a', beige: '#d9cdb2', cream: '#e6dcc0', orange: '#c9803f', blue: '#5f7fa6', green: '#6f8f68', pink: '#d9a3a3' };
  return named[s] ? new Color(named[s]) : null;
}

// ---- IndexedDB cache (every failure degrades to "no cache") ----------------------------------
function openDB() {
  return new Promise((resolve) => {
    try {
      const rq = indexedDB.open(DB_NAME, 1);
      rq.onupgradeneeded = () => { if (!rq.result.objectStoreNames.contains(DB_STORE)) rq.result.createObjectStore(DB_STORE); };
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = rq.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
}
async function cacheGet(key) {
  const db = await openDB();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const rq = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE).get(key);
      rq.onsuccess = () => { db.close(); resolve(rq.result || null); };
      rq.onerror = () => { db.close(); resolve(null); };
    } catch { resolve(null); }
  });
}
async function cachePut(key, value, bucket) {
  const db = await openDB();
  if (!db) return;
  try {
    const tx = db.transaction(DB_STORE, 'readwrite'), store = tx.objectStore(DB_STORE);
    store.put(value, key);
    // drop answers from older 30-day buckets, and all but a few areas, so the cache cannot grow without bound
    const keys = store.getAllKeys();
    keys.onsuccess = () => {
      let kept = 0;
      for (const k of keys.result) {
        if (k === key) continue;
        if (typeof k !== 'string' || !k.endsWith('|' + bucket) || ++kept >= MAX_CACHED) store.delete(k);
      }
    };
    tx.oncomplete = tx.onerror = tx.onabort = () => db.close();
  } catch { db.close(); }
}

export class RealData {
  constructor(city) {
    this.city = city;
    this.stats = { state: 'waiting', source: null, buildings: 0, heights: 0, names: 0, colours: 0, trees: 0, roads: 0, streetNames: 0, lamps: 0, signals: 0, crossings: 0, busStops: 0, pois: 0 };
    this.lamps = []; this.signals = []; this.crossings = []; this.busStops = []; this.pois = [];
    this.disposed = false;
    this._job = null;                 // generator applying the data a few items per frame
    this._ac = null;
    // heights as built: a building whose h0 changed since then was edited by the user and is left alone
    this._h0 = Float32Array.from(city.buildings.list, (b) => b.h0);
    this._v0 = Float32Array.from(city.roads.segs, (r) => r.speed);     // same for speed limits

    this._mx0 = mercX(city.lon); this._my0 = mercY(city.lat);
    this._k = WORLD_M * Math.cos(city.lat * DEG);

    // bounding box of the patch, snapped outwards to the grid
    const dLat = city.half / 110574, dLon = city.half / (111320 * Math.max(0.05, Math.cos(city.lat * DEG)));
    const dn = (v) => Math.floor(v / SNAP) * SNAP, up = (v) => Math.ceil(v / SNAP) * SNAP;
    this.bbox = [
      Math.max(-85, dn(city.lat - dLat)), Math.max(-180, dn(city.lon - dLon)),
      Math.min(85, up(city.lat + dLat)), Math.min(180, up(city.lon + dLon)),
    ].map((v) => +v.toFixed(3));
    this._bucket = Math.floor(Date.now() / BUCKET_MS);
    this._key = this.bbox.join(',') + '|' + this._bucket;

    this._timer = 0;
    this._begin();
  }

  /** Human-readable one-liner for the interface. */
  summary() {
    const s = this.stats, n = (v) => v.toLocaleString('en-US');
    if (s.state === 'waiting') return 'Map details: waiting…';
    if (s.state === 'loading') return 'Map details: asking OpenStreetMap (can take a minute)…';
    if (s.state === 'failed') return 'Map details: OpenStreetMap detail server did not answer.';
    const parts = [];
    if (s.heights) parts.push(`${n(s.heights)} real building heights`);
    if (s.names) parts.push(`${n(s.names)} building names`);
    if (s.roads) parts.push(`${n(s.roads)} street sections with details`);
    if (s.trees) parts.push(`${n(s.trees)} mapped trees`);
    if (s.lamps) parts.push(`${n(s.lamps)} street lamps`);
    if (s.signals) parts.push(`${n(s.signals)} traffic signals`);
    if (s.crossings) parts.push(`${n(s.crossings)} crossings`);
    if (s.busStops) parts.push(`${n(s.busStops)} bus stops`);
    if (s.state !== 'done') return 'Map details: applying' + (parts.length ? ' (' + parts.join(', ') + ' so far)…' : '…');
    return 'Map details: ' + (parts.length ? parts.join(', ') + '.' : 'nothing extra is mapped here.');
  }

  /** Ask again after a failure. */
  retry() {
    if (this.disposed || this.stats.state !== 'failed') return;
    this._begin(0);
  }

  async _begin(delay = START_DELAY) {
    const st = this.stats;
    try {
      st.state = 'waiting';
      const hit = await cacheGet(this._key);
      if (this.disposed) return;
      if (hit && hit.v === 1) { st.source = 'cache'; this._start(hit, true); return; }

      await new Promise((r) => { this._timer = setTimeout(r, delay); });
      if (this.disposed) return;
      st.state = 'loading';
      this.city.emit('realdataState', st);
      const json = await this._fetch();
      if (this.disposed || !json) return;
      this._start(json, false);
    } catch (err) {
      if (this.disposed) return;
      st.state = 'failed';
      console.warn('real map details unavailable:', err?.message || err);
      this.city.emit('realdataState', st);
    }
  }

  _query() {
    const [s, w, n, e] = this.bbox;
    return `[out:json][timeout:50][bbox:${s},${w},${n},${e}];`
      + '(way["building"](if:count_tags()>1);relation["building"](if:count_tags()>2););out tags center qt;'
      + '(node["natural"="tree"];node["highway"~"^(street_lamp|traffic_signals|bus_stop|crossing)$"];node["amenity"]["name"];node["shop"]["name"];);out body qt;'
      + '(way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|pedestrian|road)(_link)?$"];'
      + 'way["highway"~"^(footway|path|cycleway|track|steps)$"]["name"];);out tags geom qt;';
  }

  async _fetch() {
    const body = new URLSearchParams({ data: this._query() });
    let last = new Error('no endpoint');
    for (let round = 0; round <= RETRY_WAITS.length; round++) {
      if (round) await new Promise((r) => { this._timer = setTimeout(r, RETRY_WAITS[round - 1]); });
      const json = await this._fetchRound(body).catch((err) => { last = err; return null; });
      if (json || this.disposed) return json;
    }
    throw last;
  }

  async _fetchRound(body) {
    let last = new Error('no endpoint');
    for (const url of ENDPOINTS) {
      if (this.disposed) return null;
      const ac = this._ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT);
      try {
        const res = await fetch(url, { method: 'POST', body, signal: ac.signal });
        if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
        const json = await res.json();
        if (!Array.isArray(json.elements) || (json.remark && /error|timed out/i.test(json.remark))) throw new Error(`${new URL(url).host}: ${json.remark || 'unexpected answer'}`);
        this.stats.source = new URL(url).host;
        return json;
      } catch (err) {
        last = err;
      } finally {
        clearTimeout(timer);
        this._ac = null;
      }
    }
    throw last;
  }

  _start(data, cached) {
    this.stats.state = cached ? 'cached' : 'applying';
    this._job = this._apply(data, cached);
    this.city.emit('realdataState', this.stats);
  }

  update() {
    const job = this._job;
    if (!job) return;
    const t0 = performance.now();
    try {
      do {
        const step = job.next();
        if (step.done) { this._job = null; break; }
        if (step.value) break;                      // the job asked for the rest of this frame off
      } while (performance.now() - t0 < BUDGET_MS);
    } catch (err) {
      this._job = null;
      this.stats.state = 'failed';
      console.warn('applying real map details failed', err);
      this.city.emit('realdataState', this.stats);
    }
  }

  dispose() {
    this.disposed = true;
    this._job = null;
    clearTimeout(this._timer);
    try { this._ac?.abort(); } catch { /* already finished */ }
  }

  // ---- data ---------------------------------------------------------------------------------

  _x(lon) { return (mercX(lon) - this._mx0) * this._k; }
  _z(lat) { return (mercY(lat) - this._my0) * this._k; }

  /** Raw Overpass JSON -> the compact form that is cached: { v, b: [[lat, lon, tags]], n: {...}, w: [[flatLatLon, tags]] }. */
  * _reduce(json) {
    const out = { v: 1, t: Date.now(), b: [], tree: [], lamp: [], signal: [], cross: [], bus: [], poi: [], w: [] };
    const r6 = (v) => Math.round(v * 1e6) / 1e6;
    let i = 0;
    for (const e of json.elements) {
      if ((++i & 31) === 0) yield;
      const t = e.tags || {};
      if (e.type === 'node') {
        if (typeof e.lat !== 'number') continue;
        const p = [r6(e.lat), r6(e.lon)];
        if (t.natural === 'tree') { const h = parseHeight(t.height); out.tree.push(h > 0 ? [p[0], p[1], h] : p); }
        else if (t.highway === 'street_lamp') out.lamp.push(p);
        else if (t.highway === 'traffic_signals') out.signal.push(p);
        else if (t.highway === 'crossing') out.cross.push([p[0], p[1], t.crossing || t['crossing:markings'] || '']);
        else if (t.highway === 'bus_stop') out.bus.push([p[0], p[1], nameOf(t) || '']);
        else if ((t.amenity || t.shop) && t.name) out.poi.push([p[0], p[1], pickTags(t, NODE_TAGS)]);
      } else if (e.geometry && t.highway) {
        if (!HIGHWAY_CLASS[t.highway]) continue;
        const g = [];
        for (const q of e.geometry) if (q) g.push(r6(q.lat), r6(q.lon));
        if (g.length >= 4) out.w.push([g, pickTags(t, ROAD_TAGS)]);
      } else if (e.center && t.building) {
        out.b.push([r6(e.center.lat), r6(e.center.lon), pickTags(t, BUILDING_TAGS)]);
      }
    }
    return out;
  }

  /** Sim building for the centre point Overpass reports (= centre of the footprint's bounding box). */
  _buildingAt(x, z) {
    const B = this.city.buildings;
    let best = null, bd = 5;
    for (const c of B.near(x, z, 30)) {
      const d = Math.hypot((c.minX + c.maxX) / 2 - x, (c.minZ + c.maxZ) / 2 - z);
      if (d < bd) { bd = d; best = c; }
    }
    if (best && bd < 2.5) return best;
    return B.at(x, z) || best;
  }

  * _apply(raw, cached) {
    const city = this.city, st = this.stats, B = city.buildings, R = city.roads, T = city.trees;
    let data = raw;
    if (!cached) {
      data = yield* this._reduce(raw);
      cachePut(this._key, data, this._bucket);
    }
    let n = 0;

    // ---- street furniture positions (cheap; other modules read these after the event) -------
    const inside = (x, z) => city.inside(x, z, 1);
    const pts = (list, make) => { const out = []; for (const p of list) { const x = this._x(p[1]), z = this._z(p[0]); if (inside(x, z)) out.push(make(x, z, p)); } return out; };
    this.lamps = pts(data.lamp, (x, z) => ({ x, z }));
    this.signals = pts(data.signal, (x, z) => ({ x, z }));
    this.crossings = pts(data.cross, (x, z, p) => ({ x, z, kind: p[2] || null }));
    this.busStops = pts(data.bus, (x, z, p) => ({ x, z, name: p[2] || null }));
    st.lamps = this.lamps.length; st.signals = this.signals.length; st.crossings = this.crossings.length; st.busStops = this.busStops.length;
    yield;

    // ---- buildings ---------------------------------------------------------------------------
    const found = new Map();
    const measured = (t) => t.height != null || t['building:levels'] != null;
    for (const e of data.b) {
      if ((++n & 3) === 0) yield;
      const x = this._x(e[1]), z = this._z(e[0]);
      if (!city.inside(x, z, -20)) continue;
      const b = this._buildingAt(x, z);
      if (!b) continue;
      const had = found.get(b);
      if (!had || (!measured(had) && measured(e[2]))) found.set(b, e[2]);
    }
    // Vertex edits are uploaded as one range per frame: going through the buildings in buffer
    // order, a few per frame, keeps that range short instead of re-sending the whole city.
    let edits = 0, batches = 0;
    for (const b of [...found.keys()].sort((p, q) => p.id - q.id)) {
      if ((++n & 3) === 0) yield;
      st.buildings++;
      if (!this._applyBuilding(b, found.get(b))) continue;
      if (++edits < EDITS_PER_FRAME) continue;
      edits = 0;
      if ((++batches & 15) === 0) city.shadowDirty = true;     // the shadow map is costly: refresh it now and then
      yield true;
    }
    city.shadowDirty = true;

    // named shops / amenities mapped as points inside a building
    this.pois = [];
    for (const e of data.poi) {
      if ((++n & 3) === 0) yield;
      const x = this._x(e[1]), z = this._z(e[0]);
      if (!inside(x, z)) continue;
      const t = e[2], name = nameOf(t), cls = t.amenity || t.shop || null;
      this.pois.push({ x, z, name, cls });
      const b = B.at(x, z);
      if (!b) continue;
      if (!b.poi?.name) { b.poi = { name, cls, x, z }; st.names++; }
      const bt = b.tags ??= {};
      bt.name ??= name;
      if (t.amenity) bt.amenity ??= t.amenity;
      if (t.shop) bt.shop ??= t.shop;
      bt.use ??= cls;
    }
    st.pois = this.pois.length;
    yield;

    // ---- streets ---------------------------------------------------------------------------------
    const grid = new Map();
    for (const [g, t] of data.w) {
      if ((++n & 7) === 0) yield;
      const cls = HIGHWAY_CLASS[t.highway];
      if (!cls) continue;
      const p = new Array(g.length);
      let any = false;
      for (let i = 0; i < g.length; i += 2) { p[i] = this._x(g[i + 1]); p[i + 1] = this._z(g[i]); if (city.inside(p[i], p[i + 1], -40)) any = true; }
      if (!any) continue;
      const way = { p, t, cls, car: !FOOT.has(cls) };
      for (let i = 0; i + 3 < p.length; i += 2) {
        if (!city.inside(p[i], p[i + 1], -200) && !city.inside(p[i + 2], p[i + 3], -200)) continue;
        const gx0 = Math.floor(Math.min(p[i], p[i + 2]) / GRID), gx1 = Math.floor(Math.max(p[i], p[i + 2]) / GRID);
        const gz0 = Math.floor(Math.min(p[i + 1], p[i + 3]) / GRID), gz1 = Math.floor(Math.max(p[i + 1], p[i + 3]) / GRID);
        if ((gx1 - gx0 + 1) * (gz1 - gz0 + 1) > 400) continue;          // absurdly long span: not worth indexing
        for (let gx = gx0; gx <= gx1; gx++) for (let gz = gz0; gz <= gz1; gz++) {
          const k = gx * 8192 + gz;
          let c = grid.get(k);
          if (!c) grid.set(k, c = []);
          c.push(way, i);
        }
      }
    }
    const mid = { x: 0, z: 0, dx: 1, dz: 0 };
    for (const seg of R.segs) {
      if ((++n & 3) === 0) yield;
      R.pointOnSeg(seg, seg.len / 2, mid);
      let best = null, bs = 10;
      for (let gx = Math.floor((mid.x - 10) / GRID); gx <= Math.floor((mid.x + 10) / GRID); gx++) for (let gz = Math.floor((mid.z - 10) / GRID); gz <= Math.floor((mid.z + 10) / GRID); gz++) {
        const c = grid.get(gx * 8192 + gz);
        if (!c) continue;
        for (let q = 0; q < c.length; q += 2) {
          const way = c[q], i = c[q + 1], p = way.p;
          if (way.car !== !!seg.car) continue;
          const ax = p[i], az = p[i + 1], dx = p[i + 2] - ax, dz = p[i + 3] - az, L2 = dx * dx + dz * dz;
          if (L2 < 0.01) continue;
          const u = Math.min(1, Math.max(0, ((mid.x - ax) * dx + (mid.z - az) * dz) / L2));
          const d = Math.hypot(mid.x - ax - dx * u, mid.z - az - dz * u);
          // a crossing street passes close to the midpoint of a short block: demand the same direction
          if (Math.abs(dx * mid.dx + dz * mid.dz) < 0.8 * Math.sqrt(L2)) continue;
          const score = d + (way.cls === seg.cls ? 0 : 4);
          if (score < bs) { bs = score; best = way; }
        }
      }
      if (!best) continue;
      const t = best.t, kmh = parseSpeed(t.maxspeed), lanes = parseInt(t.lanes, 10);
      seg.tags = {
        highway: t.highway, name: nameOf(t), localName: t.name && t.name !== nameOf(t) ? t.name : null, ref: t.ref || null, lanes: lanes > 0 ? lanes : null,
        maxspeed: kmh > 0 ? Math.round(kmh) : null, surface: t.surface || null, lit: t.lit || null, sidewalk: t.sidewalk || null,
        bridge: t.bridge && t.bridge !== 'no' ? t.bridge : null, tunnel: t.tunnel && t.tunnel !== 'no' ? t.tunnel : null,
      };
      st.roads++;
      if (!seg.name && seg.tags.name) { seg.name = seg.tags.name; st.streetNames++; }
      const untouched = seg.id < this._v0.length && Math.abs(this._v0[seg.id] - seg.speed) < 0.01;
      if (seg.car && kmh >= 5 && kmh <= 130 && untouched) {
        seg.speed = kmh / 3.6;
        if (seg.fwd) seg.fwd.speed = seg.speed;
        if (seg.rev) seg.rev.speed = seg.speed;
      }
    }
    yield;

    // ---- individually mapped trees -----------------------------------------------------------------
    if (T?.add && T.near) {
      const near = [], col = [0, 0, 0];
      for (const p of data.tree) {
        if (st.trees >= MAX_TREES) break;
        if ((++n & 1) === 0) yield;
        const x = this._x(p[1]), z = this._z(p[0]);
        if (!city.inside(x, z, 4)) continue;
        near.length = 0;
        if (T.near(x, z, 3, near).length || B.at(x, z)) continue;
        const t = T.add(x, z, city.photoColor(x, z, col));
        if (!t) break;                                        // the tree system is full
        t.mapped = true;
        if (p[2] > 1.5 && T.setScale) T.setScale(t, Math.min(3, Math.max(0.4, p[2] / 7)));   // the model is 7 m tall at scale 1
        st.trees++;
      }
    }

    city.shadowDirty = true;
    st.state = 'done';
    const info = { buildings: st.buildings, heights: st.heights, names: st.names, trees: st.trees, roads: st.roads, lamps: st.lamps, signals: st.signals, crossings: st.crossings, busStops: st.busStops, cached };
    city.emit('realdata', info);
    city.emit('realdataState', st);
  }

  _applyBuilding(b, t) {
    const st = this.stats, B = this.city.buildings;
    const levels = Math.min(200, Math.max(0, parseFloat(t['building:levels']) || 0));
    const roofLevels = Math.min(10, Math.max(0, parseFloat(t['roof:levels']) || 0));
    let h = parseHeight(t.height);
    if (!(h > 0) && levels > 0) h = (levels + roofLevels) * 3.1 + 0.6;

    let touched = false;
    const intact = b.state === 'intact' || b.state === undefined;
    const edited = b.id < this._h0.length && Math.abs(this._h0[b.id] - b.h0) > 0.01;
    if (h >= 2.2 && h <= 900 && b.estimated && !edited) {
      if (intact && Math.abs(h - b.h) > 0.25) { B.setHeight(b, h); touched = true; }
      b.h0 = h;                       // a damaged building keeps its ruin but is repaired to the real height
      b.estimated = false;
      st.heights++;
    }

    const name = nameOf(t) || t['addr:housename'] || null;
    const type = t.building && t.building !== 'yes' ? t.building : null;
    const use = t.amenity || t.shop || t.tourism || t.office || t.leisure || t.healthcare || null;
    const addr = [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' ') || t['addr:full'] || null;
    b.tags = {
      name, localName: t.name && t.name !== name ? t.name : null, type, levels: levels || null, height: h > 0 ? +h.toFixed(1) : null,
      material: t['building:material'] || null, colour: t['building:colour'] || null,
      roofShape: t['roof:shape'] || null, roofMaterial: t['roof:material'] || null, roofColour: t['roof:colour'] || null,
      amenity: t.amenity || null, shop: t.shop || null, use, religion: t.religion || null, operator: t.operator || null,
      built: t.start_date || null, addr,
    };
    if (name && !b.poi?.name) { b.poi = { name, cls: use || type, x: b.cx, z: b.cz }; st.names++; }

    // a mapped wall colour is a real fact; the roof keeps the satellite photo
    const col = parseColour(b.tags.colour);
    if (col && !b.custom && B.setColor && intact) {
      try { B.setColor(b, col); st.colours++; touched = true; } catch { /* colour is optional */ }
    }
    return touched;
  }
}
