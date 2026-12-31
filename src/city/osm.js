// Loads OpenStreetMap vector tiles (OpenFreeMap, OpenMapTiles schema) around a point and
// converts them to local metric coordinates: x = east, z = south (so -z is north), metres.
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { DEG } from '../core/geo.js';

const WORLD_M = 40075016.686;
const Z = 14;
let templatePromise = null;

function tileTemplate() {
  templatePromise ??= fetch('https://tiles.openfreemap.org/planet').then((r) => r.json()).then((j) => j.tiles[0])
    .catch((e) => { templatePromise = null; throw e; });          // a network hiccup must not block every later load
  return templatePromise;
}

const mercX = (lon) => (lon + 180) / 360;
const mercY = (lat) => { const s = Math.sin(lat * DEG); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };

const CAR_CLASSES = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service']);
const FOOT_CLASSES = new Set(['path', 'track']);

/** Clip a polyline (flat [x,z,...]) to an axis-aligned box; returns an array of pieces. */
function clipLine(pts, x0, z0, x1, z1) {
  const out = [];
  let cur = null;
  const inside = (x, z) => x >= x0 && x <= x1 && z >= z0 && z <= z1;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    let ax = pts[i], az = pts[i + 1], bx = pts[i + 2], bz = pts[i + 3];
    // Liang–Barsky
    let t0 = 0, t1 = 1;
    const dx = bx - ax, dz = bz - az;
    let ok = true;
    for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dz, az - z0], [dz, z1 - az]]) {
      if (p === 0) { if (q < 0) { ok = false; break; } }
      else {
        const r = q / p;
        if (p < 0) { if (r > t1) { ok = false; break; } if (r > t0) t0 = r; }
        else { if (r < t0) { ok = false; break; } if (r < t1) t1 = r; }
      }
    }
    if (!ok) { if (cur) { out.push(cur); cur = null; } continue; }
    const sx = ax + dx * t0, sz = az + dz * t0, ex = ax + dx * t1, ez = az + dz * t1;
    if (!cur) cur = [sx, sz];
    else if (t0 > 0) { out.push(cur); cur = [sx, sz]; }
    cur.push(ex, ez);
    if (t1 < 1 || !inside(bx, bz)) { out.push(cur); cur = null; }
  }
  if (cur) out.push(cur);
  return out.filter((l) => l.length >= 4);
}

function ringArea(r) {           // shoelace on flat [x,z,...]; sign depends on winding
  let a = 0;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) a += (r[j] - r[i]) * (r[j + 1] + r[i + 1]);
  return a / 2;
}

/**
 * @returns {Promise<{buildings, roads, water, green, pois, places}>}
 */
export async function loadOSM(lat0, lon0, half, onProgress) {
  const template = await tileTemplate();
  const mx0 = mercX(lon0), my0 = mercY(lat0);
  const k = WORLD_M * Math.cos(lat0 * DEG);          // mercator fraction -> ground metres
  const dim = 2 ** Z;
  const pad = half + 60;
  const tx0 = Math.floor((mx0 - pad / k) * dim), tx1 = Math.floor((mx0 + pad / k) * dim);
  const ty0 = Math.floor((my0 - pad / k) * dim), ty1 = Math.floor((my0 + pad / k) * dim);

  const jobs = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
    const url = template.replace('{z}', Z).replace('{x}', tx).replace('{y}', ty);
    jobs.push(fetch(url).then((r) => (r.ok ? r.arrayBuffer() : null)).then((buf) => ({ tx, ty, buf })).catch(() => ({ tx, ty, buf: null })));
  }
  let done = 0;
  jobs.forEach((j) => j.then(() => onProgress?.(++done / jobs.length)));
  const tiles = await Promise.all(jobs);

  const out = { buildings: [], roads: [], water: [], green: [], pois: [], places: [], waterways: [] };
  const B = half;                                     // features are clipped to the simulated square

  for (const { tx, ty, buf } of tiles) {
    if (!buf) continue;
    const vt = new VectorTile(new PbfReader(new Uint8Array(buf)));
    const toX = (px, ext) => ((tx + px / ext) / dim - mx0) * k;
    const toZ = (py, ext) => ((ty + py / ext) / dim - my0) * k;
    // tile bounds in local metres (lines are clipped to them so neighbours meet exactly)
    const bx0 = toX(0, 1), bx1 = toX(1, 1), bz0 = toZ(0, 1), bz1 = toZ(1, 1);
    const flat = (ring, ext) => { const a = new Array(ring.length * 2); for (let i = 0; i < ring.length; i++) { a[i * 2] = toX(ring[i].x, ext); a[i * 2 + 1] = toZ(ring[i].y, ext); } return a; };
    const dropClosing = (r) => { const n = r.length; if (n >= 4 && Math.abs(r[0] - r[n - 2]) < 1e-6 && Math.abs(r[1] - r[n - 1]) < 1e-6) r.length = n - 2; return r; };

    const polys = (layerName, each) => {
      const layer = vt.layers[layerName];
      if (!layer) return;
      for (let i = 0; i < layer.length; i++) {
        const f = layer.feature(i);
        if (f.type !== 3) continue;
        const geom = f.loadGeometry();
        let cur = null;
        for (const ring of geom) {
          // MVT: exterior rings have positive area in tile space (y down)
          let a = 0;
          for (let p = 0, q = ring.length - 1; p < ring.length; q = p++) a += (ring[q].x - ring[p].x) * (ring[q].y + ring[p].y);
          const r = dropClosing(flat(ring, layer.extent));
          if (r.length < 6) continue;
          if (a > 0 || !cur) { if (cur) each(cur, f.properties, layer.extent); cur = { ring: r, holes: [], cx: 0, cz: 0, rawC: null }; let sx = 0, sy = 0; for (const p of ring) { sx += p.x; sy += p.y; } cur.rawC = [sx / ring.length, sy / ring.length]; }
          else cur.holes.push(r);
        }
        if (cur) each(cur, f.properties, layer.extent);
      }
    };

    // ---- buildings: every exterior ring is one building --------------------------------
    polys('building', (p, props, ext) => {
      // a building belongs to the tile holding its centroid (drops buffer-zone duplicates)
      if (p.rawC[0] < 0 || p.rawC[0] >= ext || p.rawC[1] < 0 || p.rawC[1] >= ext) return;
      const r = p.ring;
      let cx = 0, cz = 0;
      for (let i = 0; i < r.length; i += 2) { cx += r[i]; cz += r[i + 1]; }
      cx /= r.length / 2; cz /= r.length / 2;
      if (Math.abs(cx) > B - 2 || Math.abs(cz) > B - 2) return;
      const area = Math.abs(ringArea(r));
      if (area < 6) return;
      out.buildings.push({
        ring: r, holes: p.holes, cx, cz, area,
        height: +props.render_height || 0, minHeight: +props.render_min_height || 0,
        colour: props.colour || null,
      });
    });

    // ---- water & vegetation polygons ----------------------------------------------------
    polys('water', (p, props) => out.water.push({ ring: p.ring, holes: p.holes, cls: props.class }));
    polys('landcover', (p, props) => out.green.push({ ring: p.ring, holes: p.holes, cls: props.class, sub: props.subclass }));
    polys('park', (p) => out.green.push({ ring: p.ring, holes: p.holes, cls: 'grass', sub: 'park' }));

    // ---- roads ----------------------------------------------------------------------------
    const tr = vt.layers.transportation;
    for (let i = 0; tr && i < tr.length; i++) {
      const f = tr.feature(i);
      if (f.type !== 2) continue;
      const pr = f.properties;
      const cls = pr.class;
      const car = CAR_CLASSES.has(cls), foot = FOOT_CLASSES.has(cls);
      if (!car && !foot) continue;
      for (const line of f.loadGeometry()) {
        const pts = flat(line, tr.extent);
        for (const a of clipLine(pts, Math.max(bx0, -B), Math.max(bz0, -B), Math.min(bx1, B), Math.min(bz1, B))) {
          out.roads.push({
            pts: a, cls, car, oneway: pr.oneway === 1 || pr.oneway === true ? 1 : pr.oneway === -1 ? -1 : 0,
            ramp: !!pr.ramp, brunnel: pr.brunnel || null, layer: pr.layer || 0, surface: pr.surface || null,
          });
        }
      }
    }

    const ww = vt.layers.waterway;
    for (let i = 0; ww && i < ww.length; i++) {
      const f = ww.feature(i);
      if (f.type !== 2) continue;
      for (const line of f.loadGeometry()) for (const a of clipLine(flat(line, ww.extent), Math.max(bx0, -B), Math.max(bz0, -B), Math.min(bx1, B), Math.min(bz1, B))) out.waterways.push({ pts: a, cls: f.properties.class });
    }

    // ---- named places and points of interest (used for labels and the inspector) -----------
    const pts = (layerName, each) => {
      const layer = vt.layers[layerName];
      if (!layer) return;
      for (let i = 0; i < layer.length; i++) {
        const f = layer.feature(i);
        if (f.type !== 1) continue;
        const g = f.loadGeometry()[0]?.[0];
        if (!g || g.x < 0 || g.x >= layer.extent || g.y < 0 || g.y >= layer.extent) continue;
        const x = toX(g.x, layer.extent), z = toZ(g.y, layer.extent);
        if (Math.abs(x) > B || Math.abs(z) > B) continue;
        each(x, z, f.properties);
      }
    };
    pts('poi', (x, z, p) => { const name = p['name:en'] || p.name_en || p['name:latin'] || p.name; if (name || p.class) out.pois.push({ x, z, cls: p.class, sub: p.subclass, name: name || null }); });
    pts('place', (x, z, p) => { const name = p['name:en'] || p.name_en || p['name:latin'] || p.name; if (name) out.places.push({ x, z, cls: p.class, name, rank: p.rank || 99 }); });

    // street names: keep the longest named line per class for the inspector
    const tn = vt.layers.transportation_name;
    out.roadNames ??= [];
    for (let i = 0; tn && i < tn.length; i++) {
      const f = tn.feature(i);
      if (f.type !== 2) continue;
      const name = f.properties['name:en'] || f.properties.name_en || f.properties['name:latin'] || f.properties.name;
      if (!name) continue;
      for (const line of f.loadGeometry()) {
        const a = flat(line, tn.extent);
        for (let q = 0; q + 1 < a.length; q += 2) if (Math.abs(a[q]) <= B && Math.abs(a[q + 1]) <= B) out.roadNames.push({ x: a[q], z: a[q + 1], name });
      }
    }
  }
  out.roadNames ??= [];
  return out;
}
