// Pedestrians: low-poly people who walk the pavements, gather at shops, stops and schools, go in and
// out of buildings, and react to rain, wind and flood water. Drawn as two instanced figures (limbs
// animated in the vertex shader near the view centre, a plain one further out), umbrellas and
// vendor carts: four draw calls, nothing casts a shadow.
//
// Public: list, stats { out, sheltering, stranded }, pick, setColor, hold, moveHeld, drop, reset, update.
// A person: { x, y, z, seg, s, state 'walk'|'shelter'|'stranded', speed, nerve, color (top), held, scale }
// plus act 'walk'|'run'|'wade'|'idle'|'shelter'|'inside'|'down'|'stranded' (finer than state),
// kind 0 man / 1 woman / 2 child, umb (umbrella open), away (indoors for the night or between trips).
import * as THREE from 'three/webgpu';
import { attribute, instancedBufferAttribute, varying, vec3, vec4, mat4, float, sin, cos, step, mix, floor, fract, smoothstep } from 'three/tsl';
import { weatherDim, wuvLocal } from './lib/surface.js';

const TAU = Math.PI * 2;
const NEAR_R = 140, FAR_R = 700;          // animated figures / simple figures around city.focus (m)
const NEAR_ALT = 520, FAR_ALT = 900;      // camera heights above which those are switched off
const WALK = 0, GO = 1, IDLE = 2, IN = 3, DOWN = 4, STUCK = 5;     // p.m: what the body is doing
const WEATHER = 1, HOME = 2, TRIP = 3;                             // p.why: reason for heading indoors
// colour regions of a figure (per-vertex), filled from per-person colours in the shader
const SKIN = 0, TOP = 1, BOT = 2, HAIR = 3, SHOE = 4, SKIRT = 5, SASH = 6, SLEEVE = 7, LOWER = 8;
const HIP = 0.86, SHOULDER = 1.38, WAIST = 0.98;

// share of the population outdoors by local hour (rush hours full, night nearly empty), and school children
const DAY = [0, 0.05, 4.5, 0.04, 5.5, 0.14, 6.5, 0.45, 7.5, 1, 9.5, 1, 11, 0.7, 13, 0.85, 15, 0.7, 17, 1, 19.5, 0.95, 21, 0.5, 22.5, 0.18, 24, 0.05];
const SCHOOL = [0, 0, 6.5, 0, 7, 1, 8.4, 1, 8.9, 0.06, 11.8, 0.06, 12.4, 0.9, 16.5, 0.9, 17.5, 0.35, 19, 0.1, 20, 0, 24, 0];
function table(t, h) {
  for (let i = 2; i < t.length; i += 2) if (h <= t[i]) return t[i - 1] + (t[i + 1] - t[i - 1]) * ((h - t[i - 2]) / (t[i] - t[i - 2] || 1));
  return t[t.length - 1];
}

// ---- clothes ---------------------------------------------------------------------------------

const SOUTH_ASIA = new Set(['BGD', 'IND', 'PAK', 'LKA', 'NPL', 'BTN', 'MDV']);
const ROBES = new Set(['SAU', 'ARE', 'QAT', 'KWT', 'OMN', 'BHR', 'YEM', 'IRN', 'IRQ', 'AFG', 'EGY', 'JOR', 'SYR', 'LBY', 'DZA', 'MAR', 'TUN', 'SDN']);
const VEIL = { BGD: 0.16, PAK: 0.3, IND: 0.05, MDV: 0.3, LKA: 0.03, NPL: 0.01, BTN: 0 };

const SHIRT = [0xf2f2ee, 0xdfe8f2, 0xa9c4e4, 0xe9dfc8, 0xd8d8d8, 0x2c3e66, 0x7a2f2f, 0x4f6b46, 0x1e1e22, 0x2f7f86, 0xe7c9cf, 0xd9b44a];
const TROUSER = [0x1c1c20, 0x23304a, 0x3a3a40, 0x4a3a2c, 0x8a7a5c, 0x5a5f68, 0x2a3a5a];
const LUNGI = [0x3d5f96, 0x2f6e5a, 0x7a3040, 0x56708a, 0xcfd3d6, 0x4b4f7a, 0x8a5a2a];
const PANJABI = [0xf4f1e8, 0xe8e0c8, 0xcfe0ee, 0xd9c9e6, 0x23232a, 0x6a2330, 0x2f5a46, 0xe2c79a];
const BRIGHT = [0xd4213d, 0xe84a8a, 0xb5179e, 0xf28c28, 0xf2c431, 0x2e9e5b, 0x16a3a0, 0x7b3fb5, 0x2456c7, 0xe2577a, 0x9c1f2e, 0xf06e3c, 0x4fb7d9, 0x8bc34a];
const SARI = [...BRIGHT, 0xf3efe2, 0x7a1830, 0x1f4a36, 0x243a7a, 0xc9a227];
const DARKROBE = [0x121214, 0x121214, 0x121214, 0x1b2238, 0x3a2a22, 0x4a4a50, 0x4a1c28];
const SCARF = [0xe7dcc8, 0xd9a0b0, 0x7fb3c8, 0xb23a48, 0x2f5a46, 0xf0f0ea, 0x6a4c93];
const TOPS = [0xf0f0f0, 0x2b2b30, 0x55595f, 0x24344f, 0x5a6b4a, 0x7a2a33, 0x4a6f9a, 0xcbbd9d, 0xc79a2e, 0xb83232, 0x8fa8c0, 0xd98a9a, 0x3f7f77];
const BOTTOMS = [0x2a3a5c, 0x34466e, 0x1f1f23, 0x47474d, 0x8a7a60, 0x5c5244, 0x6f7b8c];
const DRESS = [0xb83a4b, 0x2f5f8a, 0x1f1f23, 0xe0c060, 0x4c8a6a, 0xd9a0b0, 0xf0ede6, 0x6a4c93];
const UNIFORMS = [[0xf4f4f0, 0x1f2c4a], [0xbcd6ee, 0x1f2c4a], [0xf4f4f0, 0x1f4a36], [0xf4f4f0, 0x6a2330]];
const SKINS = {
  sa: [0x8d5b3c, 0xa56b46, 0x7a4a2e, 0xb98058, 0x6b4028, 0x9a6442],
  me: [0xc9956b, 0xb98058, 0xa56b46, 0xd9a47e],
  af: [0x5a3a26, 0x4a2e1e, 0x6b4430, 0x3c2518, 0x7a4f36],
  ea: [0xe3b48c, 0xd6a37a, 0xc9956b, 0xedc4a0],
  w: [0xe6b998, 0xd9a47e, 0xc68c64, 0xa9714b, 0x7a4a2e, 0xf0c8a8],
};
const HAIR_DARK = [0x16120f, 0x1c1612, 0x120f0d];
const HAIR_MIXED = [0x1c1612, 0x3a2a1c, 0x5a4028, 0x8a6a3c, 0xc9a560, 0x7a3a22, 0x16120f];
const UMBRELLA = [0x141416, 0x141416, 0x141416, 0x1f2f5a, 0x2456c7, 0xb83232, 0x2e7d4f, 0x6a2a7a, 0xe0b23c];
const UMBRELLA_GAY = [0xe86a9a, 0x4fa3d9, 0xf2a03c, 0x9a5fd0, 0x3fae7a];

const pick = (a) => a[(Math.random() * a.length) | 0];
const shade = (hex) => new THREE.Color(hex).offsetHSL((Math.random() - 0.5) * 0.02, 0, (Math.random() - 0.5) * 0.07);
const rgb = (hex) => { const c = new THREE.Color(hex); return [c.r, c.g, c.b]; };
// a linear colour in one float (8 bits a channel, gamma 2 so dark cloth keeps its tone); see unpack() in the shader
const q8 = (v) => Math.round(Math.sqrt(Math.min(1, Math.max(0, v))) * 255);
const pack = (c) => q8(c.r) + q8(c.g) * 256 + q8(c.b) * 65536;

function regionOf(iso, lat, lon) {
  if (SOUTH_ASIA.has(iso) || (!iso && lat > 5 && lat < 37 && lon > 60 && lon < 97.5)) return 'sa';
  if (ROBES.has(iso)) return 'me';
  if (lat > -36 && lat < 16 && lon > -19 && lon < 52) return 'af';
  if (lat > -11 && lat < 54 && lon > 97.5 && lon < 150) return 'ea';
  return 'w';
}

/** Who this is and what they wear. R = { region, veil, robe, men, uni, skins, hairs }. */
function dress(p, R) {
  const rnd = Math.random, sa = R.region === 'sa', me = R.region === 'me', af = R.region === 'af';
  const r = rnd(), s = rnd(), t = rnd();
  const kind = r < 0.09 ? 2 : r < 0.09 + 0.91 * R.men ? 0 : 1;
  let top, bot, skirt = 0, skirtTop = 0, sleeve = rnd() < 0.5 ? 1 : 0, sash = 0, cover = 0, school = false;
  if (kind === 2) {
    const girl = rnd() < 0.5;
    school = rnd() < (sa ? 0.65 : 0.45);
    if (school) {                                            // uniform: one or two colours for the whole town
      top = R.uni[0]; bot = R.uni[1]; sleeve = 0;
      if (girl && (sa || t < 0.5)) { skirt = 0.5; skirtTop = sa ? 1 : 0; sash = sa ? 1 : 0; }
    } else {
      top = pick(BRIGHT); bot = pick(sa ? TROUSER : BOTTOMS);
      if (girl && t < 0.5) { skirt = 0.5; skirtTop = 1; }
    }
  } else if (kind === 0) {
    if (sa) {
      if (s < 0.5) { top = pick(SHIRT); bot = pick(TROUSER); }                                     // shirt and trousers
      else if (s < 0.73) { top = t < 0.3 ? 0xf0f0ea : pick(SHIRT); bot = pick(LUNGI); skirt = 0.9; sleeve = t > 0.7 ? 1 : 0; }   // lungi
      else if (s < 0.93) { top = pick(PANJABI); bot = t < 0.7 ? 0xefeade : top; skirt = 0.52; skirtTop = 1; sleeve = 1; if (rnd() < 0.45) cover = 0xf2f1ea; }   // panjabi, pajama, cap
      else { top = pick(BRIGHT); bot = 0x2a3a5c; sleeve = 0; }                                    // t-shirt and jeans
    } else if (me && s < R.robe) { top = t < 0.8 ? 0xf3f0e6 : pick(PANJABI); bot = top; skirt = 0.96; skirtTop = 1; sleeve = 1; if (rnd() < 0.6) cover = rnd() < 0.6 ? 0xf5f3ee : 0xb8433f; }
    else { top = pick(af && s < 0.4 ? BRIGHT : TOPS); bot = pick(BOTTOMS); }
  } else if (s < R.veil) {                                                                         // burqa / abaya
    top = pick(DARKROBE); bot = top; skirt = 1; skirtTop = 1; sleeve = 1; cover = t < 0.75 ? top : pick(SCARF);
  } else if (sa) {
    if (t < 0.5) { top = pick(BRIGHT); bot = rnd() < 0.45 ? 0xf0ece0 : pick(BRIGHT); skirt = 0.52; skirtTop = 1; sash = 1; sleeve = rnd() < 0.7 ? 1 : 0; if (rnd() < 0.35) cover = bot; }   // salwar kameez + orna
    else if (t < 0.86) { bot = pick(SARI); top = rnd() < 0.55 ? bot : pick(BRIGHT); skirt = 0.97; sash = 1; sleeve = 0; if (rnd() < 0.25) cover = bot; }   // sari
    else { top = pick(BRIGHT); bot = rnd() < 0.6 ? 0x2a3a5c : pick(TROUSER); skirt = 0.3; skirtTop = 1; }
  } else {
    if (t < 0.24) { top = pick(DRESS); bot = rnd() < 0.5 ? -1 : 0x202024; skirt = 0.5; skirtTop = 1; }   // dress (bare legs or tights)
    else if (t < 0.34) { top = pick(TOPS); bot = pick(DRESS); skirt = 0.5; }
    else { top = pick(af && t < 0.6 ? BRIGHT : TOPS); bot = pick(BOTTOMS); }
    if (me && rnd() < 0.5) cover = pick(SCARF);
  }
  const grey = kind !== 2 && rnd() < 0.1;
  p.kind = kind; p.school = school;
  p.skin = shade(pick(R.skins));
  p.color = shade(top);                                        // the top / main garment (public: setColor)
  p.bot = bot < 0 ? p.skin.clone() : shade(bot);
  p.hair = cover ? shade(cover) : grey ? new THREE.Color(0x8d8a86) : shade(pick(R.hairs));
  p.skirt = skirt; p.flags = skirtTop + 2 * sleeve + 4 * sash;
  p.onePiece = skirt > 0.8 && !skirtTop;                       // sari / lungi: the wrap is the garment people see
  p.gait = skirt > 0.8 ? 0.45 : skirt > 0.4 ? 0.75 : 1;        // long wraps allow short steps only
  p.scale = (kind === 2 ? 0.6 + rnd() * 0.22 : (kind === 0 ? 0.96 : 0.89) + rnd() * 0.11) * (sa ? 0.97 : 1);
  p.build = (kind === 0 ? 0.92 : 0.86) + rnd() * 0.28;
  p.speed = ((kind === 2 ? 1.0 : 1.15) + rnd() * 0.5) * (grey ? 0.8 : 1);
  p.stride = 4.4 / p.scale;                                    // walk-cycle radians per metre
  p.nerve = 16 + rnd() * 12;                                   // wind (m/s) that sends them indoors
  p.rainTol = rnd() < 0.85 ? 32 + rnd() * 22 : 1e9;            // rain (mm/h) that does; a few never mind
  p.hasUmb = rnd() < (kind === 2 ? 0.3 : sa ? 0.55 : 0.45);
  const u = rnd();
  p.umbStyle = u < 0.62 ? 0 : u < 0.82 ? 2 : 1;                // plain, two-tone, rainbow
  p.umbCol = new THREE.Color(p.umbStyle === 2 ? pick(UMBRELLA_GAY) : pick(UMBRELLA));
}

// ---- geometry --------------------------------------------------------------------------------

/** Small mesh builder: position, normal and one extra per-vertex attribute of `extra` floats. */
function builder(extra) {
  const pos = [], nrm = [], ext = [], idx = [];
  let ox = 0, oy = 0, oz = 0, ax = 1, az = 0;                  // placement: origin, and where local +x points
  const g = {
    place(x, y, z, dx = 1, dz = 0) { ox = x; oy = y; oz = z; ax = dx; az = dz; },
    count: () => pos.length / 3,
    v(x, y, z, nx, ny, nz, P) {
      const l = Math.hypot(nx, ny, nz) || 1;
      pos.push(ox + x * ax - z * az, oy + y, oz + x * az + z * ax);
      nrm.push((nx * ax - nz * az) / l, ny / l, (nx * az + nz * ax) / l);
      for (let i = 0; i < extra; i++) ext.push(P[i]);
      return pos.length / 3 - 1;
    },
    tri(a, b, c) { idx.push(a, b, c); },
    /** Open tube between two elliptical rings, lower ring first (y0 < y1). */
    tube(n, cx, y0, rx0, rz0, y1, rx1, rz1, P, rot = 0, ny = 0, cz = 0) {
      const base = pos.length / 3, rxn = Math.max(rx0, rx1), rzn = Math.max(rz0, rz1), m = Math.max(rxn, rzn) || 1;
      for (let k = 0; k < n; k++) {
        const a = rot + (k / n) * TAU, c = Math.cos(a), s = Math.sin(a);
        g.v(cx + c * rx0, y0, cz + s * rz0, (c * rzn) / m, ny, (s * rxn) / m, P);
        g.v(cx + c * rx1, y1, cz + s * rz1, (c * rzn) / m, ny, (s * rxn) / m, P);
      }
      for (let k = 0; k < n; k++) { const i = base + k * 2, j = base + ((k + 1) % n) * 2; idx.push(i, i + 1, j, j, i + 1, j + 1); }
    },
    /** Flat polygon with its own corners, wound so that it faces `out`. */
    face(pts, P, out) {
      const [a, b, c] = pts;
      let nx = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]);
      let ny = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
      let nz = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      const flip = nx * out[0] + ny * out[1] + nz * out[2] < 0;
      if (flip) { nx = -nx; ny = -ny; nz = -nz; }
      const base = pos.length / 3;
      for (const p of pts) g.v(p[0], p[1], p[2], nx, ny, nz, P);
      for (let k = 1; k + 1 < pts.length; k++) { if (flip) idx.push(base, base + k + 1, base + k); else idx.push(base, base + k, base + k + 1); }
    },
    /** Flat lid on a ring like the ones tube() makes. */
    cap(n, cx, y, rx, rz, P, rot = 0, cz = 0) {
      const pts = [];
      for (let k = 0; k < n; k++) { const a = rot + (k / n) * TAU; pts.push([cx + Math.cos(a) * rx, y, cz + Math.sin(a) * rz]); }
      g.face(pts, P, [0, 1, 0]);
    },
    /** Box without a bottom; `yf` lowers its top edge at the +z end (a shoe). */
    box(x0, y0, z0, x1, y1, z1, P, yf = y1) {
      g.face([[x0, y1, z0], [x0, yf, z1], [x1, yf, z1], [x1, y1, z0]], P, [0, 1, 0]);
      g.face([[x0, y0, z0], [x0, y0, z1], [x0, yf, z1], [x0, y1, z0]], P, [-1, 0, 0]);
      g.face([[x1, y0, z0], [x1, y0, z1], [x1, yf, z1], [x1, y1, z0]], P, [1, 0, 0]);
      g.face([[x0, y0, z1], [x1, y0, z1], [x1, yf, z1], [x0, yf, z1]], P, [0, 0, 1]);
      g.face([[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]], P, [0, 0, -1]);
    },
    geometry(name) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
      geo.setAttribute(name, new THREE.Float32BufferAttribute(ext, extra));
      geo.setIndex(idx);
      return geo;
    },
  };
  return g;
}

/**
 * The animated figure, 1.72 m tall, facing +z, feet at the origin (about 160 triangles).
 * aPart = (colour region, pivot height, swing sign, 0 body / 1 leg / 2 arm). The skirt and the sash
 * are always in the mesh and collapse to nothing for people who do not wear them.
 */
function figureGeometry() {
  const g = builder(4);
  for (const sx of [1, -1]) {
    const x = 0.092 * sx;
    g.tube(4, x, 0.07, 0.07, 0.075, 0.9, 0.105, 0.11, [BOT, HIP, sx, 1], Math.PI / 4);            // leg
    g.box(x - 0.05, 0, -0.07, x + 0.05, 0.08, 0.17, [SHOE, HIP, sx, 1], 0.04);                    // shoe
    const ax = 0.245 * sx, A = [TOP, SHOULDER, -sx, 2];                                           // arms swing against the legs
    g.tube(3, ax, 1.1, 0.05, 0.05, 1.42, 0.058, 0.058, A, 0.5);
    g.cap(3, ax, 1.42, 0.058, 0.058, A, 0.5);
    g.tube(3, ax, 0.86, 0.04, 0.04, 1.1, 0.05, 0.05, [SLEEVE, SHOULDER, -sx, 2], 0.5);
    g.tube(3, ax, 0.78, 0.018, 0.018, 0.86, 0.042, 0.042, [SKIN, SHOULDER, -sx, 2], 0.5);         // hand
  }
  const T = [TOP, 0, 0, 0];
  g.tube(6, 0, 0.8, 0.17, 0.105, 1.28, 0.2, 0.115, T);
  g.tube(6, 0, 1.28, 0.2, 0.115, 1.43, 0.19, 0.1, T);
  g.tube(6, 0, 1.43, 0.19, 0.1, 1.49, 0.06, 0.06, T, 0, 0.8);                                     // shoulders up to the collar
  // head: hair on top and behind, face in front
  const ico0 = new THREE.IcosahedronGeometry(0.118, 0), ico = ico0.index ? ico0.toNonIndexed() : ico0, ip = ico.attributes.position;
  for (let f = 0; f + 2 < ip.count; f += 3) {
    const cy = (ip.getY(f) + ip.getY(f + 1) + ip.getY(f + 2)) / 3, cz = (ip.getZ(f) + ip.getZ(f + 1) + ip.getZ(f + 2)) / 3;
    const P = [cy > 0.03 || cz < -0.02 ? HAIR : SKIN, 0, 0, 0], base = g.count();
    for (let k = 0; k < 3; k++) { const x = ip.getX(f + k), y = ip.getY(f + k), z = ip.getZ(f + k); g.v(x, 1.6 + y * 1.12, z + 0.01, x, y, z, P); }
    g.tri(base, base + 1, base + 2);
  }
  // skirt / tunic / wrap: scaled towards the waist by the wearer's skirt length
  const K = [SKIRT, WAIST, 0, 0];
  g.tube(6, 0, 0.55, 0.2, 0.2, WAIST, 0.19, 0.125, K);
  g.tube(6, 0, 0.1, 0.215, 0.27, 0.55, 0.2, 0.2, K);
  // orna / sari end: across the chest, over one shoulder and down the back
  const S = [SASH, 1.3, 0, 0];
  g.face([[0.2, 1.41, 0.135], [0.08, 1.47, 0.135], [-0.2, 1.02, 0.155], [-0.12, 0.9, 0.155]], S, [0, 0, 1]);
  g.face([[0.2, 1.41, 0.135], [0.08, 1.47, 0.135], [0.08, 1.47, -0.13], [0.2, 1.41, -0.13]], S, [0, 1, 0]);
  g.face([[0.2, 1.41, -0.13], [0.08, 1.47, -0.13], [0.06, 0.72, -0.16], [0.2, 0.72, -0.16]], S, [0, 0, -1]);
  return g.geometry('aPart');
}

/** The distant figure: a tapered body in two colours with a head (under 30 triangles). */
function farGeometry() {
  const g = builder(4);
  g.tube(3, 0, 0.03, 0.1, 0.085, 0.86, 0.18, 0.13, [LOWER, 0, 0, 0], Math.PI / 2);
  g.tube(4, 0, 0.86, 0.24, 0.16, 1.46, 0.27, 0.15, [TOP, 0, 0, 0], Math.PI / 4);
  g.cap(4, 0, 1.46, 0.27, 0.15, [TOP, 0, 0, 0], Math.PI / 4);
  g.tube(3, 0, 1.46, 0.03, 0.03, 1.61, 0.125, 0.125, [SKIN, 0, 0, 0], Math.PI / 2);
  g.tube(3, 0, 1.61, 0.125, 0.125, 1.74, 0.02, 0.02, [HAIR, 0, 0, 0], Math.PI / 2, 0.9);
  return g.geometry('aPart');
}

/** Eight panels (aPart.x = panel number) and a shaft (-1), held a little in front of the left shoulder. */
function umbrellaGeometry() {
  const g = builder(4), R = 0.64, cx = 0.16, cz = 0.1;
  for (let k = 0; k < 8; k++) {
    const a0 = (k / 8) * TAU, a1 = ((k + 1) / 8) * TAU;
    g.face([[cx, 2.15, cz], [cx + Math.cos(a0) * R, 1.94, cz + Math.sin(a0) * R], [cx + Math.cos(a1) * R, 1.94, cz + Math.sin(a1) * R]], [k, 0, 0, 0], [0, 1, 0]);
  }
  g.tube(3, cx, 1.05, 0.012, 0.012, 2.13, 0.012, 0.012, [-1, 0, 0, 0], 0, 0, cz);
  return g.geometry('aPart');
}

const WOOD = rgb(0x6b4a2e), DARK = rgb(0x1d1b19), BASKET = rgb(0xa98a55);
const GOODS = [0xe8892b, 0x5fa83a, 0xd9c23a, 0xc0392b, 0xe6dfc8, 0x8a5a2a, 0x7fbf6a, 0xb23a7a].map(rgb);
const TARP = [0x2456c7, 0xc0392b, 0xe0b23c, 0x2e7d4f, 0xf0f0ea, 0xe86a2a].map(rgb);

/** A street vendor's stall, long side along (dx, dz): 0 = cart under a tarp, 1 = open cart, 2 = two baskets. */
function addCart(g, x, y, z, dx, dz, kind) {
  g.place(x, y, z, dx, dz);
  if (kind === 2) {
    for (const bx of [-0.36, 0.36]) {
      g.tube(6, bx, 0, 0.25, 0.25, 0.22, 0.32, 0.32, BASKET);
      g.cap(6, bx, 0.2, 0.3, 0.3, pick(GOODS));
    }
  } else {
    g.box(-0.7, 0.5, -0.38, 0.7, 0.68, 0.38, WOOD);
    g.box(-0.28, 0, 0.4, 0.28, 0.56, 0.45, DARK);
    g.box(-0.28, 0, -0.45, 0.28, 0.56, -0.4, DARK);
    for (let k = 0; k < 3; k++) g.box(-0.63 + k * 0.44, 0.68, -0.3, -0.25 + k * 0.44, 0.8 + Math.random() * 0.12, 0.3, pick(GOODS));
    if (kind === 0) {
      g.box(-0.7, 0.68, -0.02, -0.66, 1.82, 0.02, DARK);
      g.box(0.66, 0.68, -0.02, 0.7, 1.82, 0.02, DARK);
      g.box(-0.92, 1.82, -0.62, 0.92, 1.88, 0.62, pick(TARP));
    }
  }
  g.place(0, 0, 0);
}

// ---- materials -------------------------------------------------------------------------------

/**
 * Lit material for the figures. colAttr = packed top, bottom, skin, hair colours;
 * styAttr = (skirt length 0..1, skirtIsTop + 2 longSleeve + 4 sash, brightness, wet line height);
 * animAttr (near figure only) = (walk phase, swing amplitude in radians, arms raised 0..1, -),
 * matrixAttr = the instance matrices of the mesh that wears it (needed with animAttr).
 */
function figureMaterial(city, colAttr, styAttr, animAttr, matrixAttr) {
  const mat = new THREE.MeshLambertNodeMaterial();
  const P0 = attribute('position', 'vec3');
  const part = attribute('aPart', 'vec4');
  const col = instancedBufferAttribute(colAttr, 'vec4');
  const sty = instancedBufferAttribute(styAttr, 'vec4');
  const is = (k) => step(part.x.sub(k).abs(), float(0.5));           // 1 on vertices of colour region k
  const sash = step(float(3.5), sty.y), f1 = sty.y.sub(sash.mul(4.0));
  const sleeve = step(float(1.5), f1), skirtTop = f1.sub(sleeve.mul(2.0));

  if (animAttr) {
    const anim = instancedBufferAttribute(animAttr, 'vec4');
    // garments nobody wears shrink into the body; a short skirt is the long one pulled up to the waist
    const worn = mix(float(1.0), step(float(0.01), sty.x), is(SKIRT)).mul(mix(float(1.0), sash, is(SASH)));
    const len = mix(float(1.0), sty.x, is(SKIRT)).mul(mix(float(1.0), sash, is(SASH)));
    const x = P0.x.mul(worn), z = P0.z.mul(worn);
    const y = P0.y.sub(part.y).mul(len).add(part.y);
    // legs and arms swing about the hip / shoulder; raised arms wave slowly
    const leg = step(part.w.sub(1.0).abs(), float(0.5)), arm = step(part.w.sub(2.0).abs(), float(0.5));
    const swing = sin(anim.x).mul(anim.y).mul(part.z);
    const up = sin(anim.x.add(part.z.mul(1.3))).mul(0.25).add(2.7);
    const ang = leg.mul(swing).add(arm.mul(mix(swing.mul(0.8), up, anim.z)));
    const c = cos(ang), s = sin(ang), dy = y.sub(part.y);
    // positionNode replaces the already instanced position, so the pose has to go through the instance matrix here
    const column = (k) => instancedBufferAttribute(new THREE.InterleavedBufferAttribute(matrixAttr, 4, k * 4), 'vec4');
    mat.positionNode = mat4(column(0), column(1), column(2), column(3)).mul(vec4(x, part.y.add(dy.mul(c)).add(z.mul(s)), z.mul(c).sub(dy.mul(s)), 1.0)).xyz;
  }

  const unpack = (v) => {
    const b = floor(v.div(65536.0)), rest = v.sub(b.mul(65536.0)), g = floor(rest.div(256.0)), r = rest.sub(g.mul(256.0));
    const c = vec3(r, g, b).div(255.0);
    return c.mul(c);
  };
  const top = unpack(col.x), bot = unpack(col.y), skin = unpack(col.z), hair = unpack(col.w);
  const skirtCol = mix(bot, top, skirtTop);
  const base = skin.mul(is(SKIN)).add(top.mul(is(TOP))).add(bot.mul(is(BOT))).add(hair.mul(is(HAIR)))
    .add(vec3(0.05, 0.045, 0.04).mul(is(SHOE))).add(skirtCol.mul(is(SKIRT))).add(bot.mul(is(SASH)))
    .add(mix(skin, top, sleeve).mul(is(SLEEVE))).add(mix(bot, skirtCol, step(float(0.7), sty.x)).mul(is(LOWER)));
  // cloth below the water line is soaked dark; brightness follows the cloud shadow at the person's feet
  const soaked = smoothstep(sty.w.sub(0.3), sty.w.add(0.1), P0.y).oneMinus();
  // worked out per vertex: the packed colours must not be interpolated before they are unpacked
  const vCol = varying(base.mul(soaked.mul(0.45).oneMinus()).mul(sty.z));
  mat.colorNode = vCol;
  mat.emissiveNode = vCol.mul(city.uNight).mul(0.1);                 // a little street light so the night is not empty
  return mat;
}

function umbrellaMaterial(umbAttr) {
  const mat = new THREE.MeshLambertNodeMaterial({ side: THREE.DoubleSide });
  const u = instancedBufferAttribute(umbAttr, 'vec4');               // colour, style (0 plain, 1 rainbow, 2 two-tone)
  const panel = attribute('aPart', 'vec4').x;
  const rainbow = cos(vec3(0.0, 2.094, 4.189).add(panel.mul(0.785))).mul(0.5).add(0.5);
  const twoTone = mix(u.xyz, vec3(0.92, 0.92, 0.9), step(float(0.5), fract(panel.mul(0.5))));
  const canopy = mix(mix(u.xyz, rainbow, step(u.w.sub(1.0).abs(), float(0.5))), twoTone, step(u.w.sub(2.0).abs(), float(0.5)));
  mat.colorNode = varying(mix(vec3(0.1, 0.1, 0.1), canopy, step(float(-0.5), panel)));
  return mat;
}

// ---- helpers ---------------------------------------------------------------------------------

/** Sideways distance from the road centre line to where people walk. */
const walkOff = (seg) => seg.walk?.off ?? (seg.car ? seg.width / 2 + 1.1 : 0.5);
/** Height of the walking surface above the terrain on one side of a street (+1 right, -1 left). */
function walkH(seg, side) {
  const w = seg.walk;
  if (!w || !(w.h > 0) || (side > 0 ? w.right : w.left) === false) return 0;
  return (seg.lift ?? 0) + w.h;
}
const walkable = (s) => s.rank <= 4 && s.len > 2;
const byD2 = (a, b) => a.d2 - b.d2;

function poiKind(p) {
  const k = `${p.cls || ''} ${p.sub || ''}`;
  if (/bus|railway|station|tram|ferry/.test(k)) return 'queue';
  if (/school|college|kindergarten|university/.test(k)) return 'school';
  if (/place_of_worship/.test(k)) return 'worship';
  if (/restaurant|fast_food|cafe|bar|beer|pub|food_court|ice_cream/.test(k)) return 'food';
  if (/shop|store|grocery|market|mall|bakery|butcher|clothing|alcohol|laundry|pharmacy|hairdresser|convenience/.test(k)) return 'shop';
  if (/hospital|clinic|bank|post|town_hall|cinema|theatre|library|stadium|park|playground|attraction|museum|pitch|garden/.test(k)) return 'civic';
  return null;
}

export class People {
  constructor(city) {
    this.city = city;
    this.roads = city.roads;
    const q = city.app.quality.tier;
    this.capacity = q === 'low' ? 600 : q === 'medium' ? 1200 : q === 'high' ? 2200 : 3500;
    this.nearCap = q === 'low' ? 240 : q === 'medium' ? 450 : q === 'high' ? 700 : 900;
    this.umbCap = q === 'low' ? 300 : q === 'medium' ? 500 : 900;
    this.list = [];
    this.spots = [];                      // places where people stand: { x, z, head, seg, s, side, type, role, school, dwell, taken }
    this.stats = { out: 0, sheltering: 0, stranded: 0 };
    this.outFrac = 1; this.schoolFrac = 0; this.kidFrac = 1;
    this._near = []; this._far = [];      // people on the GPU; the array index is the instance slot
    this._P = { x: 0, z: 0, dx: 1, dz: 0 };
    this._wv = { x: 0, z: 0 };
    this._w = { x: 0, z: 0 };
    this._bl = [];
    this._frame = 0; this._envT = 0; this._partT = 0; this._fx = 0; this._fz = 0;
    this._high = true; this._dirty = false; this._dead = false; this._umbN = 0;

    const country = city.app.borders?.countryAt?.(city.lat, city.lon);
    const iso = country?.iso3 || '';
    const region = regionOf(iso, city.lat, city.lon);
    this.R = {
      region, veil: VEIL[iso] ?? (region === 'sa' ? 0.08 : region === 'me' ? 0.45 : 0.01), robe: 0.3,
      men: region === 'sa' || region === 'me' ? 0.62 : 0.5, uni: pick(UNIFORMS),
      skins: SKINS[region], hairs: region === 'w' ? HAIR_MIXED : HAIR_DARK,
    };

    this._buildGPU();
    this._indexStreets();
    if (!this.segs.length) return;
    this._buildSpots();
    this._schedule();

    for (let i = 0; i < this.capacity; i++) {
      const p = {
        id: i, seg: this.segs[0], s: 0, dir: 1, side: 1, x: 0, y: 0, z: 0, state: 'shelter', act: 'inside', held: false,
        m: IN, why: HOME, away: true, then: WALK, spot: null, wall: false, gx: 0, gz: 0, rx: 0, rz: 0,
        wait: Math.random() * 6, trip: 0, calm: false, run: false, hurry: false, umb: false, vf: 1,
        phase: Math.random() * TAU, head: 0, th: 0, sw: 0, ra: 0, ln: 0, rn: 0, lean: 0, lx: 0, lz: 1, fx: 1, fz: 0,
        jit: (Math.random() - 0.5) * 0.44, lat: 0, bl: 0, blLen: 1, ox: 0, oz: 0,
        rank: Math.random(), depth: 0, wet: -1, dim: 1, rt: 0, downT: 0, wallT: 0,
        tt: 0, tn: Math.random() * 0.5, lod: 0, d2: 0, c0: 0, c1: 0, c2: 0, c3: 0,
      };
      dress(p, this.R);
      this._pack(p);
      this.list.push(p);
    }
    this._populate();
    city.on?.('reset', () => this.reset());
  }

  // ---- setup -------------------------------------------------------------------------------

  _buildGPU() {
    const city = this.city, NC = this.nearCap, FC = this.capacity, UC = this.umbCap;
    const inst = (arr) => new THREE.InstancedBufferAttribute(arr, 4);
    const mesh = (geo, mat, n) => {
      const m = new THREE.InstancedMesh(geo, mat, n);
      m.frustumCulled = false;
      m.count = 0;
      m.visible = false;
      city.group.add(m);
      return m;
    };
    this.nCol = new Float32Array(NC * 4); this.nSty = new Float32Array(NC * 4); this.nAnim = new Float32Array(NC * 4);
    this.nColA = inst(this.nCol); this.nStyA = inst(this.nSty); this.nAnimA = inst(this.nAnim);
    const poses = new THREE.InstancedBufferAttribute(new Float32Array(NC * 16), 16);
    this.nearMesh = mesh(figureGeometry(), figureMaterial(city, this.nColA, this.nStyA, this.nAnimA, poses), NC);
    this.nearMesh.instanceMatrix = poses;
    this.fCol = new Float32Array(FC * 4); this.fSty = new Float32Array(FC * 4);
    this.fColA = inst(this.fCol); this.fStyA = inst(this.fSty);
    this.farMesh = mesh(farGeometry(), figureMaterial(city, this.fColA, this.fStyA, null), FC);
    this.uCol = new Float32Array(UC * 4);
    this.uColA = inst(this.uCol);
    this.umbMesh = mesh(umbrellaGeometry(), umbrellaMaterial(this.uColA), UC);
    this.cartMesh = null;
  }

  /** Streets people use, how busy each is, and a cumulative table for weighted random picks. */
  _indexStreets() {
    const city = this.city, B = city.buildings, tmp = this._bl;
    const segs = this.segs = this.roads.segs.filter((s) => s.len > 6 && s.rank <= 4);
    const n = segs.length;
    this.segMx = new Float32Array(n); this.segMz = new Float32Array(n);
    this.segBusy = new Uint8Array(n);       // buildings around the middle of the street
    this.cum = new Float64Array(n);
    let total = 0;
    for (let i = 0; i < n; i++) {
      const s = segs[i], mid = this.roads.pointOnSeg(s, s.len / 2, this._P);
      this.segMx[i] = mid.x; this.segMz[i] = mid.z;
      tmp.length = 0;
      const nb = B?.near ? (B.near(mid.x, mid.z, 45, tmp) || tmp).length : 4;
      this.segBusy[i] = Math.min(255, nb);
      // quiet streets and footpaths are the most popular, and people are where the buildings are
      total += s.len * (s.rank <= 1 ? 1.4 : s.rank <= 3 ? 1 : 0.7) * (0.3 + Math.min(1, nb / 6));
      this.cum[i] = total;
    }
    this.total = total;
    tmp.length = 0;
  }

  _randomSeg() {
    const c = this.cum, r = Math.random() * this.total;
    let lo = 0, hi = c.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (c[mid] < r) lo = mid + 1; else hi = mid; }
    return lo;
  }

  /** Standing places from the map's points of interest (plus tea-stall style ones), and the vendors' carts. */
  _buildSpots() {
    const city = this.city, roads = this.roads, B = city.buildings, P = this._P;
    const spots = this.spots, sa = this.R.region === 'sa';
    const maxSpots = Math.round(this.capacity * 0.45), maxCarts = 80;
    const g = builder(3), used = new Map();
    let carts = 0;
    const schools = [];
    const rint = (a, b) => a + ((Math.random() * (b - a + 1)) | 0);

    // a group of `n` standing next to (seg, s) on one side: 0 chatting, 1 queue, 2 vendor + customers, 3 school children
    const group = (seg, s, side, type, n, school = false) => {
      if (spots.length + n > maxSpots || (type === 2 && carts >= maxCarts) || !walkable(seg)) return;
      s = Math.min(seg.len, Math.max(0, s));
      const key = (side > 0 ? 100000 : 0) + Math.round(s / 5);
      let set = used.get(seg);
      if (!set) used.set(seg, set = new Set());
      if (set.has(key)) return;
      roads.pointOnSeg(seg, s, P);
      const ax = P.dx, az = P.dz, nx = -P.dz * side, nz = P.dx * side, px = P.x, pz = P.z;   // along the street; from the road towards the houses
      const off = walkOff(seg), wh = walkH(seg, side);
      // in the frontage between footpath and buildings when there is room, otherwise on the inner edge of the footpath
      let d = off + 1.5, tight = false;
      if (!seg.car) d = off + 1.3;
      else if (B?.at?.(px + nx * d, pz + nz * d) || B?.at?.(px + nx * (d + 0.9), pz + nz * (d + 0.9))) { d = off + 0.5; tight = true; }
      const cx = px + nx * d, cz = pz + nz * d;
      if (!city.inside(cx, cz, 15) || B?.at?.(cx, cz)) return;
      set.add(key);
      const put = (la, ln, head, dwell, role = 0) => {
        spots.push({
          x: cx + ax * la + nx * ln, z: cz + az * la + nz * ln, h: d + ln <= off + 1 ? wh : 0, head,
          seg, s: Math.min(seg.len, Math.max(0, s + la)), side, type, role, school, dwell, taken: null,
        });
      };
      const toRoad = Math.atan2(-nx, -nz), toHouses = Math.atan2(nx, nz);
      if (type === 1) {                    // a line along the kerb, everybody looking out for the bus
        for (let k = 0; k < n; k++) put((k - (n - 1) / 2) * 0.72, off - 0.5 - d + (Math.random() - 0.5) * 0.15, toRoad + (Math.random() - 0.5) * 0.5, 90);
      } else if (type === 2) {             // the vendor behind (or beside) the cart, customers in front of it
        const r = Math.random();
        addCart(g, cx, city.heightAt(cx, cz) + (tight ? wh : 0), cz, ax, az, r < 0.45 ? 0 : r < 0.75 ? 1 : 2);
        carts++;
        if (tight) put(1.1, 0, Math.atan2(-ax, -az), 900, 1); else put(0, 0.65, toRoad, 900, 1);
        for (let k = 1; k < n; k++) put((k - n / 2) * 0.62, -0.72, toHouses + (Math.random() - 0.5) * 0.4, 70);
      } else {                             // a knot of people facing each other
        const a0 = Math.random() * TAU;
        for (let k = 0; k < n; k++) {
          const a = a0 + (k / n) * TAU + (Math.random() - 0.5) * 0.5, la = Math.cos(a) * (0.4 + n * 0.06), ln = Math.sin(a) * 0.36;
          put(la, ln, Math.atan2(-(ax * la + nx * ln), -(az * la + nz * ln)), type === 3 ? 150 : 110);
        }
      }
    };

    const pois = (city.osm?.pois || []).slice();
    for (let i = pois.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0, t = pois[i]; pois[i] = pois[j]; pois[j] = t; }
    for (const poi of pois) {
      const kind = poiKind(poi);
      if (!kind) continue;
      if (kind === 'school') schools.push(poi);
      const hit = roads.nearest?.(poi.x, poi.z, 55);
      if (!hit) continue;
      const seg = hit.seg, s = hit.s, side = hit.side >= 0 ? 1 : -1, r = Math.random();
      if (kind === 'queue') group(seg, s, side, 1, rint(3, 7));
      else if (kind === 'school') { for (let k = -1; k <= 1; k++) group(seg, s + k * 6, side, 3, rint(3, 5), true); }
      else if (kind === 'shop') { if (r < (sa ? 0.45 : 0.12)) group(seg, s, side, 2, rint(1, 3)); else if (r < 0.85) group(seg, s, side, 0, rint(2, 4)); }
      else if (kind === 'food') group(seg, s, side, 0, rint(2, 5));
      else if (kind === 'worship') { group(seg, s, side, 0, rint(3, 5)); if (r < 0.35) group(seg, s + 6, side, 2, 2); }
      else group(seg, s, side, r < 0.5 ? 1 : 0, rint(2, 4));
    }
    // streets without mapped shops still have a tea stall, a fruit cart, neighbours talking
    const want = Math.round(this.capacity * 0.28);
    for (let tries = 0; spots.length < want && tries < want * 3; tries++) {
      const i = this._randomSeg(), seg = this.segs[i];
      if (seg.len < 14 || this.segBusy[i] < 2) continue;
      group(seg, 5 + Math.random() * (seg.len - 10), Math.random() < 0.5 ? 1 : -1, Math.random() < (sa ? 0.35 : 0.1) ? 2 : 0, rint(2, 4));
    }

    // children keep to the streets around their school
    if (schools.length) {
      this.schoolSeg = new Uint8Array(this.segs.length);
      for (let i = 0; i < this.segs.length; i++) for (const sc of schools) if ((sc.x - this.segMx[i]) ** 2 + (sc.z - this.segMz[i]) ** 2 < 230 * 230) { this.schoolSeg[i] = 1; break; }
    }

    if (carts) {
      const mat = new THREE.MeshLambertNodeMaterial({ side: THREE.DoubleSide });
      mat.colorNode = attribute('color', 'vec3').mul(weatherDim(city, wuvLocal(city)));
      this.cartMesh = new THREE.Mesh(g.geometry('color'), mat);
      this.cartMesh.frustumCulled = false;
      city.group.add(this.cartMesh);
    }
    this.carts = carts;
  }

  _pack(p) { p.c0 = pack(p.color); p.c1 = pack(p.bot); p.c2 = pack(p.skin); p.c3 = pack(p.hair); }

  // ---- who is out, and where ----------------------------------------------------------------

  _schedule() {
    const h = this.city.hour ?? 12;
    this.outFrac = table(DAY, h);
    this.schoolFrac = table(SCHOOL, h);
    this.kidFrac = h > 6.5 && h < 20.5 ? this.outFrac : 0;
  }

  _wants(p) {
    const f = p.school ? this.schoolFrac : p.kind === 2 ? this.kidFrac : this.outFrac;
    return p.rank < f + (p.m === IN ? 0 : 0.04);
  }

  /** How strongly a spot attracts people: the crowd gathers where the camera looks. */
  _pull(x, z) {
    if (this._high) return 1;
    const f = this.city.focus, d = Math.hypot(x - f.x, z - f.z);
    return d < 160 ? 1 : d < 350 ? 1 - (d - 160) * 0.00395 : d < FAR_R ? 0.25 - (d - 350) * 0.00054 : 0.03;
  }

  _visible(x, z) {
    if (this._high) return false;
    const f = this.city.focus;
    return (x - f.x) ** 2 + (z - f.z) ** 2 < FAR_R * FAR_R;
  }

  _pickSeg(p) {
    let i = 0;
    for (let k = 0; k < 10; k++) {
      i = this._randomSeg();
      if (p.school && this.schoolSeg && !this.schoolSeg[i] && k < 6) continue;
      if (Math.random() < this._pull(this.segMx[i], this.segMz[i])) break;
    }
    return i;
  }

  _freeSpot(p) {
    const S = this.spots, n = S.length;
    for (let k = 0; k < 8 && n; k++) {
      const s = S[(Math.random() * n) | 0];
      if (s.taken || s.school !== p.school || (s.role === 1 && p.kind === 2)) continue;
      if (Math.random() < this._pull(s.x, s.z)) return s;
    }
    return null;
  }

  _leaveSpot(p) { if (p.spot) { if (p.spot.taken === p) p.spot.taken = null; p.spot = null; } }

  /** Everybody takes their place for the current hour at once (start, reset). */
  _populate() {
    for (const p of this.list) {
      p.held = false; p.wet = -1; p.depth = 0; p.lean = 0;
      if (this._wants(p)) this._spawn(p, true);
      else { this._leaveSpot(p); p.why = HOME; this._enter(p); }
    }
  }

  /** The view moved far away: people who are out of sight turn up around the new view centre. */
  _migrate() {
    const f = this.city.focus;
    for (const p of this.list) {
      if (p.held || p.m === IN || p.m === DOWN || p.m === STUCK) continue;
      if ((p.x - f.x) ** 2 + (p.z - f.z) ** 2 < 300 * 300) continue;
      if (this._wants(p)) this._spawn(p, true);
      else { this._leaveSpot(p); p.why = HOME; this._enter(p); }
    }
  }

  /**
   * Start a new outing: a walk along a street or a stay at a standing place. In view, the person
   * steps out of the nearest building; out of view (or `instant`) they are simply put there.
   */
  _spawn(p, instant) {
    const city = this.city, P = this._P;
    this._leaveSpot(p);
    p.state = 'walk'; p.away = false; p.why = 0; p.run = false; p.hurry = false; p.umb = false; p.bl = 0; p.vf = 1;
    let x, z, h, spot = null;
    if (Math.random() < (p.school ? 0.55 : 0.3)) spot = this._freeSpot(p);
    if (spot) {
      p.seg = spot.seg; p.s = spot.s; p.side = spot.side;
      x = spot.x; z = spot.z; h = spot.h; p.th = spot.head;
      p.trip = spot.dwell * (0.5 + Math.random());
    } else {
      const seg = this.segs[this._pickSeg(p)];
      p.seg = seg; p.s = Math.random() * seg.len; p.dir = Math.random() < 0.5 ? 1 : -1; p.side = Math.random() < 0.5 ? 1 : -1;
      p.lat = p.jit + 0.3 * p.dir * p.side;
      this.roads.pointOnSeg(seg, p.s, P);
      const off = (walkOff(seg) + p.lat) * p.side;
      x = P.x - P.dz * off; z = P.z + P.dx * off; h = walkH(seg, p.side);
      p.th = Math.atan2(P.dx * p.dir, P.dz * p.dir);
      p.trip = 50 + Math.random() * 200;
    }
    if (!instant && this._visible(x, z)) {
      const w = this._wall(x, z, 40);
      if (w) {
        if (spot) { spot.taken = p; p.spot = spot; }
        p.x = w.x; p.z = w.z; p.y = city.heightAt(w.x, w.z) + 0.02;
        p.gx = x; p.gz = z; p.then = spot ? IDLE : WALK; p.m = GO; p.act = 'walk';
        p.head = p.th = Math.atan2(x - w.x, z - w.z);
        return;
      }
      const f = city.focus;
      if ((x - f.x) ** 2 + (z - f.z) ** 2 < (NEAR_R * 1.4) ** 2) {       // would pop up in plain sight: try again shortly
        p.why = HOME; this._enter(p); p.wait = 2 + Math.random() * 4;
        return;
      }
    }
    if (spot) { spot.taken = p; p.spot = spot; }
    p.x = x; p.z = z; p.y = city.heightAt(x, z) + h + 0.02;
    p.head = p.th;
    p.m = spot ? IDLE : WALK; p.act = spot ? 'idle' : 'walk';
  }

  /** Nearest point on a wall of a standing building within about R metres (the returned object is reused). */
  _wall(x, z, R) {
    const B = this.city.buildings;
    if (!B?.near) return null;
    const tmp = this._bl;
    tmp.length = 0;
    const list = B.near(x, z, R, tmp) || tmp;
    let best = Infinity, bx = 0, bz = 0;
    for (let k = 0; k < list.length; k++) {
      const b = list[k], r = b.ring;
      if (!r || b.state === 'destroyed' || b.state === 'collapsing') continue;
      for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
        const ax = r[j], az = r[j + 1], ex = r[i] - ax, ez = r[i + 1] - az;
        let t = ((x - ax) * ex + (z - az) * ez) / (ex * ex + ez * ez || 1);
        t = t < 0.1 ? 0.1 : t > 0.9 ? 0.9 : t;                              // doors are not at the very corner
        const px = ax + ex * t, pz = az + ez * t, d = (px - x) ** 2 + (pz - z) ** 2;
        if (d < best) { best = d; bx = px; bz = pz; }
      }
    }
    tmp.length = 0;
    if (best === Infinity) return null;
    const w = this._w, d = Math.sqrt(best) || 1;
    w.x = bx + ((x - bx) / d) * 0.3; w.z = bz + ((z - bz) / d) * 0.3;         // stop just outside the wall
    return w;
  }

  /** Head for the nearest building and go in (run if it is the weather). */
  _shelter(p, why) {
    const now = this.city.time;
    if (why !== WEATHER) this._leaveSpot(p);
    p.why = why;
    p.run = why === WEATHER;
    if (why === WEATHER) p.state = 'shelter';
    p.rx = p.x; p.rz = p.z;
    if (!p.lod) { p.wall = false; this._enter(p); return; }               // nobody is watching: skip the walk
    const w = this._wall(p.x, p.z, 55);
    if (w) { p.wall = true; p.gx = w.x; p.gz = w.z; p.then = IN; p.m = GO; return; }
    // nothing to hide in around here: keep going along the street and look again in a moment
    p.wallT = now + 3 + Math.random() * 3;
    if (why === WEATHER) { if (p.m !== WALK) { this._leaveSpot(p); p.m = WALK; this._rejoin(p); } }
    else { p.why = 0; p.trip = 30 + Math.random() * 60; }
  }

  _enter(p) {
    p.m = IN; p.state = 'shelter'; p.act = 'inside'; p.away = p.why !== WEATHER;
    p.umb = false; p.calm = false; p.run = false; p.hurry = false; p.lean = 0;
    p.wait = p.why === WEATHER ? 10 + Math.random() * 25 : p.why === TRIP ? 3 + Math.random() * 15 : 5 + Math.random() * 10;
  }

  /** Come back out of the building they sheltered in, and return to the pavement or their standing place. */
  _emerge(p) {
    const city = this.city, spot = p.spot;
    p.state = 'walk'; p.away = false; p.why = 0; p.run = false; p.vf = 1;
    const tx = spot ? spot.x : p.rx, tz = spot ? spot.z : p.rz;
    const seen = this._visible(tx, tz);
    if (seen && !p.wall) {                                       // went in unseen: find them a door to come out of
      const w = this._wall(tx, tz, 40);
      if (w) { p.x = w.x; p.z = w.z; p.wall = true; }
    }
    if (seen && p.wall) {
      p.gx = tx; p.gz = tz; p.then = spot ? IDLE : WALK; p.m = GO; p.act = 'walk';
      p.head = p.th = Math.atan2(tx - p.x, tz - p.z);
      p.y = city.heightAt(p.x, p.z) + 0.02;
      return;
    }
    p.x = tx; p.z = tz;
    if (spot) { p.m = IDLE; p.act = 'idle'; p.head = p.th = spot.head; p.y = city.heightAt(tx, tz) + spot.h + 0.02; }
    else { p.m = WALK; p.act = 'walk'; this._rejoin(p); p.y = city.heightAt(tx, tz) + 0.02; }
  }

  /** Back on their feet after being knocked down or stuck in deep water. */
  _recover(p, scared) {
    p.state = 'walk'; p.vf = 1;
    if (scared) { this._shelter(p, WEATHER); if (p.m === GO || p.m === IN) return; }
    if (p.spot) { p.gx = p.spot.x; p.gz = p.spot.z; p.then = IDLE; p.m = GO; }
    else { p.m = WALK; this._rejoin(p); }
  }

  /** Take up the walk along p.seg again from wherever the person stands; they drift back to their line. */
  _rejoin(p) {
    const P = this._P, seg = p.seg;
    p.s = Math.min(seg.len, Math.max(0, p.s));
    p.lat = p.jit + 0.3 * p.dir * p.side;
    this.roads.pointOnSeg(seg, p.s, P);
    const off = (walkOff(seg) + p.lat) * p.side;
    p.ox = p.x - (P.x - P.dz * off); p.oz = p.z - (P.z + P.dx * off);
    const d = Math.hypot(p.ox, p.oz);
    p.bl = d > 0.05 ? 1 : 0; p.blLen = Math.max(1.5, d * 1.3);
  }

  // ---- behaviour (each person about twice a second) --------------------------------------------

  /** Still too rough to come out? */
  _rough(p) {
    const city = this.city, wx = city.weather;
    if ((wx?.rainAt?.(p.x, p.z) || 0) > p.rt * 0.5) return true;
    if (wx?.windAt) { const w = wx.windAt(p.x, p.z, this._wv); if (Math.hypot(w.x, w.z) > p.nerve * 0.7) return true; }
    return (city.water?.depthAt?.(p.x, p.z) || 0) > 0.25;
  }

  _think(p, el) {
    const city = this.city, wx = city.weather, now = city.time;
    if (p.phase > 628.3185) p.phase -= 628.3185;
    if (p.m === IN) {
      if ((p.wait -= el) > 0) return;
      if (p.why === WEATHER) {
        if (this._rough(p)) { p.calm = false; p.wait = 8 + Math.random() * 16; }
        else if (!p.calm) { p.calm = true; p.wait = 15 + Math.random() * 60; }      // wait a while after it eases
        else this._emerge(p);
      } else if (this._wants(p)) this._spawn(p, false);
      else p.wait = 4 + Math.random() * 8;
      return;
    }

    const x = p.x, z = p.z;
    const rain = wx?.rainAt?.(x, z) || 0;
    let wsp = 0, wdx = 0, wdz = 0;
    if (wx?.windAt) { const w = wx.windAt(x, z, this._wv); wsp = Math.hypot(w.x, w.z); if (wsp > 0.01) { wdx = w.x / wsp; wdz = w.z / wsp; } }
    const depth = city.water?.depthAt?.(x, z) || 0;
    p.depth = depth;

    // looks: cloud shadow, and trouser legs that stay dark for a while after wading
    const cell = wx?._cell && wx.shadow ? wx._cell(x, z) : -1;
    p.dim = cell >= 0 ? 1 - 0.5 * Math.min(1, wx.shadow[cell] || 0) : 1;
    if (depth > 0.05) p.wet = Math.max(p.wet, depth / p.scale + 0.15);
    else if (p.wet > -0.5) { p.wet -= el * 0.004; if (p.wet < 0.03) p.wet = -1; }

    // lean into the wind
    p.lean = wsp > 7 ? Math.min(0.42, (wsp - 7) / 45) : 0;
    if (wsp > 7) { p.lx = -wdx; p.lz = -wdz; }

    // violent wind throws people to the ground; they stay down until it eases
    if (p.m === DOWN) {
      if (wsp < 22 && (p.downT -= el) <= 0) this._recover(p, wsp > p.nerve * 0.8 || rain > p.rainTol);
      return;
    }
    if (wsp > 35 && Math.random() < (wsp - 33) * 0.15) {
      p.m = DOWN; p.state = 'stranded'; p.act = 'down'; p.umb = false; p.run = false;
      p.fx = wdx; p.fz = wdz; p.downT = 5 + Math.random() * 10;
      p.y = city.heightAt(x, z) + 0.12;
      return;
    }

    // deep water: stop and signal for help until it drops
    const deep = 0.85 * p.scale;
    if (p.m === STUCK) {
      if (depth < deep * 0.65) this._recover(p, false);
      return;
    }
    if (depth > deep) {
      this._leaveSpot(p);
      p.m = STUCK; p.state = 'stranded'; p.act = 'stranded'; p.umb = false; p.run = false;
      p.y = city.heightAt(x, z) + 0.02;
      return;
    }

    // heavy rain or strong wind: run for cover (people standing about give up much sooner than walkers)
    const tol = p.m === IDLE && !p.umb ? Math.min(p.rainTol, 6) : p.rainTol;
    const scared = wsp > p.nerve || rain > tol;
    if (p.m === GO && p.then === IN) { if (scared) p.run = true; }
    else if (scared) {
      if (p.state !== 'shelter' || now >= p.wallT) { p.rt = rain > tol ? tol : p.rainTol; this._shelter(p, WEATHER); }
      if (p.m === IN) return;
    } else if (p.state === 'shelter') { p.state = 'walk'; p.run = false; }

    // umbrellas go up in the rain and come down in a gale; without one, hurry
    if (p.hasUmb) {
      if (rain > 3 && wsp < 13) p.umb = true;
      else if (p.umb && (rain < 0.8 || wsp > 15) && Math.random() < 0.5) p.umb = false;
    }
    p.hurry = rain > 3 && !p.umb;

    if (depth > 0.25) {
      // knee-deep: leave the spot and wade towards the drier end of the street
      if (p.m === IDLE) { this._leaveSpot(p); p.m = WALK; this._rejoin(p); p.trip = 40 + Math.random() * 80; }
      if (p.m === WALK) {
        const s = p.seg, water = city.water, da = water.depthAt(s.a.x, s.a.z), db = water.depthAt(s.b.x, s.b.z);
        if (Math.abs(da - db) > 0.03 && (db < da ? 1 : -1) !== p.dir) { p.dir = -p.dir; this._rejoin(p); }
      }
    } else if (p.state === 'walk' && (p.m === WALK || p.m === IDLE)) {
      // the ordinary day: go home when it is late, finish the chat, arrive somewhere, start again
      if (!this._wants(p)) { if (now >= p.wallT) this._shelter(p, HOME); }
      else if ((p.trip -= el) <= 0) {
        if (p.m === IDLE) { this._leaveSpot(p); p.m = WALK; this._rejoin(p); p.trip = 40 + Math.random() * 160; }
        else if (!p.lod) this._spawn(p, false);
        else if (now >= p.wallT) this._shelter(p, TRIP);
      } else if (!p.lod && Math.random() < 0.04) this._spawn(p, false);       // out of sight: drift to where the camera looks
      if (p.m === IN) return;
    }

    let vf = p.run ? 2.5 : p.hurry ? 1.45 : 1;
    if (depth > 0.06) vf *= Math.max(0.2, 0.7 - depth * 1.5);                  // ankle-deep is slow, knee-deep very slow
    if (wsp > 8) vf *= 1 - 0.35 * Math.min(1, (wsp - 8) / 25);
    p.vf = vf;
    p.act = p.m === IDLE ? 'idle' : p.state === 'shelter' ? 'shelter' : depth > 0.06 ? 'wade' : vf > 1.2 ? 'run' : 'walk';
  }

  // ---- movement --------------------------------------------------------------------------------

  _walk(p, h) {
    const ds = p.speed * p.vf * h;
    p.s += p.dir * ds;
    p.phase += ds * p.stride;
    if (p.s > p.seg.len || p.s < 0) this._corner(p);
    const P = this._P, seg = p.seg;
    this.roads.pointOnSeg(seg, p.s, P);
    const off = (walkOff(seg) + p.lat) * p.side;
    let x = P.x - P.dz * off, z = P.z + P.dx * off, hx = P.dx * p.dir, hz = P.dz * p.dir;
    if (p.bl > 0) {
      // crossing a corner / coming back to the line: the old offset fades out over a few steps
      p.bl = Math.max(0, p.bl - ds / p.blLen);
      const k = p.bl * p.bl * (3 - 2 * p.bl);
      x += p.ox * k; z += p.oz * k;
      const mx = x - p.x, mz = z - p.z;
      if (mx * mx + mz * mz > 1e-6) { hx = mx; hz = mz; }
    }
    p.x = x; p.z = z;
    p.y = this.city.heightAt(x, z) + walkH(seg, p.side) + 0.02;
    p.th = Math.atan2(hx, hz);
  }

  /** At the end of a street: pick the next one (the drier one in a flood), or turn back. */
  _corner(p) {
    const seg = p.seg, fwd = p.s > seg.len, node = fwd ? seg.b : seg.a, over = fwd ? p.s - seg.len : -p.s;
    const segs = node.segs, water = p.depth > 0.25 ? this.city.water : null;
    let next = null, n = 0, best = Infinity;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s === seg || !walkable(s)) continue;
      if (water?.depthAt) {
        const far = s.a === node ? s.b : s.a, d = water.depthAt(far.x, far.z);
        if (d < best) { best = d; next = s; }
      } else if (Math.random() * ++n < 1) next = s;
    }
    if (next && water?.depthAt) { const back = fwd ? seg.a : seg.b; if (water.depthAt(back.x, back.z) < best) next = null; }
    if (!next) {
      p.dir = -p.dir; p.s = Math.min(seg.len, Math.max(0, fwd ? seg.len - over : over));
      this._rejoin(p);
      return;
    }
    p.seg = next; p.dir = next.a === node ? 1 : -1;
    p.s = p.dir > 0 ? Math.min(over, next.len) : Math.max(0, next.len - over);
    // stay on the nearer pavement most of the time
    const P = this._P;
    this.roads.pointOnSeg(next, p.s, P);
    const o = walkOff(next), o1 = o + p.jit + 0.3 * p.dir, o2 = -(o + p.jit - 0.3 * p.dir);
    const x1 = P.x - P.dz * o1, z1 = P.z + P.dx * o1, x2 = P.x - P.dz * o2, z2 = P.z + P.dx * o2;
    let side = (x1 - p.x) ** 2 + (z1 - p.z) ** 2 <= (x2 - p.x) ** 2 + (z2 - p.z) ** 2 ? 1 : -1;
    if (Math.random() < 0.1) side = -side;
    p.side = side; p.lat = p.jit + 0.3 * p.dir * side;
    p.ox = p.x - (side > 0 ? x1 : x2); p.oz = p.z - (side > 0 ? z1 : z2);
    p.blLen = Math.max(1.5, Math.hypot(p.ox, p.oz) * 1.3); p.bl = 1;
  }

  /** Straight across open ground to (gx, gz): to a door, out of one, or to a standing place. */
  _go(p, h) {
    const dx = p.gx - p.x, dz = p.gz - p.z, d = Math.hypot(dx, dz), ds = p.speed * p.vf * h;
    if (d > ds + 0.3) {
      p.x += (dx / d) * ds; p.z += (dz / d) * ds;
      p.y = this.city.heightAt(p.x, p.z) + 0.02;
      p.phase += ds * p.stride;
      p.th = Math.atan2(dx, dz);
      return;
    }
    p.x = p.gx; p.z = p.gz;
    if (p.then === IN) this._enter(p);
    else if (p.then === IDLE && p.spot) {
      p.m = IDLE; p.act = 'idle'; p.th = p.spot.head;
      p.y = this.city.heightAt(p.x, p.z) + p.spot.h + 0.02;
    } else { p.m = WALK; this._rejoin(p); }
  }

  // ---- per frame ---------------------------------------------------------------------------------

  update(dt, simDt) {
    if (this._dead || !this.list.length) return;
    try {
      this._update(dt, simDt);
    } catch (e) {
      // a broken crowd must not take the rest of the city down with it
      this._dead = true;
      this.nearMesh.visible = this.farMesh.visible = this.umbMesh.visible = false;
      console.error('people: update failed, pedestrians switched off', e);
    }
  }

  _update(dt, simDt) {
    const city = this.city, frame = ++this._frame;
    if ((this._envT -= dt) <= 0) { this._envT = 1; this._schedule(); }
    if ((this._partT -= dt) <= 0) { this._partT = 0.33; this._partition(); }

    if (simDt > 0) {
      const list = this.list, n = list.length, now = city.time;
      const every = 0.4 * Math.max(1, simDt / Math.max(dt, 1e-4));           // think about twice a real second at any speed
      for (let i = 0; i < n; i++) {
        const p = list[i];
        if (p.held) continue;
        if (now >= p.tn) { this._think(p, now - p.tt); p.tt = now; p.tn = now + every * (1 + Math.random() * 0.5); }
        const m = p.m;
        if (m === IN) continue;
        // full rate near the view centre, half rate further out, an eighth out of sight
        let h = simDt;
        if (p.lod === 0) { if ((i + frame) & 7) continue; h *= 8; } else if (p.lod === 1) { if ((i + frame) & 1) continue; h *= 2; }
        if (m === WALK) this._walk(p, h);
        else if (m === GO) this._go(p, h);
        else p.phase += h * (m === STUCK ? 5 : m === IDLE ? 0.9 : 0);
      }
    }
    this._write(dt);
  }

  /** Decide who is drawn with which figure (a few times a second) and refresh the head counts. */
  _partition() {
    const city = this.city, f = city.focus, alt = city.camAlt ?? 0;
    const high = alt > FAR_ALT;
    // coming down from the overview, or a jump to another part of town: bring the crowd along
    const jumped = (f.x - this._fx) ** 2 + (f.z - this._fz) ** 2 > 200 * 200;
    const arrive = !high && (this._high || jumped);
    this._high = high; this._fx = f.x; this._fz = f.z;
    if (arrive) this._migrate();

    const near = this._near, far = this._far;
    near.length = 0; far.length = 0;
    const nearOn = !high && alt <= NEAR_ALT;
    const nr2 = NEAR_R * NEAR_R, nr2b = (NEAR_R + 20) * (NEAR_R + 20), fr2 = FAR_R * FAR_R;
    let out = 0, sheltering = 0, stranded = 0;
    for (const p of this.list) {
      const m = p.m;
      if (m === IN) {
        if (!p.away) sheltering++;
        if (!p.held) { p.lod = 0; continue; }
      } else {
        out++;
        if (m === DOWN || m === STUCK) stranded++; else if (p.state === 'shelter') sheltering++;
      }
      const dx = p.x - f.x, dz = p.z - f.z, d2 = dx * dx + dz * dz;
      p.d2 = p.held ? 0 : d2;
      if (high) p.lod = 0;
      else if (nearOn && (p.held || d2 < (p.lod === 2 ? nr2b : nr2))) near.push(p);
      else if (p.held || d2 < fr2) far.push(p);
      else p.lod = 0;
    }
    if (near.length > this.nearCap) { near.sort(byD2); while (near.length > this.nearCap) far.push(near.pop()); }
    for (let i = 0; i < near.length; i++) near[i].lod = 2;
    for (let i = 0; i < far.length; i++) far[i].lod = 1;
    const st = this.stats;
    st.out = out; st.sheltering = sheltering; st.stranded = stranded;
    this._looks();
    if (this.cartMesh) this.cartMesh.visible = !high;
  }

  /** Per-person colours and style of everybody on the GPU. */
  _looks() {
    const put = (list, col, sty, colA, styA) => {
      const n = list.length;
      for (let i = 0; i < n; i++) {
        const p = list[i], o = i * 4;
        col[o] = p.c0; col[o + 1] = p.c1; col[o + 2] = p.c2; col[o + 3] = p.c3;
        sty[o] = p.skirt; sty[o + 1] = p.flags; sty[o + 2] = p.dim; sty[o + 3] = p.wet;
      }
      if (!n) return;
      colA.clearUpdateRanges(); colA.addUpdateRange(0, n * 4); colA.needsUpdate = true;
      styA.clearUpdateRanges(); styA.addUpdateRange(0, n * 4); styA.needsUpdate = true;
    };
    put(this._near, this.nCol, this.nSty, this.nColA, this.nStyA);
    put(this._far, this.fCol, this.fSty, this.fColA, this.fStyA);
    this._dirty = false;
  }

  /** Instance matrices, animation state and umbrellas for this frame. */
  _write(dt) {
    if (this._dirty) this._looks();
    const near = this._near, far = this._far;
    const na = this.nearMesh.instanceMatrix.array, fa = this.farMesh.instanceMatrix.array, an = this.nAnim;
    const ua = this.umbMesh.instanceMatrix.array, uc = this.uCol, ucap = this.umbCap;
    const kh = Math.min(1, dt * 9), kp = Math.min(1, dt * 5);
    let nu = 0;

    for (let i = 0; i < near.length; i++) {
      const p = near[i], o = i * 16, m = p.m;
      if (m === IN && !p.held) { na.fill(0, o, o + 16); continue; }
      const moving = m === WALK || m === GO, v = p.speed * p.vf;
      // heading, stride and pose ease towards what the simulation wants
      let dh = p.th - p.head;
      if (dh > Math.PI) dh -= TAU; else if (dh < -Math.PI) dh += TAU;
      p.head += dh * kh;
      let sw = moving ? Math.min(0.95, 0.16 + 0.27 * v) * p.gait : m === DOWN ? 0.3 : 0.06;
      let raise = m === STUCK ? 1 : m === DOWN ? 0.55 : 0, lean = p.lean, fwd = moving ? (p.vf > 1.8 ? 0.2 : p.vf > 1.2 ? 0.08 : 0) : 0;
      let y = p.y, sc = p.scale;
      if (p.held) { sw = 0.3; raise = 1; lean = 0; fwd = 0; y += 2.5; sc *= 1.4; }
      p.sw += (sw - p.sw) * kp; p.ra += (raise - p.ra) * kp; p.ln += (lean - p.ln) * kp; p.rn += (fwd - p.rn) * kp;
      const sh = Math.sin(p.head), ch = Math.cos(p.head), bw = sc * p.build;
      if (m === DOWN && !p.held) {
        // flat on their back, head downwind
        na[o] = -p.fz * bw; na[o + 1] = 0; na[o + 2] = p.fx * bw; na[o + 3] = 0;
        na[o + 4] = p.fx * sc; na[o + 5] = 0; na[o + 6] = p.fz * sc; na[o + 7] = 0;
        na[o + 8] = 0; na[o + 9] = bw; na[o + 10] = 0; na[o + 11] = 0;
      } else {
        // upright; leaning (a shear, so the feet stay put) into the wind and into a run
        const ux = p.lx * p.ln + sh * p.rn, uz = p.lz * p.ln + ch * p.rn;
        if (moving) y += Math.abs(Math.sin(p.phase)) * 0.035 * p.sw * sc;
        na[o] = ch * bw; na[o + 1] = 0; na[o + 2] = -sh * bw; na[o + 3] = 0;
        na[o + 4] = ux * sc; na[o + 5] = sc; na[o + 6] = uz * sc; na[o + 7] = 0;
        na[o + 8] = sh * bw; na[o + 9] = 0; na[o + 10] = ch * bw; na[o + 11] = 0;
        if (p.umb && nu < ucap && m !== STUCK && !p.held) {
          const k = nu * 16, tx = p.lx * p.ln * 1.6, tz = p.lz * p.ln * 1.6, c = p.umbCol, d = p.dim;
          ua[k] = ch * sc; ua[k + 1] = 0; ua[k + 2] = -sh * sc; ua[k + 3] = 0;
          ua[k + 4] = tx * sc; ua[k + 5] = sc; ua[k + 6] = tz * sc; ua[k + 7] = 0;
          ua[k + 8] = sh * sc; ua[k + 9] = 0; ua[k + 10] = ch * sc; ua[k + 11] = 0;
          ua[k + 12] = p.x; ua[k + 13] = y; ua[k + 14] = p.z; ua[k + 15] = 1;
          uc[nu * 4] = c.r * d; uc[nu * 4 + 1] = c.g * d; uc[nu * 4 + 2] = c.b * d; uc[nu * 4 + 3] = p.umbStyle;
          nu++;
        }
      }
      na[o + 12] = p.x; na[o + 13] = y; na[o + 14] = p.z; na[o + 15] = 1;
      const a = i * 4;
      an[a] = p.phase; an[a + 1] = p.sw; an[a + 2] = p.ra; an[a + 3] = 0;
    }

    for (let i = 0; i < far.length; i++) {
      const p = far[i], o = i * 16, m = p.m;
      if (m === IN && !p.held) { fa.fill(0, o, o + 16); continue; }
      p.head = p.th; p.ln = p.lean;
      const sh = Math.sin(p.head), ch = Math.cos(p.head);
      let y = p.y, sc = p.scale;
      if (p.held) { y += 2.5; sc *= 1.4; }
      const bw = sc * p.build;
      if (m === DOWN && !p.held) {
        fa[o] = -p.fz * bw; fa[o + 1] = 0; fa[o + 2] = p.fx * bw; fa[o + 3] = 0;
        fa[o + 4] = p.fx * sc; fa[o + 5] = 0; fa[o + 6] = p.fz * sc; fa[o + 7] = 0;
        fa[o + 8] = 0; fa[o + 9] = bw; fa[o + 10] = 0; fa[o + 11] = 0;
      } else {
        fa[o] = ch * bw; fa[o + 1] = 0; fa[o + 2] = -sh * bw; fa[o + 3] = 0;
        fa[o + 4] = p.lx * p.lean * sc; fa[o + 5] = sc; fa[o + 6] = p.lz * p.lean * sc; fa[o + 7] = 0;
        fa[o + 8] = sh * bw; fa[o + 9] = 0; fa[o + 10] = ch * bw; fa[o + 11] = 0;
        if (p.umb && nu < ucap && m !== STUCK && !p.held) {
          const k = nu * 16, c = p.umbCol, d = p.dim;
          ua[k] = ch * sc; ua[k + 1] = 0; ua[k + 2] = -sh * sc; ua[k + 3] = 0;
          ua[k + 4] = 0; ua[k + 5] = sc; ua[k + 6] = 0; ua[k + 7] = 0;
          ua[k + 8] = sh * sc; ua[k + 9] = 0; ua[k + 10] = ch * sc; ua[k + 11] = 0;
          ua[k + 12] = p.x; ua[k + 13] = y; ua[k + 14] = p.z; ua[k + 15] = 1;
          uc[nu * 4] = c.r * d; uc[nu * 4 + 1] = c.g * d; uc[nu * 4 + 2] = c.b * d; uc[nu * 4 + 3] = p.umbStyle;
          nu++;
        }
      }
      fa[o + 12] = p.x; fa[o + 13] = y; fa[o + 14] = p.z; fa[o + 15] = 1;
    }

    const send = (mesh, n, extra) => {
      mesh.count = n;
      mesh.visible = n > 0;
      if (!n) return;
      const im = mesh.instanceMatrix;
      im.clearUpdateRanges(); im.addUpdateRange(0, n * 16); im.needsUpdate = true;
      if (extra) { extra.clearUpdateRanges(); extra.addUpdateRange(0, n * 4); extra.needsUpdate = true; }
    };
    send(this.nearMesh, near.length, this.nAnimA);
    send(this.farMesh, far.length, null);
    send(this.umbMesh, nu, this.uColA);
    this._umbN = nu;
  }

  // ---- interaction (see src/ui/tools.js) ---------------------------------------------------------

  pick(ray, maxDist = 1.4) {
    let best = null, bt = Infinity;
    const o = ray.origin, d = ray.direction, r2 = maxDist * maxDist;
    for (const p of this.list) {
      if (p.m === IN || !p.lod) continue;                       // only people who are actually on screen
      const vx = p.x - o.x, vy = p.y + 0.85 * p.scale - o.y, vz = p.z - o.z;
      const t = vx * d.x + vy * d.y + vz * d.z;
      if (t < 0 || t > bt) continue;
      if (vx * vx + vy * vy + vz * vz - t * t < r2) { best = p; bt = t; }
    }
    return best;
  }

  /** Recolour a person's clothes (the top; the whole wrap for a sari or lungi). */
  setColor(p, color) {
    p.color.copy(color);
    if (p.onePiece) p.bot.copy(color);
    this._pack(p);
    this._dirty = true;
  }

  hold(p) { p.held = true; p.umb = false; this._leaveSpot(p); }

  moveHeld(p, x, y, z) { p.x = x; p.y = y; p.z = z; }

  /** Put a held person down; they join the nearest street. False when there is none within 80 m. */
  drop(p, x, z) {
    const hit = this.roads.nearest(x, z, 80);
    p.held = false;
    if (hit && walkable(hit.seg)) { p.seg = hit.seg; p.s = hit.s; p.side = hit.side >= 0 ? 1 : -1; }
    p.x = x; p.z = z; p.y = this.city.heightAt(x, z) + 0.02;
    p.m = WALK; p.state = 'walk'; p.act = 'walk'; p.why = 0; p.away = false; p.run = false; p.vf = 1;
    p.trip = 60 + Math.random() * 120;
    p.tn = 0;                                                   // look around at once
    this._rejoin(p);
    return !!hit;
  }

  /** Everybody back to an ordinary day (Reset city). */
  reset() {
    if (this._dead) return;
    this._schedule();
    this._populate();
    this._partT = 0;
  }

  dispose() {
    this._dead = true;
    for (const a of [this.nColA, this.nStyA, this.nAnimA, this.fColA, this.fStyA, this.uColA]) a.dispose();
  }
}
