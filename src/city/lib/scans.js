// Every surface material of the city, worked out in code: each recipe describes a tileable patch of wall, road or
// soil as a height field with colour and roughness. Relief, occlusion and normals all come from that height.
// Plain arithmetic only: it runs in scanWorker.js.
//
// `mean` is the average colour (linear) a finished patch is brought to; the shaders are calibrated to it.

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const mix = (a, b, k) => a + (b - a) * k;
const ss = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const H = (x, y, s) => { let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(s, 1442695041); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
const wrap = (i, n) => ((i % n) + n) % n;

/** Value noise 0..1 on a grid of nx by ny cells that repeats at the edge of the patch. */
function N(u, v, nx, ny, s) {
  const x = u * nx, y = v * ny, xi = Math.floor(x), yi = Math.floor(y);
  let a = x - xi, b = y - yi;
  a = a * a * (3 - 2 * a); b = b * b * (3 - 2 * b);
  const x0 = wrap(xi, nx), x1 = wrap(xi + 1, nx), y0 = wrap(yi, ny), y1 = wrap(yi + 1, ny);
  return mix(mix(H(x0, y0, s), H(x1, y0, s), a), mix(H(x0, y1, s), H(x1, y1, s), a), b);
}
const fbm = (u, v, n, s, oct = 4, ny = n) => { let a = 0.5, t = 0, k = 0; for (let i = 0; i < oct; i++) { t += a * N(u, v, n << i, ny << i, s + i * 17); k += a; a *= 0.5; } return t / k; };
/** Nearest and second nearest seed of a jittered grid: [distance, gap to the neighbour, id]. */
const _c = [0, 0, 0];
function cells(u, v, n, s, jitter = 0.9) {
  const x = u * n, y = v * n, xi = Math.floor(x), yi = Math.floor(y);
  let d1 = 9, d2 = 9, id = 0;
  for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
    const cx = wrap(xi + i, n), cy = wrap(yi + j, n), px = xi + i + 0.5 + (H(cx, cy, s) - 0.5) * jitter - x, py = yi + j + 0.5 + (H(cx, cy, s + 1) - 0.5) * jitter - y, d = Math.sqrt(px * px + py * py);
    if (d < d1) { d2 = d1; d1 = d; id = H(cx, cy, s + 2); } else if (d < d2) d2 = d;
  }
  _c[0] = d1; _c[1] = d2 - d1; _c[2] = id;
  return _c;
}
/** Thin wandering cracks: 1 on the crack. */
const crack = (u, v, n, s, w) => { const wu = u + (fbm(u, v, n * 2, s + 5, 3) - 0.5) * (0.35 / n), wv = v + (fbm(u, v, n * 2, s + 9, 3) - 0.5) * (0.35 / n); return (1 - ss(0, w, cells(wu, wv, n, s)[1])) * ss(0.42, 0.6, N(u, v, n, n, s + 30)); };

/** Bricks in running bond; fills b = [edge distance 0..1, id, across, up]. */
const _b = [0, 0, 0, 0];
function bond(u, v, nx, ny, joint, s) {
  const row = Math.floor(v * ny), x = u * nx + (row & 1) * 0.5, col = wrap(Math.floor(x), nx), fx = x - Math.floor(x), fy = v * ny - row;
  const wob = (N(u, v, 64, 64, s) - 0.5) * 0.35, ex = Math.min(fx, 1 - fx) * (ny / nx), ey = Math.min(fy, 1 - fy);
  _b[0] = ss(joint * (0.7 + wob), joint * (1.5 + wob), Math.min(ex, ey) * 2); _b[1] = H(col, wrap(row, ny), s + 3); _b[2] = fx; _b[3] = fy;
  return _b;
}

// a recipe returns nothing; it fills o = { h, r, g, b, rough } at (u, v)
const grey = (o, k) => { o.r = o.g = o.b = k; };
const col = (o, r, g, b) => { o.r = r; o.g = g; o.b = b; };
const into = (o, r, g, b, k) => { o.r = mix(o.r, r, k); o.g = mix(o.g, g, k); o.b = mix(o.b, b, k); };

const brickwork = (o, u, v, s, red) => {
  const [e, id] = bond(u, v, 9, 28, 0.085, s), pit = fbm(u, v, 64, s + 40, 3), burn = id > 0.86 ? 0.5 : 1, t = (0.72 + id * 0.5) * burn;
  col(o, mix(0.5, 0.62, id) * t, red * mix(0.17, 0.26, id) * t, mix(0.09, 0.15, 1 - id) * t);
  const k = 0.78 + pit * 0.44;
  o.r *= k; o.g *= k; o.b *= k;
  const lime = ss(0.6, 0.85, fbm(u, v, 7, s + 60, 4));
  into(o, 0.62, 0.55, 0.48, lime * 0.3);
  const m = 0.36 + 0.16 * fbm(u, v, 48, s + 70, 2);
  into(o, m, m * 0.95, m * 0.86, 1 - e);
  o.h = e * (0.6 + id * 0.16) + pit * 0.14 - ss(0.72, 0.9, pit) * e * 0.3; o.rough = 0.92;
};
const plaster = (o, u, v, s, { trowel = 0.25, grit = 0.3, blotch = 0.14, cracks = 0.6, n = 3 } = {}) => {
  const sweep = fbm(u + (N(u, v, 4, 4, s + 2) - 0.5) * 0.12, v, 9, s, 4, 5), sand = N(u, v, 210, 210, s + 20), fine = N(u, v, 120, 120, s + 21), big = fbm(u, v, n, s + 30, 4), c = crack(u, v, 4, s + 50, 0.022) * cracks;
  const pin = ss(0.93, 0.98, N(u, v, 150, 150, s + 80));
  o.h = 0.5 + (sweep - 0.5) * trowel + (sand - 0.5) * grit * 0.3 + (fine - 0.5) * grit * 0.3 - c * 0.5 - pin * 0.25;
  grey(o, (1 + (big - 0.5) * blotch * 2 + (sweep - 0.5) * trowel * 0.35 + (sand - 0.5) * grit * 0.22) * (1 - c * 0.55) * (1 - pin * 0.3)); o.rough = 0.9;
};
const asphalt = (o, u, v, s, worn) => {
  const a = cells(u, v, 74, s, 1), d = a[0], id = a[2], b = cells(u, v, 150, s + 9, 1), d2 = b[0], id2 = b[2], big = fbm(u, v, 4, s + 20, 4);
  const stone = ss(0.5, 0.22, d) * (id > 0.45 ? 1 : 0.35), chip = ss(0.5, 0.2, d2), c = Math.max(crack(u, v, 3, s + 31, 0.02), crack(u, v, 7, s + 47, 0.03) * ss(0.55, 0.75, big));
  const tone = 0.55 + stone * (0.5 + id * 1.1) * worn + chip * (id2 - 0.3) * 0.5;
  grey(o, tone * (0.8 + big * 0.42) * (1 - c * 0.7));
  o.r *= 1.02; o.b *= 0.97;
  o.h = 0.35 + stone * 0.4 + chip * 0.16 - c * 0.6 - ss(0.7, 0.85, N(u, v, 40, 40, s + 3)) * 0.18; o.rough = 0.88 - stone * 0.12;
};
const soil = (o, u, v, s, pebbles) => {
  const big = fbm(u, v, 4, s, 5), clod = fbm(u, v, 18, s + 8, 4), g = N(u, v, 190, 190, s + 3), c = cells(u, v, 34, s + 12, 1), peb = c[2] > 1 - pebbles ? ss(0.34, 0.2, c[0]) : 0, id = c[2];
  const k = 0.62 + big * 0.38 + (clod - 0.5) * 0.7 + (g - 0.5) * 0.3;
  col(o, 1.0 * k, 0.72 * k, 0.4 * k); into(o, 0.95, 0.82, 0.62, peb * (0.3 + id * 0.3));
  o.h = clod * 0.5 + big * 0.2 + g * 0.1 + peb * 0.28; o.rough = 0.95;
};
const concrete = (o, u, v, s, { stain = 0.5, holes = 0.5 } = {}) => {
  const big = fbm(u, v, 3, s, 5), mid = fbm(u, v, 14, s + 4, 4), g = N(u, v, 200, 200, s + 7), run = fbm(u, v, 16, s + 11, 3, 2), c = crack(u, v, 3, s + 15, 0.016), pin = ss(0.9, 0.96, N(u, v, 90, 90, s + 19)) * holes;
  const dark = ss(0.5, 0.75, big) * stain;
  grey(o, (0.9 + (mid - 0.5) * 0.34 + (g - 0.5) * 0.16 + (run - 0.5) * 0.18) * (1 - dark * 0.42) * (1 - c * 0.5) * (1 - pin * 0.4));
  into(o, o.r * 0.95, o.g, o.b * 0.88, dark);
  o.h = 0.55 + (mid - 0.5) * 0.22 + (g - 0.5) * 0.12 - c * 0.5 - pin * 0.4; o.rough = 0.86 - dark * 0.1;
};
const blades = (o, u, v, s, cover) => {
  // tufts: short strokes in many directions, the topmost one wins
  let best = 0, id = 0;
  for (let k = 0; k < 4; k++) {
    const a = k * 0.8 + 0.3, n = 26 + k * 5, lean = (N(u, v, 9, 9, s + k * 31) - 0.5) * 0.1, x = u + lean * Math.cos(a), y = v + lean * Math.sin(a);
    const w = N(k & 1 ? x : y, k & 1 ? y : x, 128, 14 + k * 3, s + k * 7), t = ss(0.55, 0.95, w) * (0.5 + N(u, v, n, n, s + 90 + k) * 0.6);
    if (t > best) { best = t; id = H(k, Math.floor(u * 40), s) * 0.5 + N(u, v, 60, 60, s + 2) * 0.5; }
  }
  const patch = ss(cover - 0.15, cover + 0.15, fbm(u, v, 5, s + 60, 4));
  soil(o, u, v, s + 200, 0.1);
  const g = best * (1 - patch * 0.75), k = 0.45 + g * 1.2, dry = ss(0.55, 0.9, id);
  into(o, mix(0.42, 0.95, dry) * k, mix(0.72, 0.85, dry) * k, mix(0.12, 0.3, dry) * k, ss(0.12, 0.4, g));
  o.h = o.h * 0.3 + g * 0.7; o.rough = 0.9;
};

/** name -> { mean, contrast (0..1 share of the recipe's own colour variation), relief (normal strength), make(o, u, v) } */
export const RECIPES = {
  painted_plaster_wall: { mean: [0.407, 0.366, 0.352], relief: 2.2, make: (o, u, v) => plaster(o, u, v, 11, { blotch: 0.1, cracks: 0.5 }) },
  grey_plaster_02: { mean: [0.274, 0.224, 0.155], relief: 2.6, make: (o, u, v) => { plaster(o, u, v, 23, { trowel: 0.34, grit: 0.45, blotch: 0.4, cracks: 0.9 }); o.b *= 0.97; } },
  damaged_plaster: { mean: [0.301, 0.232, 0.175], relief: 4, make: (o, u, v) => {
    plaster(o, u, v, 37, { trowel: 0.3, grit: 0.35, blotch: 0.35, cracks: 1 });
    // paint and skim coat have flaked off in scales, darker mortar underneath
    const f = fbm(u, v, 5, 91, 6), gone = ss(0.535, 0.56, f), lip = ss(0.5, 0.535, f) * (1 - gone), h = o.h, k = o.r;
    into(o, 0.5 * k, 0.42 * k, 0.34 * k, gone); into(o, 1.16, 1.15, 1.12, lip * 0.5);
    o.h = h * 0.6 + 0.35 * (1 - gone) + gone * N(u, v, 90, 90, 5) * 0.14; o.rough = mix(0.84, 0.97, gone);
  } },
  plaster_brick_01: { mean: [0.164, 0.138, 0.11], relief: 5, make: (o, u, v) => {
    brickwork(o, u, v, 41, 1.05);
    const f = fbm(u, v, 4, 77, 6), on = ss(0.5, 0.52, f), h = o.h, q = { h: 0, r: 0, g: 0, b: 0, rough: 0 };
    plaster(q, u, v, 52, { blotch: 0.4 });
    into(o, 0.62 * q.r, 0.59 * q.g, 0.53 * q.b, on); o.h = mix(h * 0.5, 0.62 + q.h * 0.25, on);
  } },
  brick_wall_001: { mean: [0.139, 0.076, 0.051], relief: 5, make: (o, u, v) => brickwork(o, u, v, 7, 1) },
  concrete_tile_facade: { mean: [0.038, 0.039, 0.046], relief: 2.5, make: (o, u, v) => {
    // small mosaic tiles, a few missing or replaced
    const n = 32, x = u * n, y = v * n, fx = x - Math.floor(x), fy = y - Math.floor(y), id = H(Math.floor(x), Math.floor(y), 5), e = ss(0.03, 0.1, Math.min(fx, 1 - fx, fy, 1 - fy)), big = fbm(u, v, 4, 31, 4), lost = id > 0.992 ? 1 : 0;
    grey(o, mix(0.55, 0.86 + id * 0.24, e) * (0.86 + big * 0.28) * (1 - lost * 0.4)); o.h = e * (0.7 + id * 0.1) * (1 - lost * 0.7); o.rough = mix(0.9, 0.4, e);
  } },
  brushed_concrete: { mean: [0.146, 0.127, 0.099], relief: 2.4, make: (o, u, v) => { concrete(o, u, v, 61, { stain: 0.25 }); const l = N(u, v, 5, 230, 8); grey(o, o.r * (0.93 + l * 0.14)); o.h += (l - 0.5) * 0.1; } },
  dirty_concrete: { mean: [0.254, 0.232, 0.191], relief: 3, make: (o, u, v) => { concrete(o, u, v, 71, { stain: 0.9 }); const moss = ss(0.58, 0.75, fbm(u, v, 6, 73, 5)); into(o, o.r * 0.6, o.g * 0.66, o.b * 0.5, moss * 0.5); } },
  concrete_floor_01: { mean: [0.192, 0.157, 0.107], relief: 3, make: (o, u, v) => { concrete(o, u, v, 83, { stain: 1, holes: 0.9 }); const c = cells(u, v, 60, 84, 1); if (c[2] > 0.7) { const k = ss(0.4, 0.25, c[0]); o.r += k * 0.25; o.g += k * 0.22; o.b += k * 0.2; o.h += k * 0.12; } } },
  gravel_concrete: { mean: [0.298, 0.233, 0.176], relief: 4, make: (o, u, v) => {
    const c = cells(u, v, 52, 95, 1), d = c[0], id = c[2], s = ss(0.52, 0.28, d), g = N(u, v, 180, 180, 3), k = mix(0.72 + g * 0.2, 0.75 + id * 0.6, s);
    col(o, k, k * mix(0.96, 0.88 + id * 0.1, s), k * mix(0.9, 0.78 + id * 0.16, s)); o.h = s * (0.5 + id * 0.3) + g * 0.08;
  } },
  corrugated_iron_02: { mean: [0.099, 0.098, 0.083], relief: 9, make: (o, u, v) => {
    // 26 waves to the sheet width, laps every half patch, rust creeping from the laps and the nail holes
    const w = 0.5 + 0.5 * Math.sin(u * 26 * Math.PI * 2), lap = v * 2 - Math.floor(v * 2), nail = H(Math.floor(u * 13), Math.floor(v * 4), 6) > 0.6 ? 1 : 0;
    const rust = ss(0.5, 0.7, fbm(u, v, 5, 17, 5, 3) + ss(0.12, 0, lap) * 0.2 + ss(0.96, 1, lap) * 0.16), run = fbm(u, v, 40, 27, 2, 2), dent = fbm(u, v, 3, 9, 3);
    grey(o, (0.8 + w * 0.24) * (0.88 + run * 0.24)); into(o, 0.85 * (0.5 + run * 0.6), 0.45 * (0.5 + run * 0.6), 0.22, rust * 0.75);
    if (lap < 0.012) grey(o, 0.35);
    const nx = u * 13 - Math.floor(u * 13) - 0.5, ny = (v * 4 - Math.floor(v * 4) - 0.5) * 3.2, nd = Math.sqrt(nx * nx + ny * ny); if (nail && nd < 0.1) into(o, 0.3, 0.2, 0.14, 1 - nd * 8);
    o.h = w * 0.6 + dent * 0.25 + (lap < 0.5 ? 0.04 : 0); o.rough = mix(0.45, 0.95, rust); o.metal = 0.25 * (1 - rust);
  } },
  clay_roof_tiles_02: { mean: [0.308, 0.086, 0.027], relief: 8, make: (o, u, v) => {
    const row = Math.floor(v * 7), x = u * 10 + (row & 1) * 0.5, fx = x - Math.floor(x), fy = v * 7 - row, id = H(wrap(Math.floor(x), 10), row, 3), g = fbm(u, v, 24, 4, 4), moss = ss(0.6, 0.8, fbm(u, v, 5, 5, 4));
    const k = (0.68 + id * 0.55) * (0.8 + g * 0.4) * mix(0.45, 1, ss(0, 0.16, fy));
    col(o, k, k * 0.28, k * 0.09); into(o, 0.28, 0.24, 0.1, moss * 0.45); o.h = Math.sin(fx * Math.PI) * 0.45 + (1 - fy) * 0.5; o.rough = 0.9;
  } },
  rubble: { mean: [0.359, 0.292, 0.25], relief: 8, make: (o, u, v) => {
    const c = cells(u, v, 9, 7, 1), d = c[0], gap = c[1], id = c[2], e = cells(u, v, 30, 19, 1), d2 = e[0], g2 = e[1], id2 = e[2], big = ss(0.03, 0.16, gap) * (id > 0.3 ? 1 : 0), small = ss(0.04, 0.2, g2), dust = N(u, v, 160, 160, 4), k = mix(0.4 + id2 * 0.5, 0.6 + id * 0.6, big) * (0.8 + dust * 0.4);
    if (id > 0.62 || (big < 0.5 && id2 > 0.6)) col(o, k * 1.1, k * 0.6, k * 0.42); else col(o, k, k * 0.95, k * 0.88);
    o.h = Math.max(big * (0.95 - d * 0.5), small * (0.45 - d2 * 0.3)) + dust * 0.04; const q = mix(0.35, 1, Math.max(big, small)); o.r *= q; o.g *= q; o.b *= q;
  } },
  bark_brown_02: { mean: [0.126, 0.104, 0.063], relief: 7, make: (o, u, v) => {
    const x = u + (fbm(u, v, 4, 3, 3) - 0.5) * 0.14, r = Math.abs(fbm(x, v, 14, 8, 4, 3) - 0.5) * 2, ridge = ss(0.03, 0.34, r), g = N(u, v, 120, 40, 4), cut = ss(0.1, 0, Math.abs(N(u, v, 10, 26, 12) - 0.5)) * 0.3;
    const k = mix(0.22, 1, ridge) * (0.7 + g * 0.5) * (1 - cut); col(o, k, k * 0.84, k * 0.55); o.h = ridge * 0.8 + g * 0.1 - cut * 0.4; o.rough = 0.95;
  } },
  concrete_pavers: { mean: [0.139, 0.115, 0.089], relief: 4.5, make: (o, u, v) => {
    // herringbone of 2:1 blocks, some sunk or chipped, sand and moss in the joints
    const n = 16, x = u * n, y = v * n, i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j, k = wrap(i - j, 4);
    let a, b, ci = i, cj = j;                                                          // a along the block (0..2), b across
    if (k === 0) { a = fx; b = fy; } else if (k === 1) { a = fx + 1; b = fy; ci = i - 1; } else if (k === 2) { a = fy + 1; b = fx; cj = j - 1; } else { a = fy; b = fx; }
    const id = H(wrap(ci, n), wrap(cj, n), k < 2 ? 5 : 6), wob = (N(u, v, 70, 70, 9) - 0.5) * 0.05, e = ss(0.035, 0.1, Math.min(a, 2 - a, b, 1 - b) + wob), g = N(u, v, 170, 170, 2), big = fbm(u, v, 4, 12, 4), moss = ss(0.55, 0.75, big);
    const t = (0.78 + id * 0.44) * (0.82 + g * 0.32) * (0.84 + big * 0.3);
    col(o, t, t * 0.84, t * 0.66); into(o, 0.34, mix(0.3, 0.36, moss), 0.2, (1 - e) * 0.9); into(o, 0.35, 0.36, 0.18, moss * 0.25);
    o.h = e * (0.62 + id * 0.22) + g * 0.06; o.rough = 0.9;
  } },
  asphalt_02: { mean: [0.108, 0.106, 0.095], relief: 4, make: (o, u, v) => asphalt(o, u, v, 5, 1) },
  asphalt_04: { mean: [0.24, 0.223, 0.211], relief: 3, make: (o, u, v) => asphalt(o, u, v, 29, 0.5) },
  park_dirt: { mean: [0.196, 0.132, 0.049], relief: 4, make: (o, u, v) => soil(o, u, v, 3, 0.25) },
  dirt_floor: { mean: [0.2, 0.14, 0.07], relief: 4, make: (o, u, v) => soil(o, u, v, 43, 0.5) },
  sparse_grass: { mean: [0.08, 0.048, 0.0125], relief: 5, make: (o, u, v) => blades(o, u, v, 13, 0.5) },
  leafy_grass: { mean: [0.316, 0.234, 0.104], relief: 6, make: (o, u, v) => blades(o, u, v, 57, 0.7) },
};

const enc = new Uint8Array(4097);
for (let i = 0; i <= 4096; i++) { const v = i / 4096; enc[i] = Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)); }

/** @returns {{ diff, nor, arm }} RGBA byte arrays of S x S, first row at v = 0 */
export function makeScan(name, S) {
  const R = RECIPES[name], n = S * S, h = new Float32Array(n), rgb = new Float32Array(n * 3), ro = new Uint8Array(n), me = new Uint8Array(n), o = { h: 0, r: 0, g: 0, b: 0, rough: 0.9, metal: 0 }, sum = [0, 0, 0];
  for (let y = 0, i = 0; y < S; y++) for (let x = 0; x < S; x++, i++) {
    o.metal = 0; o.rough = 0.9;
    R.make(o, x / S, y / S);
    h[i] = o.h; ro[i] = clamp(o.rough, 0, 1) * 255; me[i] = o.metal * 255;
    sum[0] += rgb[i * 3] = Math.max(0, o.r); sum[1] += rgb[i * 3 + 1] = Math.max(0, o.g); sum[2] += rgb[i * 3 + 2] = Math.max(0, o.b);
  }
  // occlusion: how far a point lies below its surroundings (two box blurs of the height)
  const blur = Float32Array.from(h), tmp = new Float32Array(n), r = Math.max(2, Math.round(S / 90)), w = 2 * r + 1;
  for (let y = 0; y < S; y++) { let a = 0; for (let k = -r; k <= r; k++) a += blur[y * S + wrap(k, S)]; for (let x = 0; x < S; x++) { tmp[y * S + x] = a / w; a += blur[y * S + wrap(x + r + 1, S)] - blur[y * S + wrap(x - r, S)]; } }
  for (let x = 0; x < S; x++) { let a = 0; for (let k = -r; k <= r; k++) a += tmp[wrap(k, S) * S + x]; for (let y = 0; y < S; y++) { blur[y * S + x] = a / w; a += tmp[wrap(y + r + 1, S) * S + x] - tmp[wrap(y - r, S) * S + x]; } }
  const diff = new Uint8Array(n * 4), nor = new Uint8Array(n * 4), arm = new Uint8Array(n * 4), gain = R.mean.map((m, c) => (m * n) / sum[c]), k = (R.relief * S) / 512;
  for (let y = 0, i = 0; y < S; y++) for (let x = 0; x < S; x++, i++) {
    const ao = clamp(1 - (blur[i] - h[i]) * 1.5, 0.25, 1), q = i * 4, shade = 0.55 + 0.45 * ao;
    for (let c = 0; c < 3; c++) diff[q + c] = enc[(clamp(rgb[i * 3 + c] * gain[c] * shade * 1.06, 0, 1) * 4096) | 0];
    const dx = (h[y * S + ((x + 1) % S)] - h[y * S + wrap(x - 1, S)]) * k, dy = (h[((y + 1) % S) * S + x] - h[wrap(y - 1, S) * S + x]) * k, l = 127.5 / Math.sqrt(dx * dx + dy * dy + 1);
    nor[q] = 127.5 - dx * l; nor[q + 1] = 127.5 - dy * l; nor[q + 2] = 127.5 + l;
    arm[q] = ao * 255; arm[q + 1] = ro[i]; arm[q + 2] = me[i];
    diff[q + 3] = nor[q + 3] = arm[q + 3] = 255;
  }
  return { diff, nor, arm };
}
