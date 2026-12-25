// Off-thread tile pipeline: downloads satellite imagery + elevation and builds the
// curved, terrain-displaced patch geometry so the main thread only uploads buffers.
const R = 6371;
const DEG = Math.PI / 180;
const IMG_URL = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
const DEM_URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
const DEM_MAX_Z = 13;
const DEM_MIN_TILE_Z = 6;       // terrain relief is applied from this imagery zoom on

const demCache = new Map();     // key -> Promise<Float32Array|null>
const DEM_CACHE_MAX = 220;
const pending = new Map();      // request id -> AbortController
let canvas = null, ctx = null;

function loadDem(z, x, y) {
  const key = `${z}/${x}/${y}`;
  let p = demCache.get(key);
  if (p) { demCache.delete(key); demCache.set(key, p); return p; }
  p = (async () => {
    try {
      const res = await fetch(DEM_URL(z, x, y), { mode: 'cors' });
      if (!res.ok) return null;
      const bmp = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      if (!canvas) { canvas = new OffscreenCanvas(256, 256); ctx = canvas.getContext('2d', { willReadFrequently: true }); }
      ctx.drawImage(bmp, 0, 0, 256, 256);
      bmp.close();
      const d = ctx.getImageData(0, 0, 256, 256).data;
      const h = new Float32Array(65536);
      for (let i = 0, j = 0; i < 65536; i++, j += 4) h[i] = d[j] * 256 + d[j + 1] + d[j + 2] / 256 - 32768;
      return h;
    } catch { return null; }
  })();
  demCache.set(key, p);
  if (demCache.size > DEM_CACHE_MAX) demCache.delete(demCache.keys().next().value);
  return p;
}

function sampleDem(h, px, py) {
  px = Math.min(255, Math.max(0, px - 0.5)); py = Math.min(255, Math.max(0, py - 0.5));
  const x0 = px | 0, y0 = py | 0, x1 = Math.min(255, x0 + 1), y1 = Math.min(255, y0 + 1);
  const tx = px - x0, ty = py - y0;
  const a = h[y0 * 256 + x0], b = h[y0 * 256 + x1], c = h[y1 * 256 + x0], d = h[y1 * 256 + x1];
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
}

async function fetchImage(z, x, y, signal) {
  const res = await fetch(IMG_URL(z, x, y), { mode: 'cors', signal });
  if (!res.ok) throw new Error('img ' + res.status);
  return createImageBitmap(await res.blob());
}

/** Heights (metres) for an arbitrary tile, resampled to (n+1)^2. Shared with the city loader. */
async function tileHeights(z, x, y, n, demZoomBias = 2) {
  const dz = Math.min(z, Math.max(z - Math.min(DEM_MAX_Z, Math.max(0, z - demZoomBias)), 0));
  const Z = z - dz, X = x >> dz, Y = y >> dz;
  const dem = await loadDem(Z, X, Y);
  const out = new Float32Array((n + 1) * (n + 1));
  if (!dem) return out;
  const s = 1 / 2 ** dz;
  const ox = (x - (X << dz)) * s, oy = (y - (Y << dz)) * s;
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
    out[j * (n + 1) + i] = Math.max(0, sampleDem(dem, (ox + (i / n) * s) * 256, (oy + (j / n) * s) * 256));
  }
  return out;
}

async function build({ id, z, x, y, n }) {
  const ac = new AbortController();
  pending.set(id, ac);
  try {
    const wantTerrain = z >= DEM_MIN_TILE_Z;
    const [bitmap, heights] = await Promise.all([
      fetchImage(z, x, y, ac.signal),
      wantTerrain ? tileHeights(z, x, y, n) : Promise.resolve(null),
    ]);

    const dim = 2 ** z;
    const lonW = (x / dim) * 360 - 180, lonE = ((x + 1) / dim) * 360 - 180;
    const latOf = (ty) => Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / dim))) / DEG;
    const nv = (n + 1) * (n + 1), total = nv + 4 * (n + 1);
    const pos = new Float32Array(total * 3), uv = new Float32Array(total * 2), guv = new Float32Array(total * 2);

    // centre of the patch (double precision); vertices are stored relative to it
    const latC = latOf(y + 0.5) * DEG, lonC = ((lonW + lonE) / 2) * DEG;
    const cx = R * Math.cos(latC) * Math.cos(lonC), cy = R * Math.sin(latC), cz = -R * Math.cos(latC) * Math.sin(lonC);

    const skirt = Math.max(0.03, (40075 * Math.cos(latC) / dim) * 0.08);
    let minH = Infinity, maxH = -Infinity, rad2 = 0;
    const put = (k, lat, lon, h, u, v) => {
      const la = lat * DEG, lo = lon * DEG, c = Math.cos(la), r = R + h;
      const px = r * c * Math.cos(lo) - cx, py = r * Math.sin(la) - cy, pz = -r * c * Math.sin(lo) - cz;
      pos[k * 3] = px; pos[k * 3 + 1] = py; pos[k * 3 + 2] = pz;
      uv[k * 2] = u; uv[k * 2 + 1] = v;
      guv[k * 2] = (lon + 180) / 360; guv[k * 2 + 1] = lat / 180 + 0.5;
      const d2 = px * px + py * py + pz * pz;
      if (d2 > rad2) rad2 = d2;
    };
    const lats = new Float64Array(n + 1);
    for (let j = 0; j <= n; j++) {
      let lat = latOf(y + j / n);
      if (y === 0 && j === 0) lat = 90;                 // stretch the last row to the pole
      if (y === dim - 1 && j === n) lat = -90;
      lats[j] = lat;
    }
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
      const k = j * (n + 1) + i;
      const hkm = heights ? heights[k] / 1000 : 0;
      if (hkm < minH) minH = hkm; if (hkm > maxH) maxH = hkm;
      put(k, lats[j], lonW + (lonE - lonW) * (i / n), hkm, i / n, j / n);
    }
    // skirts: top, bottom, left, right
    let k = nv;
    const hAt = (i, j) => (heights ? heights[j * (n + 1) + i] / 1000 : 0) - skirt;
    for (let i = 0; i <= n; i++) put(k++, lats[0], lonW + (lonE - lonW) * (i / n), hAt(i, 0), i / n, 0);
    for (let i = 0; i <= n; i++) put(k++, lats[n], lonW + (lonE - lonW) * (i / n), hAt(i, n), i / n, 1);
    for (let j = 0; j <= n; j++) put(k++, lats[j], lonW, hAt(0, j), 0, j / n);
    for (let j = 0; j <= n; j++) put(k++, lats[j], lonE, hAt(n, j), 1, j / n);

    pending.delete(id);
    const msg = {
      id, ok: true, bitmap, pos, uv, guv, center: [cx, cy, cz], radius: Math.sqrt(rad2),
      minH: heights ? minH : 0, maxH: heights ? maxH : 0, heights,
    };
    const transfer = [bitmap, pos.buffer, uv.buffer, guv.buffer];
    if (heights) transfer.push(heights.buffer);
    self.postMessage(msg, transfer);
  } catch (err) {
    pending.delete(id);
    self.postMessage({ id, ok: false, aborted: err?.name === 'AbortError', error: String(err) });
  }
}

/** Elevation grid for a lat/lon box (city view): bilinear samples from DEM tiles at zoom `z`. */
async function heightGrid({ id, west, south, east, north, cols, rows, z }) {
  const dim = 2 ** z;
  const out = new Float32Array(cols * rows);
  const tx = (lon) => ((lon + 180) / 360) * dim;
  const ty = (lat) => { const s = Math.sin(lat * DEG); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * dim; };
  const tiles = new Map();
  const x0 = Math.floor(tx(west)), x1 = Math.floor(tx(east)), y0 = Math.floor(ty(north)), y1 = Math.floor(ty(south));
  const jobs = [];
  for (let Y = y0; Y <= y1; Y++) for (let X = x0; X <= x1; X++) jobs.push(loadDem(z, X, Y).then((d) => tiles.set(X + '/' + Y, d)));
  await Promise.all(jobs);
  for (let r = 0; r < rows; r++) {
    const lat = north + (south - north) * (r / (rows - 1));
    const fy = ty(lat), Y = Math.floor(fy);
    for (let c = 0; c < cols; c++) {
      const lon = west + (east - west) * (c / (cols - 1));
      const fx = tx(lon), X = Math.floor(fx);
      const d = tiles.get(X + '/' + Y);
      out[r * cols + c] = d ? sampleDem(d, (fx - X) * 256, (fy - Y) * 256) : 0;
    }
  }
  self.postMessage({ id, ok: true, grid: out }, [out.buffer]);
}

self.onmessage = (e) => {
  const m = e.data;
  if (m.cancel) { pending.get(m.cancel)?.abort(); return; }
  if (m.type === 'grid') heightGrid(m).catch((err) => self.postMessage({ id: m.id, ok: false, error: String(err) }));
  else build(m);
};
