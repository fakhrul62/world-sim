// A small sculpting kit: shapes are signed distance functions d(x, y, z) in metres (negative inside), blended
// like clay and turned into a smooth mesh with surface nets. Plain arithmetic only, so it can run in a worker.

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const mix = (a, b, k) => a + (b - a) * k;
export const sstep = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
export const smin = (a, b, k) => { const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k * 0.25; };
export const smax = (a, b, k) => -smin(-a, -b, k);

/** Math.hypot is an order of magnitude slower, and this runs tens of millions of times. */
export const len3 = (x, y, z) => Math.sqrt(x * x + y * y + z * z);

// ---- noise ---------------------------------------------------------------------------------------
const hash3 = (x, y, z) => { let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 2147483647 ^ 0x5bd1e995); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
/** Value noise, -1..1. */
export function noise(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  let u = x - xi, v = y - yi, w = z - zi;
  u = u * u * (3 - 2 * u); v = v * v * (3 - 2 * v); w = w * w * (3 - 2 * w);
  const a = mix(mix(hash3(xi, yi, zi), hash3(xi + 1, yi, zi), u), mix(hash3(xi, yi + 1, zi), hash3(xi + 1, yi + 1, zi), u), v);
  const b = mix(mix(hash3(xi, yi, zi + 1), hash3(xi + 1, yi, zi + 1), u), mix(hash3(xi, yi + 1, zi + 1), hash3(xi + 1, yi + 1, zi + 1), u), v);
  return mix(a, b, w) * 2 - 1;
}

// ---- shapes --------------------------------------------------------------------------------------
export const ball = (x, y, z, cx, cy, cz, r) => len3(x - cx, y - cy, z - cz) - r;
export function egg(x, y, z, cx, cy, cz, a, b, c) {
  const px = (x - cx) / a, py = (y - cy) / b, pz = (z - cz) / c, k = len3(px, py, pz);
  return k < 1e-6 ? -Math.min(a, b, c) : (k * (k - 1)) / len3(px / a, py / b, pz / c);
}
/** Capsule from a to b whose radius runs from ra to rb. */
export function limb(x, y, z, ax, ay, az, bx, by, bz, ra, rb) {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const t = clamp(((x - ax) * dx + (y - ay) * dy + (z - az) * dz) / (dx * dx + dy * dy + dz * dz), 0, 1);
  return len3(x - ax - dx * t, y - ay - dy * t, z - az - dz * t) - mix(ra, rb, t);
}
/** Smooth curve through rows [y, v1, v2, ...] with ascending y; returns fn(y, out). */
export function profile(rows) {
  const n = rows.length, m = rows[0].length - 1;
  const slope = rows.map((_, i) => rows[0].slice(1).map((__, c) => { const a = rows[Math.max(0, i - 1)], b = rows[Math.min(n - 1, i + 1)]; return (b[c + 1] - a[c + 1]) / (b[0] - a[0]); }));
  return (y, out) => {
    y = clamp(y, rows[0][0], rows[n - 1][0]);
    let i = 0;
    while (i < n - 2 && y > rows[i + 1][0]) i++;
    const a = rows[i], b = rows[i + 1], h = b[0] - a[0], t = (y - a[0]) / h, t2 = t * t, t3 = t2 * t;
    for (let c = 0; c < m; c++) out[c] = a[c + 1] * (2 * t3 - 3 * t2 + 1) + slope[i][c] * h * (t3 - 2 * t2 + t) + b[c + 1] * (3 * t2 - 2 * t3) + slope[i + 1][c] * h * (t3 - t2);
    return out;
  };
}
/** Upright form with rounded-box cross-sections: rows [y, half width, half depth, centre z]. */
export function loft(rows, pow = 2.3) {
  const f = profile(rows), o = [0, 0, 0];
  return (x, y, z) => {
    f(y, o);
    const k = (Math.abs(x / o[0]) ** pow + Math.abs((z - o[2]) / o[1]) ** pow) ** (1 / pow);
    return (k - 1) * Math.min(o[0], o[1]);
  };
}
/** Signed distance to a polygon [[x, y], ...] in the plane. */
export function polygon(pts) {
  return (x, y) => {
    let d = Infinity, s = 1;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[j], ex = bx - ax, ey = by - ay, wx = x - ax, wy = y - ay;
      const t = clamp((wx * ex + wy * ey) / (ex * ex + ey * ey), 0, 1);
      d = Math.min(d, (wx - ex * t) ** 2 + (wy - ey * t) ** 2);
      if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) s = -s;
    }
    return s * Math.sqrt(d);
  };
}

// ---- meshing -------------------------------------------------------------------------------------
/**
 * @param d       distance function
 * @param box     [x0, y0, z0, x1, y1, z1]
 * @param h       cell size
 * @param paint   (x, y, z, nx, ny, nz, out rgb) linear colour
 * @param weights (x, y, z, add(bone, w)) skin weights, normalised here to the four strongest
 * @param ao      reach of the baked occlusion (m); creases and the underside of folds darken
 */
export function sculpt(d, box, h, paint, weights, ao = 0.03) {
  const B = 4, n = [0, 1, 2].map((a) => Math.ceil((box[a + 3] - box[a]) / h / B) * B + 1), [nx, ny, nz] = n, sy = nx, sz = nx * ny;
  const D = new Float32Array(nx * ny * nz), skip = B * h * 0.866 * 1.3;
  for (let bk = 0; bk < nz; bk += B) for (let bj = 0; bj < ny; bj += B) for (let bi = 0; bi < nx; bi += B) {
    // most blocks are nowhere near the surface: one look at the middle is enough
    const mid = d(box[0] + (bi + 1.5) * h, box[1] + (bj + 1.5) * h, box[2] + (bk + 1.5) * h), far = Math.abs(mid) > skip;
    for (let k = bk; k < Math.min(nz, bk + B); k++) for (let j = bj; j < Math.min(ny, bj + B); j++) for (let i = bi; i < Math.min(nx, bi + B); i++) {
      D[k * sz + j * sy + i] = far ? mid : d(box[0] + i * h, box[1] + j * h, box[2] + k * h);
    }
  }
  const id = new Int32Array(D.length).fill(-1), P = [], I = [];
  const C = [0, 1, sy, sy + 1, sz, sz + 1, sz + sy, sz + sy + 1];
  for (let k = 0; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const q = k * sz + j * sy + i;
    let inside = 0;
    for (let c = 0; c < 8; c++) if (D[q + C[c]] < 0) inside |= 1 << c;
    if (inside === 0 || inside === 255) continue;
    let x = 0, y = 0, z = 0, m = 0;
    for (let c = 0; c < 8; c++) for (let b = 1; b < 8; b <<= 1) {
      const e = c | b;
      if (e === c || ((inside >> c) & 1) === ((inside >> e) & 1)) continue;
      const a0 = D[q + C[c]], t = a0 / (a0 - D[q + C[e]]);
      x += (c & 1) + (b === 1 ? t : 0); y += ((c >> 1) & 1) + (b === 2 ? t : 0); z += (c >> 2) + (b === 4 ? t : 0); m++;
    }
    id[q] = P.length / 3;
    P.push(box[0] + (i + x / m) * h, box[1] + (j + y / m) * h, box[2] + (k + z / m) * h);
  }
  for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const q = k * sz + j * sy + i, s = D[q] < 0;
    for (const [step, u, v] of [[1, sy, sz], [sy, sz, 1], [sz, 1, sy]]) {
      if (s === D[q + step] < 0) continue;
      const a = id[q - u - v], b = id[q - v], c = id[q], e = id[q - u];
      if (a < 0 || b < 0 || c < 0 || e < 0) continue;
      if (s) I.push(a, b, c, a, c, e); else I.push(a, c, b, a, e, c);
    }
  }
  const N = P.length / 3, pos = Float32Array.from(P), nor = new Float32Array(N * 3), col = new Float32Array(N * 3), si = new Uint8Array(N * 4), sw = new Float32Array(N * 4);
  const e = h * 0.35, rgb = [0, 0, 0], W = [];
  const add = (bone, w) => { if (w > 1e-3) { const o = W.find((p) => p[0] === bone); if (o) o[1] += w; else W.push([bone, w]); } };
  for (let v = 0; v < N; v++) {
    let x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2], gx = 0, gy = 0, gz = 0, l = 1;
    for (let pass = 0; pass < 3; pass++) {
      gx = (d(x + e, y, z) - d(x - e, y, z)) / (2 * e); gy = (d(x, y + e, z) - d(x, y - e, z)) / (2 * e); gz = (d(x, y, z + e) - d(x, y, z - e)) / (2 * e);
      l = len3(gx, gy, gz) || 1;
      if (pass === 2) break;                       // the last pass only takes the normal
      const s = clamp(d(x, y, z) / l, -h * 0.5, h * 0.5) / l;
      x -= gx * s; y -= gy * s; z -= gz * s;
    }
    gx /= l; gy /= l; gz /= l;
    pos[v * 3] = x; pos[v * 3 + 1] = y; pos[v * 3 + 2] = z;
    nor[v * 3] = gx; nor[v * 3 + 1] = gy; nor[v * 3 + 2] = gz;
    paint(x, y, z, gx, gy, gz, rgb);
    const open = 0.45 + 0.55 * clamp(0.5 * d(x + gx * ao, y + gy * ao, z + gz * ao) / ao + 0.5 * d(x + gx * ao * 0.35, y + gy * ao * 0.35, z + gz * ao * 0.35) / (ao * 0.35), 0, 1);
    for (let c = 0; c < 3; c++) col[v * 3 + c] = rgb[c] * open;
    W.length = 0;
    weights(x, y, z, add);
    W.sort((a, b) => b[1] - a[1]);
    let sum = 0;
    for (let c = 0; c < 4 && c < W.length; c++) sum += W[c][1];
    for (let c = 0; c < 4 && c < W.length; c++) { si[v * 4 + c] = W[c][0]; sw[v * 4 + c] = W[c][1] / sum; }
  }
  return { pos, nor, col, si, sw, idx: Uint32Array.from(I) };
}
