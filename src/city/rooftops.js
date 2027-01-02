// What sits ON the flat roofs: water tanks on their stands, stair-head rooms, laundry lines,
// plant pots, rebar stubs and half-built brick walls waiting for the next floor, dishes, AC units, tin shades, solar racks
// (and, in Europe / North America, HVAC units, vents, skylights, hatches, aerials, water towers).
// Every item is an instance in a ChunkedInstances set (one per item type), so only the roofs
// near the camera are drawn. Items follow their building: height edits, damage, collapse,
// repair, and they are torn off or toppled by storm wind on their own.
import * as THREE from 'three/webgpu';
import {
  texture, uv, attribute, uniform, vec3, float, mix, max, sin, clamp, time, hash, instanceIndex, positionLocal, instanceColor,
} from 'three/tsl';
import { ChunkedInstances } from './lib/chunked.js';
import { canvasTexture } from './lib/textures.js';

// Parts of a model with tint = 0 keep their own colour instead of taking the instance colour
// (concrete stand under a black tank, door of a stair head …). Done by dividing the instance
// colour back out. Set to false to fall back to plain "instance colour tints everything".
const PARTIAL_TINT = true;
const DRAW_ALT = 900;                 // camera height (m) above which rooftops are not drawn
const CELL = 64;
const TORN = 1, BLOWN = 2;           // item flags: ripped off by wind / pushed over by wind
const NON_FLAT = new Set(['gable', 'gabled', 'hip', 'hipped', 'pitched', 'pyramid', 'pyramidal', 'shed', 'skillion', 'dome', 'round', 'tin']);

// ---- texture atlas: 4 x 4 cells, one small canvas shared by every rigid item ------------------
// (light cells sit together and the dark ones share the last row, so distant mip levels stay clean)
const C = { WHITE: 0, RIBS: 1, CORR: 2, PLASTER: 3, DOOR: 4, WINDOW: 5, FAN: 6, LOUVRE: 7, CONCRETE: 8, FOLIAGE: 9, GLASS: 10, STAVES: 12, BRICK: 13, SOLAR: 14 };
const PAD = 0.07;                     // uv inset inside a cell so neighbours do not bleed in the mipmaps

function drawAtlas(g, size) {
  const k = size / 256, R = Math.random;
  g.fillStyle = '#d6d5d0'; g.fillRect(0, 0, size, size);
  const cell = (i, fn) => {
    g.save();
    g.setTransform(k, 0, 0, k, (i & 3) * 64 * k, (i >> 2) * 64 * k);
    g.beginPath(); g.rect(0, 0, 64, 64); g.clip();
    fn();
    g.restore();
  };
  const fill = (c) => { g.fillStyle = c; g.fillRect(0, 0, 64, 64); };
  const speck = (n, a, lo, hi, s) => {
    for (let i = 0; i < n; i++) { const v = (lo + R() * (hi - lo)) | 0; g.fillStyle = `rgba(${v},${v},${v},${a})`; g.fillRect(R() * 64, R() * 64, 1 + R() * s, 1 + R() * s); }
  };
  const blobs = (n, cols, a, r0, r1) => {
    for (let i = 0; i < n; i++) { g.fillStyle = cols[(R() * cols.length) | 0]; g.globalAlpha = a; g.beginPath(); g.arc(R() * 64, R() * 64, r0 + R() * (r1 - r0), 0, 6.3); g.fill(); }
    g.globalAlpha = 1;
  };
  // painted plaster the monsoon has been at: rain streaks under the slab, green foot
  const plaster = () => {
    fill('#f1efea'); speck(170, 0.12, 120, 255, 4);
    for (let i = 0; i < 10; i++) {
      const x = R() * 64, h = 8 + R() * 38, gr = g.createLinearGradient(0, 0, 0, h);
      gr.addColorStop(0, 'rgba(56,48,38,0.36)'); gr.addColorStop(1, 'rgba(56,48,38,0)');
      g.fillStyle = gr; g.fillRect(x, 0, 1 + R() * 3, h);
    }
    g.fillStyle = 'rgba(66,76,48,0.24)'; g.fillRect(0, 56, 64, 8);
  };

  cell(C.WHITE, () => fill('#ffffff'));
  cell(C.RIBS, () => {
    fill('#cdcdcd');
    for (let y = 2; y < 64; y += 9) { g.fillStyle = '#ffffff'; g.fillRect(0, y, 64, 3); g.fillStyle = '#7c7c7c'; g.fillRect(0, y + 3, 64, 2); }
  });
  cell(C.CORR, () => {
    for (let x = 0; x < 64; x++) { const v = (172 + 68 * Math.sin((x / 4) * 6.2832)) | 0; g.fillStyle = `rgb(${v},${v},${v})`; g.fillRect(x, 0, 1, 64); }
    for (let i = 0; i < 6; i++) { g.fillStyle = 'rgba(138,76,38,0.3)'; g.fillRect(R() * 64, R() * 64, 3 + R() * 12, 4 + R() * 22); }
    g.fillStyle = 'rgba(40,40,40,0.35)'; g.fillRect(0, 31, 64, 1);                    // sheet overlap
  });
  cell(C.SOLAR, () => {
    fill('#1a2846');
    g.fillStyle = 'rgba(255,255,255,0.07)';
    for (let i = 0; i < 64; i += 4) { g.fillRect(i, 0, 0.6, 64); g.fillRect(0, i, 64, 0.6); }
    g.fillStyle = '#93a6c2';
    for (let i = 0; i <= 64; i += 16) { g.fillRect(i - 0.8, 0, 1.6, 64); g.fillRect(0, i - 0.8, 64, 1.6); }
  });
  cell(C.DOOR, () => {
    plaster();
    g.fillStyle = '#2a2d2c'; g.fillRect(20, 12, 24, 52);
    g.fillStyle = '#3d6058'; g.fillRect(22, 14, 20, 50);
    g.fillStyle = 'rgba(0,0,0,0.22)'; g.fillRect(24, 17, 16, 18); g.fillRect(24, 39, 16, 20);
    g.fillStyle = '#c9c4a8'; g.fillRect(38, 36, 2, 4);
  });
  cell(C.WINDOW, () => {
    plaster();
    g.fillStyle = '#c4bfb2'; g.fillRect(18, 17, 28, 25);
    g.fillStyle = '#27323c'; g.fillRect(20, 19, 24, 20);
    g.fillStyle = '#9d9d96';
    for (let x = 24; x < 44; x += 5) g.fillRect(x, 19, 1, 20);
    g.fillRect(20, 28, 24, 1);
  });
  cell(C.FAN, () => {
    fill('#ecebe6'); speck(60, 0.1, 120, 230, 3);
    g.fillStyle = '#33373a'; g.beginPath(); g.arc(32, 32, 24, 0, 6.3); g.fill();
    g.strokeStyle = '#5f6468'; g.lineWidth = 2.2;
    for (let i = 0; i < 6; i++) { const a = i * 1.047; g.beginPath(); g.moveTo(32, 32); g.lineTo(32 + Math.cos(a) * 23, 32 + Math.sin(a) * 23); g.stroke(); }
    g.strokeStyle = '#7b8083'; g.lineWidth = 1.1;
    for (const r of [9, 16, 23]) { g.beginPath(); g.arc(32, 32, r, 0, 6.3); g.stroke(); }
    g.fillStyle = '#8c9194'; g.beginPath(); g.arc(32, 32, 5, 0, 6.3); g.fill();
  });
  cell(C.PLASTER, plaster);
  cell(C.CONCRETE, () => {
    fill('#e3e1db');
    blobs(28, ['#ffffff', '#8c8a84', '#b9b6ae'], 0.12, 3, 11);
    speck(220, 0.13, 70, 255, 2);
    g.strokeStyle = 'rgba(40,38,34,0.3)'; g.lineWidth = 0.7;
    g.beginPath(); g.moveTo(6, 10); g.lineTo(22, 26); g.lineTo(30, 24); g.lineTo(52, 48); g.stroke();
  });
  cell(C.FOLIAGE, () => { fill('#c6c6c6'); blobs(110, ['#ffffff', '#969696', '#5e5e5e'], 0.55, 1.5, 4.5); });
  cell(C.GLASS, () => {
    const gr = g.createLinearGradient(0, 0, 64, 64);
    gr.addColorStop(0, '#b4cfdd'); gr.addColorStop(0.5, '#7d9fb3'); gr.addColorStop(1, '#63869b');
    g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
    g.fillStyle = '#e8e8e3';
    for (const x of [4, 22, 41, 59]) g.fillRect(x - 1, 0, 2, 64);
    g.fillRect(0, 31, 64, 2); g.fillRect(0, 4, 64, 2); g.fillRect(0, 58, 64, 2);
  });
  cell(C.LOUVRE, () => {
    fill('#d9d8d3');
    for (let y = 7; y < 58; y += 7) { g.fillStyle = '#505355'; g.fillRect(6, y, 52, 3); g.fillStyle = '#f5f5f0'; g.fillRect(6, y + 3, 52, 1); }
  });
  cell(C.BRICK, () => {
    fill('#9a938a');
    for (let y = 0; y < 64; y += 5.33) for (let x = ((y / 5.33) & 1) * -6; x < 64; x += 12.8) { g.fillStyle = `hsl(${10 + R() * 10},${38 + R() * 14}%,${30 + R() * 16}%)`; g.fillRect(x + 0.5, y + 0.5, 11.8, 4.3); }
    speck(90, 0.1, 30, 230, 3);
  });
  cell(C.STAVES, () => {
    for (let x = 0; x < 64; x += 5) { g.fillStyle = `hsl(${24 + R() * 6},${26 + R() * 10}%,${27 + R() * 15}%)`; g.fillRect(x, 0, 5, 64); g.fillStyle = 'rgba(0,0,0,0.32)'; g.fillRect(x, 0, 1, 64); }
    g.fillStyle = '#2b2927';
    for (const y of [9, 24, 40, 55]) g.fillRect(0, y, 64, 2);
  });
}

// ---- tiny mesh builder: position / normal / uv / colour / tint, indexed ------------------------
const _v = new THREE.Vector3(), _n = new THREE.Vector3(), _ax = new THREE.Vector3();
const QUV = [0, 0, 1, 0, 1, 1, 0, 1], TUV = [0, 0, 1, 0, 0.5, 1];
const WHITE = [1, 1, 1];
const lin = (hex) => { const c = new THREE.Color(hex); return [c.r, c.g, c.b]; };

class Geo {
  constructor(raw = false) {
    this.p = []; this.n = []; this.u = []; this.c = []; this.t = []; this.i = [];
    this.m = null;            // optional Matrix4 applied to what is added next
    this.raw = raw;           // raw: uv carries data (cell -1) instead of atlas coordinates
  }

  vtx(x, y, z, nx, ny, nz, cell, u, w, col, k, tint) {
    if (this.m) {
      _v.set(x, y, z).applyMatrix4(this.m); _n.set(nx, ny, nz).transformDirection(this.m);
      x = _v.x; y = _v.y; z = _v.z; nx = _n.x; ny = _n.y; nz = _n.z;
    }
    this.p.push(x, y, z); this.n.push(nx, ny, nz);
    if (this.raw) this.u.push(cell === -1 ? u : 0, cell === -1 ? w : 0);
    else if (cell === 0) this.u.push(0.125, 0.875);
    else this.u.push(((cell & 3) + PAD + u * (1 - 2 * PAD)) / 4, 1 - ((cell >> 2) + PAD + (1 - w) * (1 - 2 * PAD)) / 4);
    this.c.push(col[0] * k, col[1] * k, col[2] * k); this.t.push(tint);
  }

  _poly(pts, col, cell, tint, ks, n, st) {
    let nx, ny, nz;
    if (n) { nx = n[0]; ny = n[1]; nz = n[2]; } else {
      const a = pts[0], b = pts[1], d = pts[pts.length - 1];
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = d[0] - a[0], vy = d[1] - a[1], vz = d[2] - a[2];
      nx = uy * vz - uz * vy; ny = uz * vx - ux * vz; nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    }
    const s = this.p.length / 3;
    for (let q = 0; q < pts.length; q++) this.vtx(pts[q][0], pts[q][1], pts[q][2], nx, ny, nz, cell, st[q * 2], st[q * 2 + 1], col, ks[q], tint);
    this.i.push(s, s + 1, s + 2);
    if (pts.length === 4) this.i.push(s, s + 2, s + 3);
  }

  /** a, b, c, d counter-clockwise seen from the lit side; a-b is the lower edge (shaded by `lo`). */
  quad(a, b, c, d, col, { cell = 0, tint = 0, lo = 1, hi = 1, n = null, uvs = QUV } = {}) {
    this._poly([a, b, c, d], col, cell, tint, [lo, lo, hi, hi], n, uvs);
  }

  tri(a, b, c, col, { cell = 0, tint = 0, lo = 1, hi = 1 } = {}) {
    this._poly([a, b, c], col, cell, tint, [lo, lo, hi], null, TUV);
  }

  /** Axis-aligned box. Face cells: fpx / fnx / fpz / fnz (null = leave that side open). */
  box(x0, y0, z0, x1, y1, z1, col, { cell = 0, tint = 0, lo = 0.84, top = true, topCell = cell, topCol = col, bottom = false, fpx = cell, fnx = cell, fpz = cell, fnz = cell } = {}) {
    if (fpz !== null) this.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], col, { cell: fpz, tint, lo });
    if (fnz !== null) this.quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], col, { cell: fnz, tint, lo });
    if (fpx !== null) this.quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], col, { cell: fpx, tint, lo });
    if (fnx !== null) this.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], col, { cell: fnx, tint, lo });
    if (top) this.quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], topCol, { cell: topCell, tint });
    if (bottom) this.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], col, { tint, lo: 0.6, hi: 0.6 });
  }

  /** Surface of revolution around the vertical through (cx, cz). prof = [[radius, y, shade?], …] bottom to top. */
  lathe(cx, cz, prof, seg, col, { tint = 0, cell = 0, cells = null, flip = false, rot = 0 } = {}) {
    for (let k = 0; k < prof.length - 1; k++) {
      const r0 = prof[k][0], y0 = prof[k][1], k0 = prof[k][2] ?? 1, r1 = prof[k + 1][0], y1 = prof[k + 1][1], k1 = prof[k + 1][2] ?? 1;
      const dr = r1 - r0, dy = y1 - y0, l = Math.hypot(dr, dy) || 1;
      let nr = dy / l, ny = -dr / l;
      if (flip) { nr = -nr; ny = -ny; }
      const cl = cells ? cells[k] : cell;
      for (let j = 0; j < seg; j++) {
        const a0 = rot + (j / seg) * 6.2831853, a1 = rot + ((j + 1) / seg) * 6.2831853;
        const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1), u0 = j / seg, u1 = (j + 1) / seg;
        const s = this.p.length / 3;
        this.vtx(cx + r0 * c1, y0, cz + r0 * s1, nr * c1, ny, nr * s1, cl, u1, 0, col, k0, tint);
        this.vtx(cx + r0 * c0, y0, cz + r0 * s0, nr * c0, ny, nr * s0, cl, u0, 0, col, k0, tint);
        this.vtx(cx + r1 * c0, y1, cz + r1 * s0, nr * c0, ny, nr * s0, cl, u0, 1, col, k1, tint);
        this.vtx(cx + r1 * c1, y1, cz + r1 * s1, nr * c1, ny, nr * s1, cl, u1, 1, col, k1, tint);
        if (r0 > 1e-6) { if (flip) this.i.push(s, s + 2, s + 1); else this.i.push(s, s + 1, s + 2); }
        if (r1 > 1e-6) { if (flip) this.i.push(s, s + 3, s + 2); else this.i.push(s, s + 2, s + 3); }
      }
    }
  }

  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.u, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    if (!this.raw) g.setAttribute('tint', new THREE.Float32BufferAttribute(this.t, 1));
    g.setIndex(this.i);
    return g;
  }
}

// ---- the models (metres, origin on the roof, facing +z) ---------------------------------------

// Ribbed plastic water tank, 1 m across, on a brick-and-slab stand, with lid and feed pipe. Instance colour = the plastic.
function tankGeo() {
  const g = new Geo(), pipe = lin(0xb9b6ac), line = [[0.48, 0.42, 0.66]];
  for (const x of [-0.44, 0.24]) g.box(x, 0, -0.5, x + 0.2, 0.3, 0.5, lin(0xffffff), { cell: C.BRICK, top: false, lo: 0.75 });
  g.box(-0.58, 0.3, -0.58, 0.58, 0.42, 0.58, lin(0xb5b0a6), { cell: C.CONCRETE, lo: 0.7, bottom: true });
  for (let k = 0; k < 3; k++) { const y = 0.49 + k * 0.29; line.push([0.5, y, 0.82 + k * 0.06], [0.5, y + 0.19, 0.95 + k * 0.04], [0.465, y + 0.24, 0.6 + k * 0.05]); }
  line.push([0.47, 1.36, 1], [0.21, 1.55, 1.25], [0.21, 1.63, 1.1], [0, 1.67, 1.4]);
  g.lathe(0, 0, line, 10, WHITE, { tint: 1 });
  g.lathe(0.55, 0.2, [[0.022, 0], [0.022, 1.42]], 3, pipe);
  g.box(0.3, 1.4, 0.18, 0.57, 1.44, 0.22, pipe, { bottom: true });
  return g.build();
}

// Stair-head room 3 x 3.6 x 2.5 m: door on +z, window on +x, overhanging slab. Instance colour = wall paint.
function stairGeo() {
  const g = new Geo(), W = 1.5, D = 1.8, H = 2.5, slab = lin(0xa7a39a);
  g.box(-W, 0, -D, W, H, D, WHITE, { tint: 1, cell: C.PLASTER, fpz: C.DOOR, fpx: C.WINDOW, top: false, lo: 0.8 });
  g.box(-W - 0.22, H, -D - 0.22, W + 0.22, H + 0.16, D + 0.22, slab, { topCell: C.CONCRETE, lo: 0.85 });
  g.box(-0.75, 2.1, D, 0.75, 2.17, D + 0.55, slab, { fnz: null, lo: 0.9 });          // sunshade over the door
  return g.build();
}

// Split-AC condenser.
function acGeo() {
  const g = new Geo();
  g.box(-0.42, 0.06, -0.16, 0.42, 0.66, 0.16, lin(0xdedcd5), { fpz: C.FAN, lo: 0.86, topCol: lin(0xc6c4bd) });
  return g.build();
}

// Packaged rooftop HVAC unit with two fans on top and a duct.
function hvacGeo() {
  const g = new Geo(), body = lin(0xc4c3bd);
  g.box(-1.3, 0.15, -0.75, 1.3, 1.4, 0.75, body, { cell: C.LOUVRE, fpx: 0, fnx: 0, top: false, lo: 0.82 });
  g.quad([-1.3, 1.4, 0.75], [0, 1.4, 0.75], [0, 1.4, -0.75], [-1.3, 1.4, -0.75], body, { cell: C.FAN });
  g.quad([0, 1.4, 0.75], [1.3, 1.4, 0.75], [1.3, 1.4, -0.75], [0, 1.4, -0.75], body, { cell: C.FAN });
  g.box(1.3, 0.2, -0.35, 2.0, 0.75, 0.35, lin(0xa9adb0), { fnx: null, lo: 0.85 });
  return g.build();
}

// Satellite dish on a pole, looking up towards +z. Instance colour = the reflector.
function dishGeo() {
  const g = new Geo(), steel = lin(0x6f7274);
  g.lathe(0, 0, [[0.035, 0], [0.035, 1.0]], 3, steel);
  g.m = new THREE.Matrix4().makeTranslation(0, 1.0, 0.05).multiply(new THREE.Matrix4().makeRotationX(0.87));
  const bowl = [[0, 0, 0.8], [0.27, 0.05, 0.95], [0.43, 0.14, 1.05]];
  g.lathe(0, 0, bowl, 6, WHITE, { tint: 1, flip: true });
  g.lathe(0, 0, bowl, 6, lin(0x9a9a96), { tint: 1 });
  g.lathe(0, 0, [[0.018, 0], [0.018, 0.42]], 3, steel);
  g.m = null;
  return g.build();
}

// Solar rack 3.4 x 2 m tilted towards +z.
function solarGeo() {
  const g = new Geo(), fr = lin(0x8a8d90);
  const a = [-1.7, 0.35, 0.93], b = [1.7, 0.35, 0.93], c = [1.7, 1.1, -0.93], d = [-1.7, 1.1, -0.93];
  g.quad(a, b, c, d, WHITE, { cell: C.SOLAR });
  g.quad(b, a, d, c, fr, { lo: 0.7, hi: 0.7 });
  for (const x of [-1.45, 1.45]) { g.lathe(x, -0.86, [[0.03, 0], [0.03, 1.07]], 3, fr); g.lathe(x, 0.86, [[0.03, 0], [0.03, 0.37]], 3, fr); }
  return g.build();
}

const CLOTH_HEX = [0xf2f0ea, 0xc8323a, 0xe8b830, 0x2f6fb5, 0x2f8f5a, 0xe07aa0, 0xe07a2a, 0x7a4aa0];

// Two washing lines between T-posts, 4 m long. uv = (flutter phase, 0 at the line .. 1 at the hem).
function laundryGeo() {
  const g = new Geo(true), post = lin(0x4a4a48), Y = 1.82, cloth = CLOTH_HEX.map(lin);
  for (const x of [-2, 2]) {
    g.lathe(x, 0, [[0.035, 0], [0.035, 1.9]], 3, post);
    g.box(x - 0.03, 1.84, -0.5, x + 0.03, 1.9, 0.5, post, { fpz: null, fnz: null });
  }
  const rows = [
    [0.42, [[-1.8, 0.5, 0.7, 0], [-1.2, 1.25, 1.1, 1], [0.2, 0.5, 0.6, 2], [0.85, 0.45, 0.78, 3], [1.4, 0.45, 0.55, 4]]],
    [-0.42, [[-1.75, 0.9, 1.0, 5], [-0.7, 0.5, 0.66, 6], [0.45, 1.3, 1.12, 7]]],
  ];
  for (const [z, hung] of rows) {
    g.quad([-2, Y + 0.03, z + 0.012], [2, Y + 0.03, z + 0.012], [2, Y + 0.03, z - 0.012], [-2, Y + 0.03, z - 0.012], post);
    for (const [x0, w, len, ci] of hung) {
      // each piece is folded over the line: two flaps that splay a little, so it reads from above
      const x1 = x0 + w, ph = Math.abs(Math.sin(x0 * 12.9 + z * 78.2)), st = [ph, 1, ph, 1, ph, 0, ph, 0];
      g.quad([x0, Y - len, z + 0.1], [x1, Y - len, z + 0.1], [x1, Y, z], [x0, Y, z], cloth[ci], { cell: -1, uvs: st, lo: 0.8, n: [0, 0.6, 0.8] });
      g.quad([x1, Y - len * 0.85, z - 0.1], [x0, Y - len * 0.85, z - 0.1], [x0, Y, z], [x1, Y, z], cloth[ci], { cell: -1, uvs: st, lo: 0.8, n: [0, 0.6, -0.8] });
    }
  }
  return g.build();
}

// Three potted plants in a row along x. Instance colour = the foliage.
function plantsGeo() {
  const g = new Geo(), pot = lin(0x9c5238);
  for (const [x, z, s] of [[-0.6, 0.05, 0.85], [0, -0.06, 1.15], [0.62, 0.04, 0.95]]) {
    g.lathe(x, z, [[0.13 * s, 0, 0.8], [0.19 * s, 0.3 * s, 1]], 4, pot, { rot: x });
    g.lathe(x, z, [[0, 0.24 * s, 0.55], [0.3 * s, 0.45 * s, 0.8], [0.33 * s, 0.75 * s, 1.05], [0, 1.02 * s, 1.2]], 4, WHITE, { tint: 1, cell: C.FOLIAGE, rot: x * 2 + 0.6 });
  }
  return g.build();
}

// Column stub with starter bars left sticking out for the floor that will be added one day: six of them, tied with
// stirrups, each bent its own way, some ending in a hook.
function rebarGeo() {
  const g = new Geo(), rust = lin(0x5e3a26), R = (k) => { const s = Math.sin(k * 91.3) * 43758.5; return s - Math.floor(s); };
  g.box(-0.17, 0, -0.17, 0.17, 0.62, 0.17, lin(0xa39f96), { cell: C.CONCRETE, lo: 0.72 });
  const spots = [[-1, -1], [0, -1], [1, -1], [1, 1], [0, 1], [-1, 1]];
  spots.forEach(([a, b], k) => {
    let x = a * 0.12, z = b * 0.12, y = 0.6;
    const tall = 0.75 + R(k) * 0.55, dx = (R(k + 9) - 0.5) * 0.2, dz = (R(k + 19) - 0.5) * 0.2;
    for (let j = 0; j < 2; j++) {
      const x1 = x + dx * (j + 1) * 0.5, z1 = z + dz * (j + 1) * 0.5, y1 = y + tall / 2, w = 0.011;
      for (const [nx, nz] of [[1, 0], [0, 1]]) for (const s of [1, -1]) g.quad([x - nz * w * s, y, z + nx * w * s], [x + nz * w * s, y, z - nx * w * s], [x1 + nz * w * s, y1, z1 - nx * w * s], [x1 - nz * w * s, y1, z1 + nx * w * s], rust, { n: [nx * s, 0, nz * s] });
      x = x1; z = z1; y = y1;
    }
    if (R(k + 31) > 0.5) g.box(x - 0.011, y - 0.011, z - 0.1, x + 0.011, y + 0.011, z + 0.011, rust, { bottom: true });
  });
  for (const y of [0.84]) for (const s of [-1, 1]) { g.box(-0.14, y, s * 0.135 - 0.006, 0.14, y + 0.012, s * 0.135 + 0.006, rust, { bottom: true }); g.box(s * 0.135 - 0.006, y, -0.14, s * 0.135 + 0.006, y + 0.012, 0.14, rust, { bottom: true }); }
  return g.build();
}

// Walls of a room somebody started: an L of bare brickwork in steps, toothed where work stopped, a few bricks left lying.
function brickworkGeo() {
  const g = new Geo(), W = lin(0xffffff), o = { cell: C.BRICK, lo: 0.8, topCell: C.CONCRETE, topCol: lin(0xa8a196) };
  [[-1.5, 1.55], [-1.0, 1.3], [-0.5, 1.3], [0, 0.95], [0.5, 0.7], [1.0, 0.4]].forEach(([x, h]) => g.box(x, 0, -0.065, x + 0.5, h, 0.065, W, o));
  [[0.065, 1.55], [0.56, 1.1], [1.05, 0.65]].forEach(([z, h]) => g.box(-1.5, 0, z, -1.37, h, z + 0.495, W, o));
  for (const [x, z, n] of [[0.5, 0.7, 3], [0.8, 0.95, 2], [0.1, 1.0, 1]]) g.box(x, 0, z, x + 0.5, n * 0.075, z + 0.24, W, { cell: C.BRICK, lo: 0.7 });
  return g.build();
}

// Corrugated sheet on four posts. Instance colour = the sheet.
function tinGeo() {
  const g = new Geo(), post = lin(0x5a5148);
  const a = [-1.8, 2.0, 1.4], b = [1.8, 2.0, 1.4], c = [1.8, 2.3, -1.4], d = [-1.8, 2.3, -1.4];
  g.quad(a, b, c, d, WHITE, { cell: C.CORR, tint: 1 });
  g.quad(b, a, d, c, WHITE, { cell: C.CORR, tint: 1, lo: 0.55, hi: 0.55 });
  for (const x of [-1.6, 1.6]) { g.lathe(x, 1.25, [[0.04, 0], [0.04, 2.0]], 3, post); g.lathe(x, -1.25, [[0.04, 0], [0.04, 2.28]], 3, post); }
  return g.build();
}

// Mast with a TV aerial and two panel antennas.
function antennaGeo() {
  const g = new Geo(), al = lin(0x8d8f92);
  g.lathe(0, 0, [[0.045, 0], [0.03, 5.6]], 3, al);
  g.box(-0.9, 5.2, -0.02, 0.9, 5.24, 0.02, al);
  for (const [x, l] of [[-0.8, 0.55], [-0.3, 0.45], [0.2, 0.38], [0.7, 0.32]]) g.box(x - 0.015, 5.24, -l, x + 0.015, 5.27, l, al, { fpz: null, fnz: null });
  for (const s of [-1, 1]) g.box(s * 0.3 - 0.13, 3.3, -0.06, s * 0.3 + 0.13, 4.5, 0.06, lin(0xd9d9d4));
  return g.build();
}

// Mushroom vent, a louvred exhaust box and a plumbing stack.
function ventGeo() {
  const g = new Geo(), zinc = lin(0xa4a8ab);
  g.lathe(0, 0, [[0.18, 0, 0.8], [0.18, 0.5, 1]], 6, zinc);
  g.lathe(0, 0, [[0.36, 0.5], [0.36, 0.6], [0, 0.8]], 6, zinc);
  g.box(0.7, 0, -0.25, 1.2, 0.45, 0.25, zinc, { cell: C.LOUVRE, topCell: 0 });
  g.lathe(-0.6, 0.35, [[0.05, 0], [0.05, 0.8]], 3, lin(0x55585a));
  return g.build();
}

// Ridge skylight on a curb.
function skylightGeo() {
  const g = new Geo(), y0 = 0.22, y1 = 0.52;
  g.box(-0.8, 0, -0.55, 0.8, y0, 0.55, lin(0x9a9d9f), { top: false });
  g.quad([-0.8, y0, 0.55], [0.8, y0, 0.55], [0.8, y1, 0], [-0.8, y1, 0], WHITE, { cell: C.GLASS });
  g.quad([0.8, y0, -0.55], [-0.8, y0, -0.55], [-0.8, y1, 0], [0.8, y1, 0], WHITE, { cell: C.GLASS });
  g.tri([0.8, y0, 0.55], [0.8, y0, -0.55], [0.8, y1, 0], WHITE, { cell: C.GLASS });
  g.tri([-0.8, y0, -0.55], [-0.8, y0, 0.55], [-0.8, y1, 0], WHITE, { cell: C.GLASS });
  return g.build();
}

// Roof access hatch.
function hatchGeo() {
  const g = new Geo();
  g.box(-0.48, 0, -0.48, 0.48, 0.32, 0.48, lin(0x8e9193), { topCol: lin(0x7b7e80) });
  return g.build();
}

// Wooden water tower on a steel frame (the New York kind).
function towerGeo() {
  const g = new Geo(), steel = lin(0x4c4a48);
  for (const x of [-1.1, 1.1]) for (const z of [-1.1, 1.1]) g.lathe(x, z, [[0.09, 0], [0.09, 3.2]], 3, steel);
  g.box(-1.5, 3.2, -1.5, 1.5, 3.38, 1.5, steel, { bottom: true });
  g.lathe(0, 0, [[1.42, 3.38, 0.8], [1.5, 6.5, 1]], 8, WHITE, { cell: C.STAVES });
  g.lathe(0, 0, [[1.64, 6.5, 0.9], [0, 7.6, 1.1]], 8, lin(0x55514c));
  return g.build();
}

// ---- item types ---------------------------------------------------------------------------------
// max: instances on the medium tier · radius: draw distance (m) · hide/span: building damage at which
// the item is lost (+ a per-item random share of span) · tear: wind (m/s) that rips it off ·
// topple / toppleWind: damage / wind that knocks it over · bits: debris pieces thrown when it goes.
const TYPES = [
  { name: 'tank', geo: tankGeo, max: 2500, radius: 256, shadow: true, hide: 0.9, span: 0.1, topple: 0.5, toppleWind: 60, lift: 0.5 },
  { name: 'stair', geo: stairGeo, max: 1500, radius: 256, shadow: true, hide: 0.62, span: 0.3, bits: 2, kind: 'rubble' },
  { name: 'laundry', geo: laundryGeo, max: 1200, radius: 192, cloth: true, hide: 0.2, span: 0.15, tear: 28, bits: 2 },
  { name: 'plants', geo: plantsGeo, max: 1200, radius: 192, hide: 0.45, span: 0.3, tear: 52, bits: 1, kind: 'leaf' },
  { name: 'rebar', geo: rebarGeo, max: 1500, radius: 128, hide: 0.6, span: 0.3 },
  { name: 'brickwork', geo: brickworkGeo, max: 700, radius: 224, hide: 0.55, span: 0.3, bits: 2, kind: 'rubble' },
  { name: 'dish', geo: dishGeo, max: 1000, radius: 192, hide: 0.2, span: 0.2, tear: 45, bits: 1 },
  { name: 'ac', geo: acGeo, max: 1200, radius: 192, hide: 0.5, span: 0.3 },
  { name: 'tin', geo: tinGeo, max: 1000, radius: 256, hide: 0.2, span: 0.15, tear: 28, bits: 3 },
  { name: 'solar', geo: solarGeo, max: 1000, radius: 256, hide: 0.2, span: 0.25, tear: 45, bits: 2 },
  { name: 'antenna', geo: antennaGeo, max: 1000, radius: 192, hide: 0.2, span: 0.2, tear: 45, bits: 1 },
  { name: 'hvac', geo: hvacGeo, max: 1200, radius: 256, hide: 0.5, span: 0.3 },
  { name: 'vent', geo: ventGeo, max: 1500, radius: 192, hide: 0.5, span: 0.3, tear: 55, bits: 1 },
  { name: 'skylight', geo: skylightGeo, max: 1000, radius: 256, hide: 0.45, span: 0.3 },
  { name: 'hatch', geo: hatchGeo, max: 1000, radius: 192, hide: 0.6, span: 0.3 },
  { name: 'tower', geo: towerGeo, max: 600, radius: 256, hide: 0.85, span: 0.15, topple: 0.5, toppleWind: 62, lift: 1.5 },
];
const T = {};
TYPES.forEach((t, i) => { T[t.name] = i; });

// ---- colours and regional habits ----------------------------------------------------------------
const K = (hex) => new THREE.Color(hex);
const TANK = { black: K(0x2c2d30), blue: K(0x2a62ad), white: K(0xd9d6cc), green: K(0x3a7550), steel: K(0xb4b8bc) };
const DISH = [K(0xd4d4d0), K(0xb9b9b4), K(0x9a8f86), K(0xd98a44)];
const PLANT = [K(0x3f7a35), K(0x55883a), K(0x2f6a3a), K(0x6a9a45), K(0x3f7a35), K(0xb8508a)];
const TIN = [K(0xb4b8bc), K(0x9a9fa3), K(0x86573a), K(0x3a6aa0), K(0x4a7a5a), K(0x7f3b30)];
const WASH = [K(0xffffff), K(0xfff0e4), K(0xe6f2ff), K(0xf2ffe8)];
const CLOTH_C = CLOTH_HEX.map(K);

// chance of each kind of item per suitable roof (tanks: [colour, share, …])
const PROFILE = {
  sa: { stair: 0.85, tank: 1, tanks: [TANK.black, 0.55, TANK.blue, 0.3, TANK.white, 0.1, TANK.green, 0.05], laundry: 0.6, plants: 0.45, rebar: 0.3, dish: 0.35, ac: 0.3, tin: 0.22, solar: 0.07 },
  // Bangladesh: everybody means to add a floor, and every roof is a garden
  bd: { stair: 0.92, tank: 1, tanks: [TANK.black, 0.62, TANK.blue, 0.22, TANK.white, 0.1, TANK.green, 0.06], laundry: 0.72, plants: 0.72, rebar: 0.55, brick: 0.24, dish: 0.3, ac: 0.3, tin: 0.34, solar: 0.14 },
  mena: { stair: 0.7, tank: 0.8, tanks: [TANK.white, 0.6, TANK.black, 0.2, TANK.steel, 0.2], laundry: 0.3, plants: 0.2, rebar: 0.26, dish: 0.7, ac: 0.5, solar: 0.3 },
  latam: { stair: 0.4, tank: 0.75, tanks: [TANK.black, 0.65, TANK.blue, 0.2, TANK.white, 0.15], laundry: 0.5, plants: 0.3, rebar: 0.34, dish: 0.25, tin: 0.2, solar: 0.08 },
  mix: { stair: 0.5, tank: 0.5, tanks: [TANK.steel, 0.4, TANK.blue, 0.25, TANK.black, 0.2, TANK.white, 0.15], laundry: 0.3, plants: 0.3, rebar: 0.12, dish: 0.25, ac: 0.45, tin: 0.12, solar: 0.2 },
  eu: { west: true, stair: 0.45, hvac: 0.5, vent: 0.7, sky: 0.3, hatch: 0.45, antenna: 0.3, solar: 0.14, dish: 0.12 },
  na: { west: true, stair: 0.6, hvac: 0.8, vent: 0.75, sky: 0.25, hatch: 0.4, antenna: 0.18, solar: 0.1, tower: 0.35 },
};

function regionOf(lat, lon) {
  if (lat > 5 && lat < 37.5 && lon > 60 && lon < 98) return 'sa';
  if (lat > 24 && lat < 72 && lon > -170 && lon < -50) return 'na';
  if (lat > 35 && lat < 72 && lon > -25 && lon < 45) return 'eu';
  if (lat > -48 && lat < -10 && lon > 110 && lon < 180) return 'eu';      // Australia / New Zealand build alike
  if (lat > 30 && lat < 46 && lon > 124 && lon < 146) return 'eu';        // Japan / Korea
  if (lat > 11 && lat < 42 && lon > -18 && lon < 63) return 'mena';
  if (lat > -56 && lat < 33 && lon > -118 && lon < -34) return 'latam';
  return 'mix';
}

// ---- small helpers ------------------------------------------------------------------------------
const roofY = (b) => b.roofY ?? b.top ?? 0;

function prng(a) {
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Where (x, z) lies relative to a ring: 1 inside, 2 outside, 0 when closer than sqrt(c2) to an edge.
 * (Point-in-polygon and edge clearance in one pass; this runs a few hundred thousand times at load.)
 */
function ringTest(x, z, ring, c2) {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const xi = ring[i], zi = ring[i + 1], xj = ring[j], zj = ring[j + 1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
    const dx = xi - xj, dz = zi - zj, l2 = dx * dx + dz * dz;
    let t = l2 > 0 ? ((x - xj) * dx + (z - zj) * dz) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const ex = xj + dx * t - x, ez = zj + dz * t - z;
    if (ex * ex + ez * ez < c2) return 0;
  }
  return inside ? 1 : 2;
}

export class Rooftops {
  constructor(city) {
    this.city = city;
    this.stats = { items: 0, lost: 0 };
    this.disposed = false;
    this.sets = new Array(TYPES.length).fill(null);     // ChunkedInstances per type, made on first use
    this.live = [];
    this.recs = new Map();                              // building.id -> { b, items, y, d, s }
    this.cells = new Map();                             // coarse grid of those records (for the wind check)
    this.pending = new Set();                           // records whose building changed since last frame
    this.touched = new Set();                           // records with anything lost or toppled
    this._acc = 0; this._bits = 18; this._sfxWait = 0; this._reset = false;
    this._dim = 1;
    this.uDim = uniform(1);                             // cloud shadow + wet darkening at the view centre

    const tier = city.app?.quality?.tier ?? 'medium';
    this._scale = tier === 'low' ? 0.5 : tier === 'medium' ? 1 : tier === 'high' ? 1.5 : 2;
    this._materials(tier);
    this._populate();

    const want = (e, fix) => {
      if (this.disposed) return;
      const b = e?.building, rec = b && this.recs.get(b.id ?? b);
      if (!rec) return;
      if (fix) rec.fix = true;
      this.pending.add(rec);                            // handled next frame: several events per frame cost one pass
    };
    city.on?.('height', (e) => want(e, false));
    city.on?.('damage', (e) => want(e, false));
    city.on?.('collapse', (e) => want(e, false));
    city.on?.('repair', (e) => want(e, true));
    city.on?.('reset', () => { this._reset = true; });
  }

  _materials(tier) {
    const city = this.city;
    this.atlas = canvasTexture(tier === 'high' || tier === 'ultra' ? 512 : 256, drawAtlas);

    const m = this.mat = new THREE.MeshLambertNodeMaterial();
    let col = texture(this.atlas, uv()).rgb.mul(attribute('color', 'vec3')).mul(this.uDim);
    // the renderer multiplies by the instance colour afterwards; cancel it where tint = 0
    if (PARTIAL_TINT) col = col.mul(mix(vec3(1.0).div(max(instanceColor, vec3(0.03))), vec3(1.0), attribute('tint', 'float')));
    m.colorNode = col;

    // laundry: hems swing downwind and flutter. NB: in this three release positionNode runs AFTER the
    // instance matrix, so positionLocal and the offset below are already in city metres (x east, z south).
    const cm = this.clothMat = new THREE.MeshLambertNodeMaterial({ side: THREE.DoubleSide });
    cm.colorNode = attribute('color', 'vec3').mul(this.uDim);
    const hang = uv().y, speed = city.uWind.y;
    const dir = vec3(city.uWind.x, 0, city.uWind.z).div(max(speed, float(0.5)));
    const amp = clamp(speed.mul(0.04), 0.04, 1.15).mul(hang);
    const ph = hash(instanceIndex).mul(6.28).add(uv().x.mul(6.28));
    const flutter = sin(time.mul(2.6).add(ph)).mul(0.5).add(sin(time.mul(6.1).add(ph.mul(1.7))).mul(clamp(speed.mul(0.05), 0.0, 1.0)).mul(0.28));
    const off = amp.mul(flutter.add(0.65));                                   // metres the hem is pushed downwind
    const side = amp.mul(sin(time.mul(4.3).add(ph.mul(2.3)))).mul(0.22);      // and a little across
    cm.positionNode = positionLocal.add(dir.mul(off)).add(vec3(dir.z.mul(-1.0), 0, dir.x).mul(side)).add(vec3(0, clamp(off.mul(off).mul(0.38), 0.0, 0.8), 0));
  }

  _set(i) {
    const t = TYPES[i];
    const set = new ChunkedInstances(this.city, {
      geometry: t.geo(), material: t.cloth ? this.clothMat : this.mat, cell: CELL, radius: t.radius,
      max: Math.max(60, Math.round(t.max * this._scale)), hideAbove: DRAW_ALT, castShadow: !!t.shadow,
    });
    set.mesh.name = 'rooftop-' + t.name;
    this.sets[i] = set; this.live.push(set);
    return set;
  }

  // ---- furnishing every flat roof (deterministic per building) -----------------------------------

  _populate() {
    const city = this.city, list = city.buildings?.list;
    if (!list || !list.length) return;
    const lat = city.lat ?? 0, lon = city.lon ?? 0, P = PROFILE[city.dhaka ? 'bd' : regionOf(lat, lon)], west = !!P.west;
    const faceEq = lat < 0 ? Math.PI : 0;                                      // panels look towards the equator
    const dishAz = faceEq + (((Math.abs(lon) * 7.3) % 1) - 0.5) * 1.2;         // every dish in town looks at the same satellite
    let tall = 0;
    for (const b of list) if ((b.floors ?? 1) >= 6) tall++;
    const dense = tall > list.length * 0.08;
    const pip = (x, z, r) => ringTest(x, z, r, 0) === 1;

    const used = new Float32Array(120);                                        // circles already taken on this roof
    let ring = null, holes = null, rnd = null, rec = null, y0 = 0, nUsed = 0;
    let minX = 0, maxX = 0, minZ = 0, maxZ = 0;
    let px = 0, pz = 0, prot = 0, enx = 0, enz = 0, eex = 0, eez = 0;          // results of the search helpers
    let total = 0;

    const free = (x, z, c) => {
      const c2 = c * c;
      if (ringTest(x, z, ring, c2) !== 1) return false;
      if (holes) for (const h of holes) if (h.length >= 6 && ringTest(x, z, h, c2) !== 2) return false;
      return true;
    };
    const fitsBox = (x, z, rot, hx, hz, c) => {
      if (!free(x, z, c)) return false;
      const cs = Math.cos(rot), sn = Math.sin(rot);
      for (let k = 0; k < 4; k++) {
        const lx = k & 1 ? hx : -hx, lz = k & 2 ? hz : -hz;
        if (!free(x + lx * cs + lz * sn, z - lx * sn + lz * cs, c)) return false;
      }
      return true;
    };
    const apart = (x, z, r) => {
      for (let k = 0; k < nUsed; k++) {
        const dx = used[k * 3] - x, dz = used[k * 3 + 1] - z, rr = used[k * 3 + 2] + r;
        if (dx * dx + dz * dz < rr * rr) return false;
      }
      return true;
    };
    const claim = (x, z, r) => { if (nUsed < 40) { used[nUsed * 3] = x; used[nUsed * 3 + 1] = z; used[nUsed * 3 + 2] = r; nUsed++; } };
    // a clear point (optionally close to another item)
    const spot = (c, r, near = null) => {
      for (let k = 0; k < 7; k++) {
        let x, z;
        if (near && k < 3) { x = near.x + (rnd() - 0.5) * 9; z = near.z + (rnd() - 0.5) * 9; }
        else { x = minX + rnd() * (maxX - minX); z = minZ + rnd() * (maxZ - minZ); }
        if (free(x, z, c) && apart(x, z, r)) { px = x; pz = z; return true; }
      }
      return false;
    };
    // room for an oriented rectangle (half sizes hx along local x, hz along local z)
    const spotBox = (hx, hz, c, rot0, turn = true) => {
      const r = Math.max(hx, hz) * 0.85;
      for (let k = 0; k < 6; k++) {
        const x = minX + rnd() * (maxX - minX), z = minZ + rnd() * (maxZ - minZ), rot = rot0 + (turn && rnd() < 0.5 ? Math.PI / 2 : 0);
        if (apart(x, z, r) && fitsBox(x, z, rot, hx, hz, c)) { px = x; pz = z; prot = rot; return true; }
      }
      return false;
    };
    // a point `inset` metres inside a random wall line; also yields the inward normal and the edge direction
    const edgeSpot = (inset, minLen) => {
      const n = ring.length >> 1;
      for (let k = 0; k < 4; k++) {
        const i = (rnd() * n) | 0, j = (i + 1) % n;
        const ax = ring[i * 2], az = ring[i * 2 + 1], dx = ring[j * 2] - ax, dz = ring[j * 2 + 1] - az, len = Math.hypot(dx, dz);
        if (len < minLen) continue;
        const m = Math.min(0.5, minLen / (2 * len)), t = m + rnd() * (1 - 2 * m);
        const mx = ax + dx * t, mz = az + dz * t;
        let nx = -dz / len, nz = dx / len;
        if (!pip(mx + nx * 0.4, mz + nz * 0.4, ring)) { nx = -nx; nz = -nz; if (!pip(mx + nx * 0.4, mz + nz * 0.4, ring)) continue; }
        px = mx + nx * inset; pz = mz + nz * inset; enx = nx; enz = nz; eex = dx / len; eez = dz / len;
        return true;
      }
      return false;
    };
    const put = (t, x, z, rot, sx, sy, sz, color, oy = 0, sup = null) => {
      const it = (this.sets[t] || this._set(t)).add(x, y0 + oy, z, rot, sx, sy, sz, color, rec);
      it.t = t; it.th = rnd(); it.f = 0;                     // f: TORN | BLOWN
      if (sup) { it.oy = oy; it.sup = sup; }                  // standing on another item (the stair head)
      rec.items.push(it);
      return it;
    };
    const any = (arr) => arr[(rnd() * arr.length) | 0];
    const pickTank = () => {
      const a = P.tanks;
      let r = rnd();
      for (let i = 0; i < a.length; i += 2) { r -= a[i + 1]; if (r <= 0) return a[i]; }
      return a[0];
    };

    for (const b of list) {
      ring = b.ring;
      const A = b.area ?? 0;
      if (!ring || ring.length < 6 || A < 35 || NON_FLAT.has(b.roof) || b.state === 'destroyed' || b.state === 'gone') continue;
      holes = b.holes && b.holes.length ? b.holes : null;

      // bounds and the direction of the longest wall (things on a roof line up with the building)
      minX = minZ = Infinity; maxX = maxZ = -Infinity;
      let best = 0, ang = 0;
      for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
        const x = ring[i], z = ring[i + 1], dx = x - ring[j], dz = z - ring[j + 1], l2 = dx * dx + dz * dz;
        if (x < minX) minX = x; if (x > maxX) maxX = x; if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        if (l2 > best) { best = l2; ang = Math.atan2(dx, dz); }
      }
      const cx = b.cx ?? (minX + maxX) / 2, cz = b.cz ?? (minZ + maxZ) / 2;
      rnd = prng((Math.abs(b.seed ?? 0) * 4294967296) ^ Math.imul((cx * 13.7) | 0, 73856093) ^ Math.imul((cz * 13.7) | 0, 19349663));
      const F = b.floors ?? Math.max(1, Math.round((b.h ?? 6) / 3.1));
      y0 = roofY(b);
      rec = { b, items: [], y: y0, d: b.damage ?? 0, s: b.state, fx: 0, fz: 0, fix: false };
      nUsed = 0;

      // -- stair head / lift bulkhead, against a wall with the door looking across the roof
      let stair = null, stairTop = 0;
      if (P.stair && A > (west ? 110 : 55) && F >= (west ? 4 : 2) && rnd() < P.stair) {
        const big = west && F >= 9 ? 1.5 + rnd() * 0.6 : 1, small = A < 95 ? 0.72 : 1;
        const sx = (0.85 + rnd() * 0.35) * big * small, sz = (0.85 + rnd() * 0.4) * big * small, sy = (0.94 + rnd() * 0.16) * (big > 1 ? 1.25 : 1);
        const hx = 1.74 * sx, hz = 2.04 * sz;
        let ok = false, rot = 0;
        for (let k = 0; k < 3 && !ok; k++) {
          if (!edgeSpot(hz + 0.35, hx * 1.6)) continue;
          rot = Math.atan2(enx, enz);
          ok = fitsBox(px, pz, rot, hx, hz, 0.2);
        }
        if (!ok && spotBox(hx, hz, 0.5, ang)) { ok = true; rot = prot; }
        if (ok) { stair = put(T.stair, px, pz, rot, sx, sy, sz, b.wall ?? null); stairTop = 2.66 * sy; claim(px, pz, Math.max(hx, hz) * 0.9); }
      }

      // -- water tanks: on the stair-head slab, next to it, or anywhere clear
      if (P.tank) {
        const n = A < 60 ? (rnd() < 0.55 ? 1 : 0) : 1 + (A > 180 ? 1 : 0) + (F >= 5 && rnd() < 0.5 ? 1 : 0) + (A > 450 ? 1 : 0) + (rnd() < 0.12 ? 1 : 0);
        let onSlab = 0;
        for (let k = 0; k < n; k++) {
          if (P.tank < 1 && rnd() > P.tank) continue;
          let dia = 0.95 + rnd() * 0.6;
          const tall2 = 0.95 + rnd() * 0.25, col = pickTank();
          if (stair && onSlab < 2 && rnd() < 0.55) {
            dia = Math.min(dia, 1.25 * stair.sx);
            const lx = (onSlab === 0 ? -0.72 : 0.72) * stair.sx, lz = -0.7 * stair.sz, cs = Math.cos(stair.rot), sn = Math.sin(stair.rot);
            put(T.tank, stair.x + lx * cs + lz * sn, stair.z - lx * sn + lz * cs, rnd() * 6.28, dia, dia * tall2, dia, col, stairTop, stair);
            onSlab++;
          } else if (spot(dia * 0.56 + 0.7, dia * 0.6, stair)) {
            put(T.tank, px, pz, ang + ((rnd() * 4) | 0) * 1.5708, dia, dia * tall2, dia, col);
            claim(px, pz, dia * 0.6 + 0.2);
          }
        }
      }

      // -- starter bars at the corners of roofs that expect another storey
      if (P.rebar && F <= (P.brick ? 9 : 7) && ring.length <= 48 && rnd() < P.rebar * (b.estimated ? 1.2 : 0.8)) {
        const n = ring.length >> 1, s = 0.9 + rnd() * 0.3;
        let made = 0;
        for (let i = 0; i < n && made < 5; i++) {
          const h = (i + n - 1) % n, j = (i + 1) % n, x = ring[i * 2], z = ring[i * 2 + 1];
          let ux = ring[h * 2] - x, uz = ring[h * 2 + 1] - z, wx = ring[j * 2] - x, wz = ring[j * 2 + 1] - z;
          const lu = Math.hypot(ux, uz), lw = Math.hypot(wx, wz);
          if (lu < 1.8 || lw < 1.8) continue;
          ux /= lu; uz /= lu; wx /= lw; wz /= lw;
          if (Math.abs(ux * wz - uz * wx) < 0.5) continue;                       // not a real corner
          let dx = ux + wx, dz = uz + wz;
          const ld = Math.hypot(dx, dz) || 1;
          dx = (dx / ld) * 0.55; dz = (dz / ld) * 0.55;
          let qx = x + dx, qz = z + dz;
          if (!pip(qx, qz, ring)) { qx = x - dx; qz = z - dz; if (!pip(qx, qz, ring)) continue; }
          if (!apart(qx, qz, 0.3)) continue;
          put(T.rebar, qx, qz, ang, s, s * (0.85 + rnd() * 0.4), s, null);
          made++;
        }
      }

      // -- the first walls of the next storey
      if (P.brick && A > 90 && F <= 8 && rnd() < P.brick && spotBox(1.6, 1.0, 0.35, ang)) { put(T.brickwork, px, pz, prot + (rnd() < 0.5 ? Math.PI : 0), 1, 1, 1, null); claim(px, pz, 1.5); }

      // -- washing lines
      if (P.laundry && A > 45 && rnd() < P.laundry) {
        const n = 1 + (A > 220 && rnd() < 0.5 ? 1 : 0);
        for (let k = 0; k < n; k++) {
          const sx = A < 70 ? 0.55 + rnd() * 0.25 : 0.7 + rnd() * 0.6;
          if (!spotBox(2.05 * sx, 0.6, 0.5, ang)) continue;
          put(T.laundry, px, pz, prot + (rnd() < 0.5 ? Math.PI : 0), sx, 0.95 + rnd() * 0.15, 1, any(WASH));
          claim(px, pz, 1.3 * sx);
        }
      }

      // -- tin shade
      if (P.tin && A > 70 && rnd() < P.tin) {
        const s = 0.8 + rnd() * 0.45;
        if (spotBox(1.85 * s, 1.45 * s, 0.4, ang)) { put(T.tin, px, pz, prot, s, 0.95 + rnd() * 0.2, s, any(TIN)); claim(px, pz, 1.6 * s); }
      }

      // -- solar racks in rows, facing the equator
      if (P.solar && A > 80 && rnd() < P.solar) {
        const s = 0.75 + rnd() * 0.35, n = 1 + ((rnd() * Math.min(4, A / 120)) | 0);
        if (spotBox(1.75 * s, 1.0 * s, 0.6, faceEq, false)) {
          const x0 = px, z0 = pz, step = 2.5 * s;
          for (let k = 0; k < n; k++) {
            const x = x0 - Math.sin(faceEq) * step * k, z = z0 - Math.cos(faceEq) * step * k;
            if (k && !(apart(x, z, 1.2 * s) && fitsBox(x, z, faceEq, 1.75 * s, 1.0 * s, 0.6))) break;
            put(T.solar, x, z, faceEq, s, s, s, null);
            claim(x, z, 1.25 * s);
          }
        }
      }

      // -- satellite dishes
      if (P.dish) {
        const n = (rnd() < P.dish ? 1 : 0) + (rnd() < P.dish * 0.25 ? 1 : 0);
        for (let k = 0; k < n; k++) {
          const s = 0.8 + rnd() * 0.5, rot = dishAz + (rnd() - 0.5) * 0.3, col = any(DISH);
          if (stair && k === 0 && rnd() < 0.3) {
            const lx = 1.25 * stair.sx, lz = 1.5 * stair.sz, cs = Math.cos(stair.rot), sn = Math.sin(stair.rot);
            put(T.dish, stair.x + lx * cs + lz * sn, stair.z - lx * sn + lz * cs, rot, s, s, s, col, stairTop, stair);
          } else if (spot(1.0, 0.5)) { put(T.dish, px, pz, rot, s, s, s, col); claim(px, pz, 0.5); }
        }
      }

      // -- AC condensers in a row along a parapet
      if (P.ac && rnd() < P.ac) {
        const n = 1 + ((rnd() * 2) | 0) + (F >= 4 ? 1 : 0);
        if (edgeSpot(1.05, n * 1.15 + 0.6)) {
          const x0 = px, z0 = pz, rot = Math.atan2(enx, enz), ex = eex, ez = eez;
          for (let k = 0; k < n; k++) {
            const o = (k - (n - 1) / 2) * 1.15, x = x0 + ex * o, z = z0 + ez * o, s = 0.9 + rnd() * 0.25;
            if (!free(x, z, 0.7) || !apart(x, z, 0.45)) continue;
            put(T.ac, x, z, rot, s, s, s, null);
            claim(x, z, 0.5);
          }
        }
      }

      // -- pot plants along the parapets
      if (P.plants && rnd() < P.plants) {
        const n = 1 + ((rnd() * 2) | 0) + (A > 250 ? 1 : 0);
        for (let k = 0; k < n; k++) {
          const s = 0.8 + rnd() * 0.6;
          if (!edgeSpot(1.1, 2.4)) continue;
          const rot = Math.atan2(-eez, eex);
          if (!apart(px, pz, 0.8) || !fitsBox(px, pz, rot, 0.85 * s, 0.25, 0.7)) continue;
          put(T.plants, px, pz, rot + (rnd() < 0.5 ? Math.PI : 0), s, s * (0.85 + rnd() * 0.5), s, any(PLANT));
          claim(px, pz, 0.8 * s);
        }
      }

      // -- Europe / North America: plant on the roof
      if (P.hvac) {
        const n = A < 150 ? (rnd() < P.hvac * 0.3 ? 1 : 0) : rnd() < P.hvac ? 1 + Math.min(5, Math.floor(A / 400 + rnd() * 1.5)) : 0;
        for (let k = 0; k < n; k++) {
          const s = A < 150 ? 0.45 + rnd() * 0.15 : 0.8 + rnd() * 0.5;
          if (!spotBox(1.7 * s, 0.85 * s, 1.0, ang)) continue;
          put(T.hvac, px, pz, prot + (rnd() < 0.5 ? Math.PI : 0), s, s, s, null);
          claim(px, pz, 1.6 * s);
        }
      }
      if (P.vent && rnd() < P.vent) {
        const n = 1 + Math.min(3, Math.floor(A / 300 + rnd()));
        for (let k = 0; k < n; k++) if (spot(1.3, 0.9)) { const s = 0.8 + rnd() * 0.5; put(T.vent, px, pz, rnd() * 6.28, s, s, s, null); claim(px, pz, 0.9); }
      }
      if (P.sky && A > 90 && rnd() < P.sky) {
        const s = 0.8 + rnd() * 0.6, n = 1 + ((rnd() * 3) | 0);
        if (spotBox(0.85 * s, 0.6 * s, 1.0, ang)) {
          const x0 = px, z0 = pz, rot = prot, cs = Math.cos(rot), sn = Math.sin(rot), step = 2.3 * s;
          for (let k = 0; k < n; k++) {
            const x = x0 + cs * step * k, z = z0 - sn * step * k;
            if (k && !(apart(x, z, 0.8 * s) && fitsBox(x, z, rot, 0.85 * s, 0.6 * s, 1.0))) break;
            put(T.skylight, x, z, rot, s, s, s, null);
            claim(x, z, 0.9 * s);
          }
        }
      }
      if (P.hatch && !stair && rnd() < P.hatch && spot(1.2, 0.7)) { put(T.hatch, px, pz, ang, 1, 1, 1, null); claim(px, pz, 0.7); }
      if (P.antenna && rnd() < P.antenna * (F >= 5 ? 1.6 : 1)) {
        const s = 0.75 + rnd() * 0.5;
        if (stair && rnd() < 0.4) put(T.antenna, stair.x, stair.z, rnd() * 6.28, s, s, s, null, stairTop, stair);
        else if (spot(1.0, 0.4)) { put(T.antenna, px, pz, rnd() * 6.28, s, s, s, null); claim(px, pz, 0.4); }
      }
      if (P.tower && dense && F >= 5 && F <= 20 && A > 140 && rnd() < P.tower) {
        const s = 0.8 + rnd() * 0.35;
        if (spotBox(1.7 * s, 1.7 * s, 0.6, ang)) { put(T.tower, px, pz, prot, s, s, s, null); claim(px, pz, 1.8 * s); }
      }

      if (!rec.items.length) continue;
      total += rec.items.length;
      this.recs.set(b.id ?? b, rec);
      const key = Math.floor(cx / CELL) * 8192 + Math.floor(cz / CELL);
      let cell = this.cells.get(key);
      if (!cell) this.cells.set(key, cell = []);
      cell.push(rec);
      if (rec.d > 0) this.pending.add(rec);
    }
    this.stats.items = total;
  }

  // ---- reactions -------------------------------------------------------------------------------

  /** Items on a building's roof (ChunkedInstances items; `t` indexes the type). */
  itemsOf(b) { return this.recs.get(b?.id ?? b)?.items ?? []; }

  /** Bring one record in line with its building: roof height, damage, things torn off by wind. */
  _sync(rec, loud) {
    const b = rec.b, gone = b.state === 'destroyed' || b.state === 'gone';
    const d = gone ? 2 : b.damage ?? 0, y = roofY(b);
    rec.d = b.damage ?? 0; rec.s = b.state; rec.y = y;
    let hurt = false;
    for (const it of rec.items) {
      const t = TYPES[it.t], set = this.sets[it.t];
      const hide = (it.f & TORN) !== 0 || d > t.hide + it.th * t.span;
      if (hide !== it.hidden) {
        it.hidden = hide;
        this.stats.lost += hide ? 1 : -1;
        set.markDirty();
        if (hide && loud && !gone) this._throw(it, t);
      }
      const down = !!t.topple && !hide && ((it.f & BLOWN) !== 0 || d > t.topple + it.th * 0.2);
      if (down !== !!it.quat) {
        if (down) {
          let dx = rec.fx, dz = rec.fz;
          if (!(dx * dx + dz * dz > 1)) { const a = it.th * 6.2832; dx = Math.cos(a); dz = Math.sin(a); }
          // rotate about the horizontal axis that lays "up" over towards (dx, dz)
          it.quat = new THREE.Quaternion().setFromAxisAngle(_ax.set(dz, 0, -dx).normalize(), 1.42 + it.th * 0.25);
          if (loud && this._sfxWait <= 0 && this._near(it)) { this._sfxWait = 5; this.city.emit?.('sfx', { kind: 'crash', x: it.x, z: it.z, gain: 0.25 }); }
        } else it.quat = null;
        set.markDirty();
      }
      // a tank that stood on the stair head comes down with it
      const ny = y + (it.sup && !it.sup.hidden && !it.quat ? it.oy : 0) + (it.quat ? (t.lift ?? 0.5) * it.sx : 0);
      if (ny !== it.y) { it.y = ny; set.markDirty(); }
      if (it.hidden || it.quat) hurt = true;
    }
    if (hurt) this.touched.add(rec); else this.touched.delete(rec);
  }

  _restore(rec) {
    rec.fix = false; rec.fx = rec.fz = 0;
    for (const it of rec.items) it.f = 0;
    this._sync(rec, false);
  }

  /** Put every rooftop back as built (also what the `reset` event does). */
  restoreAll() {
    for (const rec of [...this.touched]) this._restore(rec);
  }

  _near(it) {
    const f = this.city.focus;
    return !!f && (this.city.camAlt ?? 0) < 1500 && Math.abs(it.x - f.x) < 450 && Math.abs(it.z - f.z) < 450;
  }

  _throw(it, t) {
    if (!t.bits || this._bits <= 0 || !this._near(it)) return;
    this._bits -= t.bits;
    const color = t.cloth ? CLOTH_C[(it.th * CLOTH_C.length) | 0] : t.kind ? null : it.color || null;
    this.city.debris?.spawn?.(it.x, it.y + 1, it.z, t.bits, t.kind || 'roof', 2.5 * it.sx, color);
  }

  /** Storm wind on one roof: light things tear away, the strongest gusts push tanks over. */
  _blow(rec, V, wx) {
    let hit = false;
    for (const it of rec.items) {
      if (it.hidden) continue;
      const t = TYPES[it.t];
      if (t.tear && V > t.tear + it.th * 10) { if (Math.random() < 0.35) { it.f |= TORN; hit = true; } }
      else if (t.toppleWind && !it.quat && V > t.toppleWind + it.th * 12 && Math.random() < 0.3) { it.f |= BLOWN; hit = true; }
    }
    if (!hit) return;
    const w = wx.windAt?.(rec.b.cx ?? 0, rec.b.cz ?? 0);
    if (w) { rec.fx = w.x; rec.fz = w.z; }
    this._sync(rec, true);
  }

  /** A few times per second, near the camera only. */
  _tick(running) {
    const city = this.city, f = city.focus;
    if (!f) return;
    this._bits = 18;                                   // debris pieces this module may throw until the next tick
    if (this._sfxWait > 0) this._sfxWait--;            // at most one crash sound every ~1.5 s

    // match the roofs' cloud shadow and wet darkening (items are only drawn around the view centre)
    const data = city.weatherTex?.image?.data, half = city.half;
    if (data && half > 0) {
      const ix = Math.min(63, Math.max(0, Math.floor(((f.x + half) / (2 * half)) * 64))), iz = Math.min(63, Math.max(0, Math.floor(((f.z + half) / (2 * half)) * 64)));
      const k = (iz * 64 + ix) * 4;
      this._dim = (1 - (data[k + 1] / 255) * 0.52) * (1 - (data[k + 2] / 255) * 0.2);
    }
    if ((city.camAlt ?? 0) > DRAW_ALT) return;

    const wx = city.weather;
    const windy = running && typeof wx?.windSpeedAt === 'function' && (wx.peakWind ?? 99) > 26;
    const R = 280, gx0 = Math.floor((f.x - R) / CELL), gx1 = Math.floor((f.x + R) / CELL), gz0 = Math.floor((f.z - R) / CELL), gz1 = Math.floor((f.z + R) / CELL);
    for (let gx = gx0; gx <= gx1; gx++) for (let gz = gz0; gz <= gz1; gz++) {
      const cell = this.cells.get(gx * 8192 + gz);
      if (!cell) continue;
      for (const rec of cell) {
        const b = rec.b;
        // safety net in case an edit reached the building without an event
        if ((b.damage ?? 0) !== rec.d || b.state !== rec.s || roofY(b) !== rec.y) this._sync(rec, true);
        if (!windy || rec.s === 'destroyed') continue;
        const V = wx.windSpeedAt(b.cx ?? 0, b.cz ?? 0) * (0.92 + Math.random() * 0.2) * (1 + Math.min(0.12, (b.floors ?? 1) * 0.01));
        if (V > 28) this._blow(rec, V, wx);
      }
    }
  }

  update(dt, simDt) {
    if (this.disposed) return;
    if (this._reset) { this._reset = false; this.restoreAll(); }
    if (this.pending.size) {
      for (const rec of this.pending) { if (rec.fix) this._restore(rec); else this._sync(rec, true); }
      this.pending.clear();
    }
    this.uDim.value += (this._dim - this.uDim.value) * Math.min(1, (dt || 0) * 3);
    for (const set of this.live) { set.update(); set.mesh.visible = set.mesh.count > 0; }
    this._acc += dt || 0;
    if (this._acc >= 0.3) { this._acc = 0; this._tick(simDt > 0); }
  }

  dispose() {
    this.disposed = true;
    for (const set of this.live) { set.dispose(); set.mesh.geometry.dispose(); }
    this.live.length = 0;
    this.mat.dispose(); this.clothMat.dispose(); this.atlas.dispose();
    this.recs.clear(); this.cells.clear(); this.pending.clear(); this.touched.clear();
  }
}
