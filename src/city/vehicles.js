// The vehicles: what each kind is, and how its bodywork is built (see lib/bodywork.js for the kit). Every kind
// comes in three levels of detail. Nose towards +z, wheels on y = 0, +x is the vehicle's left.
import * as THREE from 'three/webgpu';
import { M, Mesher, curve, lerp, mat, shell } from './lib/bodywork.js';

export const VEHICLES = {
  car: { name: 'Car', len: 4.3, w: 1.75, h: 1.45, a: 1.6, vmax: 40, horn: 'car', palette: [0xf2f2f0, 0xc9ccd1, 0x202226, 0x6e737a, 0x23406e, 0x8b1c1c, 0xe8e2d0, 0x3a5f47] },
  suv: { name: 'SUV', len: 4.8, w: 1.9, h: 1.8, a: 1.4, vmax: 40, horn: 'car', palette: [0xf2f2f0, 0x1a1c1f, 0x7a7f86, 0x4a2f22, 0x1f3552] },
  microbus: { name: 'Microbus', len: 4.9, w: 1.8, h: 2.0, a: 1.2, vmax: 30, horn: 'car', palette: [0xf2f2f0, 0xd9d9d6, 0x9fb0c2, 0x7a8f6a] },
  bus: { name: 'Bus', len: 10.8, w: 2.5, h: 3.1, a: 0.9, vmax: 22, horn: 'bus', palette: [0xb5261e, 0x1f7a3d, 0xe8e2d0, 0x1e4fa3, 0xd98a1f, 0x7a2f8a] },
  truck: { name: 'Truck', len: 7.6, w: 2.4, h: 2.9, a: 0.8, vmax: 20, horn: 'bus', palette: [0xd6a11c, 0x2a5aa8, 0xb9b9b4, 0x8a3b1a, 0x2f7f5a] },
  cng: { name: 'Auto-rickshaw', len: 2.7, w: 1.35, h: 1.7, a: 1.2, vmax: 12, horn: 'cng', palette: [0x2f8f4e, 0x2f8f4e, 0x1d6a8a, 0x3b3b3b] },
  rickshaw: { name: 'Cycle rickshaw', len: 2.6, w: 1.1, h: 1.75, a: 0.5, vmax: 3.6, horn: 'bell', palette: [0xc0392b, 0x1f6fb2, 0xd9a520, 0x2e8b57, 0x8e44ad, 0xe67e22] },
  moto: { name: 'Motorbike', len: 2.0, w: 0.75, h: 1.55, a: 2.2, vmax: 28, horn: 'bike', palette: [0x1c1c1e, 0xb5261e, 0x1e4fa3, 0xd9d9d6, 0xd98a1f] },
};

const { PI } = Math;
const ORANGE = mat(0.75, 0.2, 0.02, { gloss: 0.4 }), CREAM = mat(0.62, 0.58, 0.46, { gloss: 0.7 }), WHITE = mat(0.68, 0.69, 0.69, { gloss: 0.85 });
const VINYL = mat(0.09, 0.035, 0.025, { gloss: 0.4 }), CANVAS = mat(0.03, 0.032, 0.03, { gloss: 0.12 }), TARP = mat(0.045, 0.075, 0.06, { gloss: 0.18 }), PLANK = mat(0.23, 0.13, 0.06, { gloss: 0.15 });

/** Two wheels of an axle; wheels are left out for the car the player drives, which turns its own. */
function axle(B, z, r, track, w, style, wheels) {
  B.axles.push({ z, r, w: track, tyre: w, style });
  if (!wheels) return;
  if (B.q === 2 && track > 0.3) track += 0.07;          // no wheel arches that far away: the tyres stand proud instead
  if (track < 0.3) B.roller(0, r, z, r, w, 1, style);
  else for (const k of [1, -1]) B.roller(k * (track / 2 - w / 2), r, z, r, w, k, style);
}

/** Saloon and off-roader: a lower body with bonnet and boot, and a glasshouse standing on it. */
function car(B, t, suv, wheels) {
  const f = t.len / 2, r = -f, W = t.w, H = t.h;
  const wr = suv ? 0.37 : 0.325, g = suv ? 0.27 : 0.185, belt = suv ? 1.1 : 0.93, zf = f - (suv ? 0.88 : 0.82), zr = r + (suv ? 0.92 : 0.9);
  const cowl = f - (suv ? 1.28 : 1.12), nose = suv ? 0.96 : 0.72;
  const body = shell({
    z0: r, z1: f, w: W, bottom: g,
    top: curve(suv ? [[r, belt + 0.02], [cowl - 0.3, belt], [cowl, belt - 0.005], [f - 0.45, nose + 0.05], [f, nose - 0.03]] : [[r, belt - 0.02], [r + 0.5, belt + 0.035], [cowl - 0.4, belt], [cowl, belt - 0.015], [f - 0.5, nose + 0.06], [f, nose - 0.05]]),
    sec: curve([[g, 0.93], [g + 0.12, 0.975], [belt * 0.58, 0.985], [belt * 0.74, 1], [belt * 0.8, 0.988], [belt, 0.93]]),
    taper: curve([[r, 0.94], [r + 1.1, 1], [f - 1.2, 1], [f, 0.93]]),
    lf: 0.62, nf: suv ? 3 : 2.5, lr: 0.42, nr: 3.2, edge: suv ? 0.06 : 0.055, crown: 0.045, roundF: suv ? 0.05 : 0.04, roundR: 0.03, flare: 0.022,
    rakeF: curve([[g, -0.09], [g + 0.16, 0], [nose * 0.62, 0], [nose, -0.09]]), rakeR: curve([[g, 0.12], [g + 0.2, 0], [belt * 0.72, 0.01], [belt, 0.07]]),
    arches: [zf, zr].map((z) => ({ z, y: wr, r: wr + (suv ? 0.065 : 0.05) })),
  });
  B.skin(body);
  const back = suv ? r + 0.06 : r + 0.42, lean = suv ? 0.42 : 0.95;
  const roof = shell({
    z0: back, z1: cowl + 0.06, w: W * 0.915, bottom: belt - 0.06, top: curve([[back, H - (suv ? 0.05 : 0.06)], [back + 1.3, H - 0.005], [cowl - 1.0, H], [cowl, H - 0.05]]),
    sec: curve([[belt - 0.06, 1], [belt + 0.12, 0.965], [H, suv ? 0.84 : 0.78]]), lf: 1.15, nf: 4.2, lr: suv ? 0.75 : 1.15, nr: suv ? 5 : 4.2, edge: 0.075, crown: 0.035,
    rakeF: curve([[belt - 0.06, 0], [belt + 0.1, -0.2], [H, suv ? -0.86 : -0.98]]), rakeR: curve([[belt - 0.06, 0], [H, lean * (suv ? 1 : 0.92)]]),
  });
  B.skin(roof, M.paint, { floor: false, ao: false, side: B.lod(6, 2, 1), len: B.lod(8, 2, 1), ends: B.lod(9, 4, 2) });

  // glass: windscreen, rear window, side windows set in a black surround
  const gt = H - 0.085, gb = belt + 0.035;
  B.face(roof, 1, -1.03, 1.03, gb - 0.03, gt + 0.03, M.seal, { nu: B.lod(14, 6, 2), nv: B.lod(6, 3, 1) });
  B.face(roof, 1, -0.99, 0.99, gb, gt + 0.015, M.glass, { nu: B.lod(14, 6, 2), nv: B.lod(6, 3, 1), up: 2 });
  B.face(roof, -1, -1.0, 1.0, gb + 0.02, gt, M.glass, { nu: B.lod(14, 6, 2), nv: B.lod(6, 3, 1), cut: 0.05 });
  const s0 = back + (suv ? 0.3 : 0.52), s1 = cowl - 0.44, post = cowl - 1.32;
  B.flank(roof, s0, s1, gb - 0.02, gt + 0.012, M.seal, { nu: B.lod(16, 6, 2), cut: 0.07 });
  if (B.q < 2) for (const [a, b] of suv ? [[s0 + 0.03, r + 0.95], [r + 1.02, post - 0.04], [post + 0.04, s1 - 0.03]] : [[s0 + 0.03, post - 0.04], [post + 0.04, s1 - 0.03]]) B.flank(roof, a, b, gb, gt - 0.008, M.glass, { up: 2, cut: 0.045 });
  else B.flank(roof, s0, s1, gb, gt, M.glass, { up: 2 });

  // nose
  const y = (k) => g + (nose - g) * k;
  B.face(body, 1, -0.62, 0.62, y(0.56), y(0.8), M.dark, { cut: 0.12 });
  if (B.q === 0) for (let i = 0; i < 4; i++) B.face(body, 1, -0.6, 0.6, y(0.585 + i * 0.055), y(0.605 + i * 0.055), i === 3 ? M.chrome : M.steel, { up: 3, nv: 1 });
  B.face(body, 1, -0.085, 0.085, y(0.61), y(0.745), M.chrome, { up: 4, cut: 0.05, nu: 4, nv: 2 });
  B.face(body, 1, 0.68, 1.27, (a) => y(0.6 + 0.08 * (a - 0.68)), (a) => y(0.83 + 0.07 * (a - 0.68)), M.lens, { both: true, cut: 0.09 });
  B.face(body, 1, 0.74, 0.93, y(0.645), y(0.8), M.lamp, { both: true, up: 2, cut: 0.07 });
  if (B.q < 2) {
    B.face(body, 1, 0.98, 1.1, y(0.67), y(0.81), M.lamp, { both: true, up: 2, cut: 0.05 });
    B.face(body, 1, 1.13, 1.22, y(0.69), y(0.83), M.amber, { both: true, up: 2, cut: 0.03 });
    B.face(body, 1, -0.75, 0.75, y(0.13), y(0.36), M.dark, { cut: 0.15 });
    B.face(body, 1, 0.86, 1.12, y(0.17), y(0.33), M.plastic, { both: true, cut: 0.06 });
    B.face(body, 1, 0.93, 1.04, y(0.19), y(0.31), M.lamp, { both: true, up: 2, cut: 0.05 });
    B.face(body, 1, -0.24, 0.24, y(0.36), y(0.52), M.plate, { up: 3, nu: 2, nv: 1 });
  }
  B.face(body, 1, -1.35, 1.35, g + 0.005, y(0.08), M.plastic, { nu: B.lod(16, 6, 2), nv: 1 });
  // tail
  const ty = (k) => g + (belt - g) * k;
  B.face(body, -1, suv ? 0.95 : 0.72, 1.36, ty(0.66), ty(0.9), M.tail, { both: true, cut: 0.1 });
  if (B.q < 2) {
    B.face(body, -1, 1.02, 1.2, ty(0.69), ty(0.755), M.amber, { both: true, up: 2, cut: 0.03 });
    B.face(body, -1, -0.26, 0.26, ty(0.62), ty(0.76), M.plate, { up: 2, nu: 2, nv: 1 });
    B.face(body, -1, -0.5, 0.5, ty(0.8), ty(0.835), M.chrome, { up: 2, nv: 1 });
    B.face(body, -1, 1.0, 1.2, ty(0.2), ty(0.25), M.tail, { both: true, up: 2, nv: 1 });
  }
  B.face(body, -1, -1.35, 1.35, g + 0.005, ty(0.17), M.plastic, { nu: B.lod(16, 6, 2), nv: B.lod(2, 1, 1) });
  // sills; the off-roader also wears black lips round the wheels
  B.flank(body, zr + wr + 0.07, zf - wr - 0.07, g + 0.004, g + (suv ? 0.12 : 0.05), M.plastic, { nv: 1 });
  if (suv && B.q < 2) for (const a of body.arches) for (const k of [1, -1]) B.sheet((u, v) => {
    const p = lerp(-0.2, PI + 0.2, u), R = lerp(a.r, a.r + 0.06, v), z = a.z + R * Math.cos(p), h = Math.max(g, a.y + R * Math.sin(p)), q = body.side(z, h, k);
    q[0] += k * (v < 0.99 ? 0.014 : 0.003); return q;
  }, B.lod(18, 8, 4), 1, M.plastic, { ref: [0, 0.4, a.z] });

  // doors, mirrors, handles, wipers
  const door = cowl - 0.36, low = g + 0.1, rear = zr + (suv ? 0.34 : 0.3);
  B.seams(body, [[[door, belt - 0.03], [door + 0.02, belt * 0.6], [door - 0.03, low]], [[post, belt - 0.03], [post, low]], [[rear, belt - 0.03], [rear + 0.08, wr + 0.42], [rear + 0.3, low + 0.1], [rear + 0.32, low]], [[door - 0.03, low], [rear + 0.32, low]],
    [[f - 0.42, nose * 0.5], [f - 0.42, nose - 0.02]]]);
  if (B.q === 0) {
    for (const k of [0.8, -0.8]) B.sheet((u, v) => { const p = body.over(lerp(f - 0.16, cowl + 0.02, u), k + (v - 0.5) * 0.012); p[1] += 0.003; return p; }, 8, 1, M.gap, { ref: [0, -9, 0] });
    for (const z of [post - 0.2, rear + 0.17]) B.flank(body, z, z + 0.17, belt * 0.835, belt * 0.835 + 0.026, suv ? M.plastic : M.paint, { up: 7, cut: 0.012, nv: 2 });
    for (const x of [0.12, -0.42]) B.tube([[x + 0.3, belt + 0.02, cowl + 0.06], [x, belt + 0.055, cowl - 0.02], [x - 0.24, belt + 0.075, cowl - 0.03]], 0.007, M.dark, { n: 4 });
    B.tube([[0.42, g + 0.03, r + 0.3], [0.42, g + 0.03, r + 0.03]], 0.028, M.steel, { mirror: false });
  }
  if (B.q < 2) for (const k of [1, -1]) {
    const x = k * (W * 0.5 + 0.075), z = cowl - 0.42, q = B.lod(12, 6, 0);
    B.ball(x, belt + 0.09, z, 0.105, 0.068, 0.07, M.paint, { n: q });
    B.box(x - 0.08, x + 0.08, belt + 0.045, belt + 0.135, z - 0.068, z - 0.062, M.glass);
    B.tube([[x - k * 0.05, belt + 0.05, z], [k * (W * 0.45), belt + 0.01, z + 0.03]], 0.02, M.plastic);
  }
  if (suv) {
    const pts = [[0.62, H - 0.045, back + 0.55], [0.62, H + 0.045, back + 0.68], [0.62, H + 0.05, cowl - 1.2], [0.62, H - 0.02, cowl - 1.05]];
    if (B.q < 2) B.tube(pts, 0.017, M.steel, { mirror: true });
  }
  axle(B, zf, wr, W - 0.02, suv ? 0.245 : 0.205, 'alloy', wheels);
  axle(B, zr, wr, W - 0.02, suv ? 0.245 : 0.205, 'alloy', wheels);
}

/** One-box van: the windscreen carries on from a stubby nose. */
function microbus(B, t, wheels) {
  const f = t.len / 2, r = -f, W = t.w, H = t.h, g = 0.24, wr = 0.33, belt = 1.1, zf = f - 0.88, zr = r + 0.98;
  const s = shell({
    z0: r, z1: f, w: W, bottom: g, top: curve([[r, H - 0.03], [r + 0.8, H], [f - 1.6, H], [f, H - 0.06]]), sec: curve([[g, 0.95], [0.4, 0.99], [0.75, 1], [belt, 0.985], [H, 0.86]]),
    lf: 1.35, nf: 4.4, lr: 0.4, nr: 4.5, edge: 0.13, crown: 0.04, flare: 0.016,
    rakeF: curve([[g, -0.07], [0.42, 0], [0.72, -0.03], [0.98, -0.16], [1.12, -0.3], [H, -1.08]]), rakeR: curve([[g, 0.06], [0.45, 0], [belt, 0.02], [H, 0.16]]),
    arches: [zf, zr].map((z) => ({ z, y: wr, r: wr + 0.05 })),
  });
  B.skin(s, M.paint, { side: B.lod(14, 6, 2), ends: B.lod(11, 5, 3) });
  const gb = belt + 0.03, gt = H - 0.2;
  B.face(s, 1, -1.02, 1.02, gb + 0.02, gt + 0.05, M.seal, { nu: B.lod(14, 6, 2), nv: B.lod(7, 3, 1) });
  B.face(s, 1, -0.98, 0.98, gb + 0.05, gt + 0.03, M.glass, { nu: B.lod(14, 6, 2), nv: B.lod(7, 3, 1), up: 2 });
  B.face(s, -1, -0.95, 0.95, gb, gt, M.glass, { cut: 0.06, nu: B.lod(12, 5, 2) });
  const w0 = r + 0.36, w1 = f - 0.72, cuts = [w0, r + 1.5, r + 2.75, f - 1.32, w1];
  B.flank(s, w0 - 0.02, w1, gb - 0.02, gt + 0.02, M.seal, { nu: B.lod(16, 6, 2), cut: 0.07 });
  if (B.q < 2) cuts.slice(0, 4).forEach((z, i) => B.flank(s, z + 0.025, cuts[i + 1] - 0.025, gb, gt, M.glass, { up: 2, cut: 0.05 }));
  else B.flank(s, w0, w1, gb, gt, M.glass, { up: 2 });
  B.face(s, 1, -0.66, 0.66, 0.62, 0.79, M.dark, { cut: 0.1 });
  if (B.q === 0) for (let i = 0; i < 3; i++) B.face(s, 1, -0.64, 0.64, 0.645 + i * 0.05, 0.665 + i * 0.05, M.chrome, { up: 3, nv: 1 });
  B.face(s, 1, 0.72, 1.22, 0.62, 0.84, M.lens, { both: true, cut: 0.12 });
  B.face(s, 1, 0.78, 1.0, 0.65, 0.81, M.lamp, { both: true, up: 2, cut: 0.08 });
  B.face(s, 1, -1.35, 1.35, g + 0.01, 0.34, M.plastic, { nu: B.lod(16, 6, 2), nv: 2 });
  B.face(s, -1, 1.12, 1.38, 0.72, 1.06, M.tail, { both: true, cut: 0.05 });
  B.face(s, -1, -1.35, 1.35, g + 0.01, 0.46, M.plastic, { nu: B.lod(16, 6, 2), nv: 2 });
  if (B.q < 2) {
    B.face(s, 1, 1.05, 1.17, 0.66, 0.81, M.amber, { both: true, up: 2, cut: 0.04 });
    B.face(s, 1, -0.6, 0.6, 0.36, 0.5, M.dark, { cut: 0.1 });
    B.face(s, 1, -0.24, 0.24, 0.45, 0.57, M.plate, { up: 3, nu: 2, nv: 1 });
    B.face(s, -1, -0.24, 0.24, 0.72, 0.85, M.plate, { up: 2, nu: 2, nv: 1 });
    B.face(s, -1, 1.14, 1.36, 0.76, 0.83, M.amber, { both: true, up: 2, nv: 1 });
    for (const k of [1, -1]) {
      B.box(k * (W / 2 + 0.1) - 0.08, k * (W / 2 + 0.1) + 0.08, belt + 0.06, belt + 0.3, f - 0.86, f - 0.78, M.plastic, 0.035);
      B.tube([[k * (W / 2 + 0.06), belt + 0.08, f - 0.82], [k * (W / 2 - 0.03), belt + 0.02, f - 0.78]], 0.016, M.plastic);
    }
  }
  const d = f - 1.32, low = g + 0.09;
  B.seams(s, [[[f - 0.68, belt], [f - 0.62, 0.72]], [[d, belt], [d, low]], [[d - 1.02, belt], [d - 1.02, low]], [[d, low], [d - 1.02, low]], [[r + 0.5, 0.92], [d - 1.02, 0.92]], [[r + 0.24, belt], [r + 0.24, 0.5]]]);
  if (B.q === 0) for (const z of [d + 0.06, d - 0.16]) B.flank(s, z, z + 0.15, 0.93, 0.955, M.plastic, { up: 7, cut: 0.01, nv: 2 });
  axle(B, zf, wr, W - 0.02, 0.195, 'alloy', wheels);
  axle(B, zr, wr, W - 0.02, 0.195, 'alloy', wheels);
}

function bus(B, t, wheels) {
  const f = t.len / 2, r = -f, W = t.w, H = t.h, g = 0.36, wr = 0.5, gb = 1.42, gt = 2.42, zf = f - 2.45, zr = r + 2.9;
  const s = shell({
    z0: r, z1: f, w: W, bottom: g, top: H - 0.12, sec: curve([[g, 0.97], [0.6, 1], [gb, 1], [H, 0.955]]), lf: 0.5, nf: 4, lr: 0.35, nr: 4.5, edge: 0.2, crown: 0.05, flare: 0.012, roundF: 0.1, roundR: 0.05,
    rakeF: curve([[g, -0.04], [0.8, 0], [1.3, -0.02], [H, -0.3]]), rakeR: curve([[g, 0.05], [0.7, 0], [H, 0.12]]), arches: [zf, zr].map((z) => ({ z, y: wr, r: wr + 0.09 })),
  });
  B.skin(s, M.paint, { side: B.lod(12, 5, 2) });
  // livery: pale window band and a sweeping stripe
  B.flank(s, r + 0.4, f - 0.55, gb - 0.12, gt + 0.12, WHITE, { nu: B.lod(12, 4, 1), nv: 1 });
  B.flank(s, r + 0.5, f - 0.6, (z) => 0.92 + 0.02 * z, (z) => 1.04 + 0.035 * z, CREAM, { nu: B.lod(16, 6, 1), nv: 1, up: 1.4 });
  const n = 7, a = r + 0.55, b = f - 1.75, step = (b - a) / n;
  B.flank(s, a, b, gb, gt, M.seal, { up: 2, nu: B.lod(12, 4, 1), nv: 1, cut: B.q ? 0 : 0.05 });
  for (let i = 0; i < (B.q === 2 ? 0 : n); i++) {
    B.flank(s, a + i * step + 0.04, a + (i + 1) * step - 0.04, gb + 0.04, gt - 0.04, M.glass, { up: 3, nu: 2, nv: 2, cut: 0.05 });
    if (B.q === 0) { B.flank(s, a + (i + 0.5) * step - 0.012, a + (i + 0.5) * step + 0.012, gb + 0.04, gt - 0.04, M.alloy, { up: 4, nu: 1, nv: 1 }); B.flank(s, a + i * step + 0.04, a + (i + 1) * step - 0.04, gt - 0.32, gt - 0.3, M.alloy, { up: 4, nu: 1, nv: 1 }); }
  }
  if (B.q === 2) B.flank(s, a, b, gb + 0.04, gt - 0.04, M.glass, { up: 3 });
  // folding door on the left, driver's window on the right
  B.flank(s, f - 1.65, f - 0.72, 0.5, gt + 0.04, M.seal, { sides: [1], up: 3, nu: 2 });
  if (B.q < 2) for (const z of [f - 1.62, f - 1.17]) B.flank(s, z, z + 0.42, 0.62, gt - 0.02, M.glass, { sides: [1], up: 4, nu: 2, cut: 0.04 });
  B.flank(s, f - 1.6, f - 0.7, gb - 0.1, gt, M.glass, { sides: [-1], up: 3, nu: 2, cut: 0.08 });
  // front
  B.face(s, 1, -1.14, 1.14, 1.2, 2.56, M.seal, { nu: B.lod(16, 8, 2), nv: B.lod(6, 3, 1), cut: 0.05 });
  B.face(s, 1, -1.1, 1.1, 1.25, 2.52, M.glass, { nu: B.lod(16, 8, 2), nv: B.lod(6, 3, 1), up: 2, cut: 0.05 });
  B.face(s, 1, -0.75, 0.75, 2.6, 2.83, M.dark, { up: 2, cut: 0.05 });
  B.face(s, 1, -0.6, 0.6, 2.66, 2.77, ORANGE_SIGN, { up: 3, nv: 1 });
  B.face(s, 1, -1.35, 1.35, g + 0.01, 0.62, M.plastic, { nu: B.lod(16, 8, 2), nv: 2, up: 3 });
  B.face(s, 1, 0.6, 1.08, 0.72, 0.94, M.lens, { both: true, cut: 0.1 });
  B.face(s, 1, 0.64, 0.8, 0.75, 0.91, M.lamp, { both: true, up: 2, cut: 0.06 });
  B.face(s, -1, -0.95, 0.95, 1.55, 2.4, M.glass, { cut: 0.06, nu: B.lod(10, 4, 2) });
  B.face(s, -1, 1.02, 1.2, 0.75, 1.25, M.tail, { both: true, cut: 0.03 });
  B.face(s, -1, -1.35, 1.35, g + 0.01, 0.6, M.plastic, { nu: B.lod(16, 8, 2), nv: 2, up: 3 });
  if (B.q < 2) {
    B.face(s, 1, 0.84, 1.0, 0.76, 0.9, M.lamp, { both: true, up: 2, cut: 0.05 });
    B.face(s, 1, 1.02, 1.07, 0.76, 0.9, M.amber, { both: true, up: 2, nu: 2, nv: 1 });
    B.face(s, 1, -0.5, 0.5, 0.74, 0.96, M.dark, { cut: 0.08 });
    for (let i = 0; i < 4; i++) { B.face(s, 1, -0.48, 0.48, 0.77 + i * 0.05, 0.785 + i * 0.05, M.chrome, { up: 2.5, nv: 1 }); B.face(s, -1, -0.7, 0.7, 0.8 + i * 0.09, 0.84 + i * 0.09, M.dark, { nv: 1 }); }
    B.face(s, 1, -0.16, 0.16, 0.42, 0.54, M.plate, { up: 5, nu: 2, nv: 1 });
    B.face(s, -1, -0.16, 0.16, 0.64, 0.76, M.plate, { up: 4, nu: 2, nv: 1 });
    B.face(s, -1, 1.02, 1.2, 0.95, 1.05, M.amber, { both: true, up: 2, nv: 1 });
    for (const k of [1, -1]) {
      B.tube([[k * 1.08, 2.62, f - 0.42], [k * 1.33, 2.62, f - 0.02], [k * 1.36, 2.4, f + 0.02]], 0.02, M.plastic);
      B.box(k * 1.36 - 0.1, k * 1.36 + 0.1, 1.95, 2.42, f - 0.03, f + 0.06, M.plastic, 0.04);
    }
    B.box(-0.75, 0.75, H - 0.12, H + 0.12, r + 3.4, r + 5.6, WHITE, 0.1);
    for (const z of [r + 1.6, f - 2.4]) B.box(-0.35, 0.35, H - 0.1, H + 0.02, z, z + 0.7, WHITE, 0.04);
  } else B.box(-0.75, 0.75, H - 0.12, H + 0.12, r + 3.4, r + 5.6, WHITE);
  if (B.q === 0) {
    B.seams(s, [[[r + 0.4, 0.66], [zr - 0.62, 0.66]], [[zr + 0.62, 0.66], [zf - 0.62, 0.66]], ...[1.0, 2.1, 3.2].map((d) => [[zr + d, 0.4], [zr + d, 1.28]])], 0.01);
    for (const x of [0.5, -0.5]) B.tube([[x + 0.4, 1.24, f + 0.01], [x, 1.3, f + 0.025], [x - 0.05, 1.95, f - 0.12]], 0.012, M.dark, { n: 4 });
  }
  axle(B, zf, wr, W - 0.04, 0.28, 'steel', wheels);
  axle(B, zr, wr, W - 0.04, 0.42, 'steel', wheels);
}
const ORANGE_SIGN = mat(0.75, 0.3, 0.03, { gloss: 0.2, glow: 1 });

/** Goods truck: forward-control cab and a planked body under a tarpaulin. */
function truck(B, t, wheels) {
  const f = t.len / 2, r = -f, W = t.w, H = t.h, wr = 0.5, cab = f - 2.05, zf = f - 1.12;
  const s = shell({
    z0: cab, z1: f, w: W * 0.955, bottom: 0.56, top: 2.46, sec: curve([[0.56, 0.98], [0.9, 1], [1.5, 0.99], [2.5, 0.9]]), lf: 0.4, nf: 4, lr: 0.16, nr: 5, edge: 0.12, crown: 0.05, roundF: 0.08, flare: 0.02,
    rakeF: curve([[0.56, -0.03], [0.95, 0], [1.45, -0.03], [2.5, -0.3]]), rakeR: 0, arches: [{ z: zf, y: wr, r: wr + 0.1 }],
  });
  B.skin(s, M.paint, { side: B.lod(12, 5, 2), len: B.lod(8, 3, 1), ends: B.lod(7, 4, 2) });
  B.face(s, 1, -1.1, 1.1, 1.42, 2.24, M.seal, { nu: B.lod(12, 6, 2), nv: B.lod(4, 2, 1), cut: 0.06 });
  B.face(s, 1, -1.05, 1.05, 1.47, 2.2, M.glass, { nu: B.lod(12, 6, 2), nv: B.lod(4, 2, 1), up: 2, cut: 0.06 });
  B.flank(s, cab + 0.42, f - 0.42, 1.42, 2.16, M.seal, { cut: 0.1 });
  B.flank(s, cab + 0.46, f - 0.47, 1.46, 2.12, M.glass, { up: 2, cut: 0.09 });
  B.face(s, 1, -0.62, 0.62, 0.98, 1.3, M.dark, { cut: 0.05 });
  B.face(s, 1, 0.68, 0.98, 0.94, 1.2, M.chrome, { both: true, cut: 0.1 });
  B.face(s, 1, 0.71, 0.95, 0.965, 1.175, M.lamp, { both: true, up: 2, cut: 0.11 });
  if (B.q < 2) {
    for (let i = 0; i < 4; i++) B.face(s, 1, -0.6, 0.6, 1.01 + i * 0.075, 1.04 + i * 0.075, M.chrome, { up: 2.5, nv: 1 });
    B.face(s, 1, 1.02, 1.12, 0.98, 1.16, M.amber, { both: true, up: 2, nu: 2 });
    B.face(s, 1, -0.95, 0.95, 2.27, 2.42, CREAM, { nv: 1 });
    for (const k of [1, -1]) {
      B.tube([[k * 1.08, 2.2, f - 0.5], [k * 1.3, 2.15, f - 0.12], [k * 1.32, 1.65, f - 0.1]], 0.016, M.steel);
      B.box(k * 1.32 - 0.09, k * 1.32 + 0.09, 1.62, 2.02, f - 0.13, f - 0.06, M.plastic, 0.035);
      B.box(k > 0 ? 0.86 : -1.12, k > 0 ? 1.12 : -0.86, 0.42, 0.52, cab + 0.2, cab + 0.62, M.steel);
    }
  }
  B.box(-1.16, 1.16, 0.44, 0.72, f - 0.1, f + 0.1, M.steel, 0.06);
  B.seams(s, [[[cab + 0.34, 2.24], [cab + 0.34, 0.66]], [[f - 0.36, 1.42], [f - 0.36, 1.16]]], 0.012);
  if (B.q === 0) {
    B.flank(s, cab + 0.42, cab + 0.58, 1.25, 1.285, M.chrome, { up: 6, nv: 1 });
    for (const x of [0.5, -0.35]) B.tube([[x + 0.3, 1.44, f + 0.0], [x, 1.52, f - 0.02], [x - 0.3, 1.56, f - 0.03]], 0.01, M.dark, { n: 4 });
    B.face(s, 1, -0.2, 0.2, 0.86, 0.96, M.plate, { up: 3, nu: 2, nv: 1 });
  }
  // chassis
  const bed = cab - 0.14, y0 = 1.12, y1 = 2.12;
  for (const k of [0.42, -0.42]) B.box(k - 0.05, k + 0.05, 0.72, 0.96, r + 0.15, cab + 0.2, M.plastic);
  B.box(-W / 2, W / 2, 0.98, y0, r, bed, M.plastic);
  if (B.q < 2) {
    B.tube([[0.98, 0.68, bed - 1.15], [0.98, 0.68, bed - 0.25]], 0.25, M.steel, { n: this_n(B, 16) });
    B.box(-1.14, -0.72, 0.5, 0.92, bed - 0.95, bed - 0.35, M.plastic, 0.03);
    for (const k of [1, -1]) B.box(k > 0 ? 0.66 : -1.18, k > 0 ? 1.18 : -0.66, 0.34, 0.98, r + 0.62, r + 0.64, M.dark);
    B.box(-1.12, 1.12, 0.52, 0.62, r + 0.02, r + 0.1, M.steel);
  }
  for (const k of [1, -1]) { const a = k > 0 ? 0.72 : -1.12; B.box(a, a + 0.4, 0.78, 0.92, r - 0.02, r + 0.02, M.tail); }
  // planked body: painted boards between steel posts
  const boards = B.lod(5, 3, 1), h = (y1 - y0) / boards, gap = B.q === 2 ? 0 : 0.012;
  for (let i = 0; i < boards; i++) {
    const a = y0 + i * h + gap, b = y0 + (i + 1) * h - gap, m = boards === 1 || i === 1 || i === boards - 1 ? M.matte : i === 2 ? CREAM : PLANK;
    for (const k of [1, -1]) B.box(k > 0 ? W / 2 - 0.05 : -W / 2, k > 0 ? W / 2 : -W / 2 + 0.05, a, b, r, bed, m);
    B.box(-W / 2 + 0.05, W / 2 - 0.05, a, b, r, r + 0.05, m); B.box(-W / 2 + 0.05, W / 2 - 0.05, a, b, bed - 0.05, bed, m);
  }
  if (B.q < 2) {
    B.box(-W / 2 + 0.06, W / 2 - 0.06, y0, y1 - 0.1, r + 0.06, bed - 0.06, M.dark);
    const posts = 6;
    for (let i = 0; i <= posts; i++) { const z = lerp(r + 0.05, bed - 0.05, i / posts); for (const k of [1, -1]) B.box(k > 0 ? W / 2 - 0.01 : -W / 2 - 0.035, k > 0 ? W / 2 + 0.035 : -W / 2 + 0.01, 1.0, y1 + 0.03, z - 0.035, z + 0.035, M.steel); }
    for (const x of [-0.8, 0, 0.8]) B.box(x - 0.035, x + 0.035, 1.0, y1 + 0.03, r - 0.035, r + 0.01, M.steel);
  }
  // tarpaulin roped over the load
  const L = bed - r, sag = (z, x) => 0.035 * Math.sin(z * 4.1 + x * 2) + 0.03 * Math.sin(z * 9.3 - x * 5);
  B.sheet((u, v) => {
    const a = (u - 0.5) * PI, z = r - 0.03 + v * (L + 0.06), e = Math.sin(v * PI) ** 0.3, x = Math.sin(a) * (W / 2 + 0.03), c = Math.max(0, Math.cos(a)) ** 0.55;
    return [x, y1 - 0.12 + c * ((H - y1 + 0.1) * (0.35 + 0.65 * e)) + sag(z, x) * c, z];
  }, B.lod(18, 10, 4), B.lod(22, 10, 3), TARP, { ref: [0, 1.4, (r + bed) / 2] });
  if (B.q === 0) for (let i = 1; i < 6; i++) { const z = r + (L * i) / 6; B.tube(Array.from({ length: 11 }, (_, j) => { const a = (j / 10 - 0.5) * PI, x = Math.sin(a) * (W / 2 + 0.045), c = Math.max(0, Math.cos(a)) ** 0.55; return [x, y1 - 0.11 + c * (H - y1 + 0.1) + sag(z, x) * c + 0.012, z]; }), 0.011, PLANK, { n: 4 }); }
  axle(B, zf, wr, W - 0.04, 0.28, 'steel', wheels);
  axle(B, r + 1.35, wr, W - 0.02, 0.46, 'steel', wheels);
  axle(B, r + 2.45, wr, W - 0.02, 0.46, 'steel', wheels);
}
const this_n = (B, n) => (B.q ? n >> 1 : n);

/** Three-wheeled auto-rickshaw: rounded cowl, open sides, canvas hood, caged passenger bench. */
function cng(B, t, wheels, driver) {
  const f = t.len / 2, r = -f, W = t.w, H = t.h, wr = 0.235, zr = r + 0.48, zf = f - 0.33;
  const tub = shell({
    z0: r, z1: -0.28, w: W, bottom: 0.27, top: curve([[r, 0.9], [-0.7, 0.98], [-0.28, 0.86]]), sec: curve([[0.27, 0.95], [0.5, 1], [0.98, 0.96]]), lf: 0.12, nf: 5, lr: 0.32, nr: 3, edge: 0.05, crown: 0.02, flare: 0.015,
    rakeR: curve([[0.27, 0.05], [0.5, 0], [0.98, 0.05]]), arches: [{ z: zr, y: wr, r: wr + 0.06 }],
  });
  B.skin(tub, M.paint, { len: B.lod(8, 3, 1) });
  const cowl = shell({
    z0: 0.5, z1: f, w: 1.12, bottom: curve([[0.5, 0.3], [0.8, 0.42], [f, 0.52]]), top: curve([[0.5, 0.98], [0.75, 0.99], [f, 0.9]]), sec: curve([[0.3, 0.94], [0.7, 1], [1, 0.9]]), lf: 0.75, nf: 2.2, lr: 0.05, nr: 6, edge: 0.07, crown: 0.02, roundF: 0.05,
    rakeF: curve([[0.4, -0.12], [0.62, 0], [0.99, -0.34]]),
  });
  B.skin(cowl, M.paint, { floor: false, len: B.lod(3, 1, 1) });
  B.box(-0.58, 0.58, 0.27, 0.34, -0.35, 0.6, M.plastic);
  // hood on its bows
  const hood = shell({
    z0: r + 0.02, z1: 0.62, w: W * 0.97, bottom: curve([[r, 0.9], [-0.86, 0.95], [-0.72, 1.44], [-0.4, 1.5], [0.62, 1.52]]), top: curve([[r, H - 0.06], [-0.6, H], [0.62, H - 0.05]]), sec: curve([[0.9, 1], [H, 0.88]]),
    lf: 0.4, nf: 4, lr: 0.3, nr: 3.4, edge: 0.1, crown: 0.03, rakeR: curve([[0.9, 0], [H, 0.14]]), rakeF: curve([[1.5, 0], [H, -0.06]]),
  });
  B.skin(hood, CANVAS, { floor: false, ao: false, side: B.lod(5, 3, 1), len: B.lod(12, 6, 3) });
  if (B.q < 2) B.box(-0.6, 0.6, 1.5, 1.53, -1.1, 0.4, M.dark);
  B.face(hood, -1, -0.6, 0.6, 1.16, 1.42, M.glass, { cut: 0.08 });
  // windscreen
  B.sheet((u, v) => { const x = lerp(-1, 1, u), y = lerp(0.95, 1.55, v); return [x * lerp(0.52, 0.55, v), y, lerp(0.98, 0.6, v) - x * x * 0.1]; }, B.lod(8, 4, 1), B.lod(4, 2, 1), M.glass, { ref: [0, 1.0, 0] });
  if (B.q < 2) {
    const n = B.lod(8, 5, 3);
    for (const v of [0, 1]) B.tube(Array.from({ length: 7 }, (_, i) => { const x = i / 3 - 1; return [x * lerp(0.53, 0.56, v), lerp(0.95, 1.55, v), lerp(0.985, 0.605, v) - x * x * 0.1]; }), 0.016, M.plastic, { n });
    B.tube([[0.53, 0.94, 0.89], [0.565, 1.56, 0.5]], 0.02, M.plastic, { mirror: true, n });
    B.tube([[0.6, 0.84, -0.32], [0.6, 1.54, -0.36]], 0.02, M.plastic, { mirror: true, n });
    // passenger cage
    for (let i = 0; i < B.lod(5, 0, 0); i++) B.tube([[0.63, 0.92 + i * 0.12, -0.8 - i * 0.012], [0.61, 0.92 + i * 0.12, -0.34]], 0.007, M.steel, { mirror: true, n: 4 });
    B.box(-0.55, 0.55, 0.62, 0.76, -1.0, -0.5, VINYL, 0.05); B.box(-0.55, 0.55, 0.76, 1.2, -1.08, -0.98, VINYL, 0.05);
    B.box(-0.3, 0.3, 0.5, 0.68, -0.12, 0.2, VINYL, 0.05); B.box(-0.28, 0.28, 0.72, 1.0, -0.2, -0.13, VINYL, 0.035);
    B.tube([[0.34, 0.98, 0.42], [0.1, 0.94, 0.55], [-0.1, 0.94, 0.55], [-0.34, 0.98, 0.42]], 0.016, M.steel, { n });
    B.tube([[0, 0.94, 0.55], [0, 0.42, 0.78]], 0.03, M.steel, { n });
    B.face(cowl, 1, 1.0, 1.2, 0.72, 0.8, M.amber, { both: true, cut: 0.05 });
    B.face(cowl, 1, -0.32, 0.32, 0.5, 0.6, M.plate, { nu: 4, nv: 1, up: 2 });
    B.face(cowl, 1, -0.75, 0.75, 0.86, 0.885, CREAM, { nv: 1 });
    B.face(tub, -1, -0.25, 0.25, 0.42, 0.56, M.plate, { nu: 2, nv: 1, up: 2 });
    for (let i = 0; i < 4; i++) B.face(tub, -1, -0.6, 0.6, 0.62 + i * 0.05, 0.64 + i * 0.05, M.dark, { nv: 1 });
    B.box(-W / 2 + 0.05, W / 2 - 0.05, 0.27, 0.33, r - 0.04, r + 0.02, M.steel, 0.02);
    for (const k of [1, -1]) B.box(k * 0.7 - 0.05, k * 0.7 + 0.05, 1.12, 1.24, 0.7, 0.73, M.plastic, 0.015);
  }
  B.face(cowl, 1, -0.27, 0.27, 0.64, 0.83, M.chrome, { cut: 0.12 });
  B.face(cowl, 1, -0.22, 0.22, 0.655, 0.815, M.lamp, { cut: 0.11, up: 2 });
  B.face(tub, -1, 0.9, 1.15, 0.6, 0.76, M.tail, { both: true, cut: 0.04 });
  // front mudguard
  B.sheet((u, v) => { const a = lerp(0.1, 2.9, v), x = (u - 0.5) * 0.24, R = wr + 0.05 - 0.4 * x * x; return [x, wr + R * Math.sin(a), zf + R * Math.cos(a)]; }, B.lod(4, 2, 1), B.lod(10, 5, 3), M.paint, { ref: [0, wr, zf] });
  if (driver) B.person({ y: 0.72, z: 0.02, hand: [0.3, 1.0, 0.42], foot: [0.16, 0.34, 0.42], shirt: [0.16, 0.2, 0.26], legs: [0.05, 0.05, 0.06] });
  axle(B, zr, wr, W - 0.03, 0.12, 'steel', wheels);
  axle(B, zf, wr, 0.12, 0.12, 'steel', wheels);
}

/** Cycle rickshaw: tube frame, wire wheels, painted seat box and a folding hood on hoops. */
function rickshaw(B, t, wheels, driver) {
  const f = t.len / 2, r = -f, W = t.w, zr = r + 0.62, zf = f - 0.36, wr = 0.345, n = B.lod(8, 5, 3);
  const RED = mat(0.42, 0.02, 0.03, { gloss: 0.5 }), BLUE = mat(0.02, 0.07, 0.35, { gloss: 0.5 }), GOLD = mat(0.75, 0.42, 0.03, { gloss: 0.5 }), PINK = mat(0.6, 0.06, 0.2, { gloss: 0.5 });
  // seat box, footboard, cushions
  B.box(-0.43, 0.43, 0.56, 0.8, zr - 0.28, zr + 0.3, M.paint, 0.03);
  B.box(-0.4, 0.4, 0.8, 0.9, zr - 0.2, zr + 0.34, RED, 0.045);
  B.box(-0.4, 0.4, 0.88, 1.24, zr - 0.3, zr - 0.2, RED, 0.045);
  B.box(-0.4, 0.4, 0.4, 0.44, zr + 0.28, zr + 0.62, M.steel);
  B.sheet((u, v) => [lerp(-0.43, 0.43, u), lerp(0.44, 0.58, v), lerp(zr + 0.34, zr + 0.3, v)], 1, 1, GOLD, { ref: [0, 0.5, zr] });
  B.box(-0.45, 0.45, 0.5, 0.98, zr - 0.33, zr - 0.29, M.paint, 0.015);
  if (B.q < 2) {
    // painted back panel
    for (const [a, m] of [[0.36, GOLD], [0.32, BLUE], [0.2, PINK], [0.1, GOLD]]) B.sheet((u, v) => [lerp(-a, a, u), 0.74 + (v - 0.5) * a * 1.05, zr - 0.334 - (0.4 - a) * 0.02], 1, 1, m, { ref: [0, 0.7, 0] });
    B.box(-0.1, 0.1, 0.42, 0.5, zr - 0.35, zr - 0.33, M.tail);
    for (const k of [1, -1]) B.tube([[k * 0.44, 0.9, zr + 0.36], [k * 0.46, 1.08, zr + 0.2], [k * 0.45, 1.1, zr - 0.2]], 0.014, M.chrome, { n });
  }
  // hood: hoops with cloth between them, open to the front
  const py = 1.04, pz = zr + 0.06, R = t.h - py, bands = [RED, BLUE, GOLD, M.matte, PINK, BLUE];
  const N = 6, at = (u, a) => { const x = (u - 0.5) * 2, e = 1 - 0.1 * x ** 4, sag = 1 - 0.02 * Math.abs(Math.sin((a / 2.5) * N * PI)); return [x * 0.47, py + R * Math.sin(a + 0.42) * e * sag, pz + R * 0.98 * Math.cos(a + 0.42) * e * sag]; };
  for (let i = 0; i < N; i++) B.sheet((u, v) => at(u, 2.5 * (i + v) / N), B.lod(8, 4, 2), B.lod(4, 2, 1), bands[i], { ref: [0, py, pz] });
  for (const k of [0, 1]) B.sheet((u, v) => { const p = at(k, 0.75 + 1.75 * u), q = [p[0], py + 0.02, pz - 0.05]; return q.map((e, i) => lerp(e, p[i], v)); }, B.lod(10, 5, 2), 1, M.matte, { ref: [0, py, pz] });
  if (B.q === 0) for (let i = 0; i <= N; i++) B.tube(Array.from({ length: 9 }, (_, j) => { const p = at(j / 8, 2.5 * i / N); p[1] += 0.004; return p; }), 0.009, M.steel, { n: 5 });
  // the hood hides its inside only from outside: line it
  B.sheet((u, v) => { const p = at(u, 2.5 * v); return [p[0] * 0.98, py + (p[1] - py) * 0.985, pz + (p[2] - pz) * 0.985]; }, 2, B.lod(12, 6, 3), M.dark, { ref: [0, py + 3, pz - 2] });
  // frame
  const bb = [0, 0.32, 0.22], seat = [0, 0.86, 0.1], head = [0, 0.82, zf - 0.24];
  B.tube([seat, bb], 0.018, M.plastic, { n }); B.tube([[0, 0.74, 0.12], head], 0.018, M.plastic, { n }); B.tube([bb, [0, 0.7, zf - 0.21]], 0.02, M.plastic, { n });
  B.tube([[0, 0.32, 0.22], [0.2, 0.36, zr + 0.3], [0.36, 0.36, zr]], 0.018, M.plastic, { n, mirror: true });
  B.tube([[0.05, 0.68, zf - 0.2], [0.06, 0.56, zf - 0.14], [0.055, wr, zf]], 0.013, M.chrome, { n, mirror: true });
  B.tube([[0, 0.66, zf - 0.2], [0, 1.02, zf - 0.3]], 0.018, M.chrome, { n });
  B.tube([[0.27, 1.0, zf - 0.48], [0.25, 1.06, zf - 0.34], [0.04, 1.02, zf - 0.29], [-0.04, 1.02, zf - 0.29], [-0.25, 1.06, zf - 0.34], [-0.27, 1.0, zf - 0.48]], 0.012, M.chrome, { n });
  if (B.q < 2) {
    B.box(-0.09, 0.09, 0.86, 0.92, -0.06, 0.2, VINYL, 0.03);
    B.tube([[0.03, 0.32, 0.22], [0.045, 0.32, 0.22]], 0.095, M.steel, { n: B.lod(16, 8, 3) });
    B.tube([[0.04, 0.41, 0.22], [0.04, 0.4, zr]], 0.005, M.steel, { n: 3 }); B.tube([[0.04, 0.23, 0.22], [0.04, 0.29, zr]], 0.005, M.steel, { n: 3 });
    B.tube([[0.06, 0.32, 0.22], [0.075, 0.18, 0.28], [0.17, 0.18, 0.28]], 0.01, M.steel, { n: 4 }); B.tube([[-0.06, 0.32, 0.22], [-0.075, 0.46, 0.16], [-0.17, 0.46, 0.16]], 0.01, M.steel, { n: 4 });
    B.ball(0, 0.93, zf - 0.2, 0.05, 0.05, 0.06, M.lamp);
    B.tube([[-0.44, 0.36, zr], [0.44, 0.36, zr]], 0.016, M.steel, { n });
  }
  // mudguards
  for (const [x, z, a0, a1, w] of [[W / 2 - 0.02, zr, 0.35, 2.8, 0.1], [-W / 2 + 0.02, zr, 0.35, 2.8, 0.1], [0, zf, 0.7, 3.0, 0.08]]) for (const s of B.q ? [1] : [1, 0]) B.sheet((u, v) => {
    const a = lerp(a0, a1, v), d = (u - 0.5) * 2, q = wr + 0.045 - 0.012 * d * d - (s ? 0 : 0.004); return [x + (d * w) / 2, wr + q * Math.sin(a), z + q * Math.cos(a)];
  }, B.lod(4, 2, 1), B.lod(12, 6, 3), s ? M.chrome : M.dark, { ref: s ? [x, wr, z] : [x, 9, z] });
  if (driver) B.person({ y: 0.95, z: 0.06, hand: [0.26, 1.03, zf - 0.46], foot: [0.13, 0.2, 0.24, 0.27], shirt: [0.42, 0.4, 0.34], legs: [0.06, 0.09, 0.2], lean: 0.2 });
  axle(B, zr, wr, W, 0.045, 'wire', wheels);
  axle(B, zf, wr, 0.045, 0.045, 'wire', wheels);
}

/** Commuter motorbike. */
function moto(B, t, wheels, driver) {
  const f = t.len / 2, r = -f, wr = 0.305, zf = f - wr - 0.01, zr = r + wr + 0.03, n = B.lod(9, 5, 3);
  const tank = shell({ z0: 0.0, z1: 0.46, w: 0.29, bottom: 0.68, top: curve([[0, 0.79], [0.2, 0.93], [0.36, 0.95], [0.46, 0.9]]), sec: curve([[0.68, 0.7], [0.82, 1], [0.95, 0.8]]), lf: 0.2, nf: 2.4, lr: 0.28, nr: 2.2, edge: 0.07, crown: 0.02, roundF: 0.03 });
  B.skin(tank, M.paint, { floor: false, ao: false, side: B.lod(7, 4, 2), len: B.lod(5, 2, 1) });
  B.flank(tank, 0.14, 0.38, 0.79, 0.85, WHITE, { cut: 0.02 });
  // seat, side panels, tail
  const seat = shell({ z0: -0.68, z1: 0.06, w: 0.27, bottom: 0.72, top: curve([[-0.68, 0.86], [-0.42, 0.85], [-0.16, 0.8], [0.06, 0.81]]), sec: curve([[0.72, 0.8], [0.8, 1]]), lf: 0.12, nf: 2.5, lr: 0.2, nr: 2.5, edge: 0.04, crown: 0.015 });
  B.skin(seat, VINYL_BLACK, { floor: false, ao: false, side: B.lod(5, 2, 1), len: B.lod(8, 4, 2) });
  const panel = shell({ z0: -0.86, z1: 0.02, w: 0.25, bottom: curve([[-0.86, 0.72], [-0.4, 0.62], [0.02, 0.5]]), top: curve([[-0.86, 0.79], [0.02, 0.74]]), sec: 1, lf: 0.14, nf: 2.5, lr: 0.3, nr: 2, edge: 0.03, crown: 0.01 });
  B.skin(panel, M.paint, { floor: false, ao: false, side: B.lod(5, 2, 1), len: B.lod(8, 4, 2) });
  B.box(-0.065, 0.065, 0.7, 0.78, -0.89, -0.83, M.tail, 0.02);
  // engine
  B.box(-0.13, 0.13, 0.28, 0.48, -0.12, 0.26, M.steel, 0.06);
  B.box(-0.075, 0.075, 0.46, 0.68, 0.06, 0.22, M.steel, 0.02);
  if (B.q === 0) for (let i = 0; i < 6; i++) B.box(-0.105, 0.105, 0.49 + i * 0.03, 0.502 + i * 0.03, 0.03, 0.26, M.alloy);
  if (B.q < 2) {
    B.tube([[0.13, 0.37, 0.08], [0.16, 0.37, 0.08]], 0.085, M.alloy, { n: B.lod(14, 8, 3), mirror: true });
    B.tube([[0, 0.8, zf - 0.38], [0, 0.55, zf - 0.32], [0, 0.32, 0.26]], 0.022, M.plastic, { n });
    B.tube([[-0.05, 0.6, 0.22], [-0.09, 0.42, 0.34], [-0.13, 0.25, 0.2], [-0.15, 0.25, -0.2]], 0.02, M.chrome, { n });
    B.tube([[0.1, 0.36, -0.08], [0.09, wr, zr]], 0.018, M.steel, { n, mirror: true });
    B.tube([[0.14, 0.66, -0.4], [0.12, wr + 0.03, zr + 0.02]], [0.026, 0.022], M.chrome, { n, mirror: true });
    B.tube([[-0.24, 0.3, 0.0], [0.24, 0.3, 0.0]], 0.012, M.steel, { n });
    for (const k of [1, -1]) {
      B.tube([[k * 0.22, 0.99, zf - 0.44], [k * 0.27, 1.13, zf - 0.42]], 0.006, M.plastic, { n: 4 });
      B.ball(k * 0.29, 1.16, zf - 0.42, 0.065, 0.045, 0.014, M.plastic); B.ball(k * 0.29, 1.16, zf - 0.428, 0.055, 0.036, 0.012, M.chrome);
      B.ball(k * 0.15, 0.84, zf - 0.24, 0.028, 0.024, 0.032, M.amber, { n: 6 }); B.ball(k * 0.13, 0.74, -0.8, 0.024, 0.022, 0.03, M.amber, { n: 6 });
    }
    B.box(-0.09, 0.09, 0.5, 0.62, -0.93, -0.92, M.plate);
    B.tube([[0, 0.72, -0.84], [0, 0.6, -0.92]], 0.02, M.plastic, { n: 4 });
  }
  B.tube([[-0.15, 0.25, -0.15], [-0.16, 0.29, -0.4], [-0.17, 0.36, -0.86]], [0.026, 0.045, 0.042], M.chrome, { n: B.lod(12, 6, 3) });
  // fork, bars, lamp
  B.tube([[0.085, 0.92, zf - 0.33], [0.085, 0.6, zf - 0.15], [0.08, wr, zf]], [0.021, 0.021, 0.027], M.chrome, { n, mirror: true });
  B.tube([[0.33, 0.96, zf - 0.56], [0.2, 0.99, zf - 0.44], [0.05, 0.93, zf - 0.35], [-0.05, 0.93, zf - 0.35], [-0.2, 0.99, zf - 0.44], [-0.33, 0.96, zf - 0.56]], 0.012, M.steel, { n });
  if (B.q < 2) for (const k of [1, -1]) B.tube([[k * 0.33, 0.96, zf - 0.56], [k * 0.24, 0.98, zf - 0.475]], 0.019, M.dark, { n });
  B.ball(0, 0.85, zf - 0.27, 0.105, 0.1, 0.1, M.paint);
  B.ball(0, 0.85, zf - 0.205, 0.082, 0.078, 0.052, M.lamp);
  for (const [z, a0, a1, w] of [[zf, 0.5, 2.5, 0.12], [zr, 0.9, 2.9, 0.15]]) for (const s of B.q ? [1] : [1, 0]) B.sheet((u, v) => {
    const a = lerp(a0, a1, v), d = (u - 0.5) * 2, q = wr + 0.035 - 0.022 * d * d - (s ? 0 : 0.004); return [(d * w) / 2, wr + q * Math.sin(a), z + q * Math.cos(a)];
  }, B.lod(6, 2, 1), B.lod(12, 6, 3), s ? (z === zf ? M.paint : M.plastic) : M.dark, { ref: s ? [0, wr, z] : [0, 9, z] });
  if (driver) B.person({ y: 0.86, z: -0.2, hand: [0.29, 0.98, zf - 0.52], foot: [0.18, 0.28, -0.02], shirt: [0.06, 0.08, 0.14], legs: [0.03, 0.035, 0.05], helmet: [0.35, 0.02, 0.02], lean: 0.16 });
  axle(B, zf, wr, 0.1, 0.095, 'cast', wheels);
  axle(B, zr, wr, 0.12, 0.115, 'cast', wheels);
}
const VINYL_BLACK = mat(0.014, 0.014, 0.015, { gloss: 0.4 });

const DESIGNS = {
  car: (B, t, w) => car(B, t, false, w), suv: (B, t, w) => car(B, t, true, w), microbus, bus, truck, cng, rickshaw, moto,
};

const built = new Map();
/**
 * Geometry of one vehicle. `lod` is 0 (close up), 1 (across the street) or 2 (far away). The drivable car
 * leaves out the wheels (it spins and steers its own) and the baked-in rider; geometry.userData.axles lists
 * where the axles belong as { z, r, w (track), tyre (width), style }. The traffic shares one cached set.
 */
export function vehicleGeometry(kind, { lod = 0, wheels = true, driver = true } = {}) {
  const make = () => { const B = new Mesher(lod); DESIGNS[kind](B, VEHICLES[kind], wheels, driver); return B.build(); };
  if (!wheels || !driver) return make();
  const key = kind + lod;
  if (!built.has(key)) built.set(key, make());
  // only the numbers are shared: a patch that is disposed takes its GPU buffers with it, while the next one is on screen
  const src = built.get(key), g = new THREE.BufferGeometry(), own = (a) => new THREE.BufferAttribute(a.array, a.itemSize);
  for (const n in src.attributes) g.setAttribute(n, own(src.attributes[n]));
  g.setIndex(own(src.index));
  g.userData.axles = src.userData.axles;
  return g;
}

/** One free-standing wheel centred on its axle, outer face towards +x. */
export function wheelGeometry({ r, tyre, style }) {
  const B = new Mesher(0);
  B.roller(0, 0, 0, r, tyre, 1, style);
  return B.build();
}

/** Headlight pools + tail glow on the road, drawn additively at night. They fade out on every side. */
export function lightGeometry(L, W) {
  const pos = [], col = [], idx = [], y = 0.12;
  // rows across the road: [z, half width, brightness]
  const pool = (rows, c) => {
    const base = pos.length / 3;
    for (const [z, w, k] of rows) for (const [x, e] of [[-1, 0], [-0.55, 0.7], [0, 1], [0.55, 0.7], [1, 0]]) { pos.push(x * w, y, z); col.push(c[0] * k * e, c[1] * k * e, c[2] * k * e); }
    for (let r = 0; r + 1 < rows.length; r++) for (let i = 0; i < 4; i++) { const a = base + r * 5 + i, b = a + 5; idx.push(a, b, a + 1, a + 1, b, b + 1); }
  };
  const f = L / 2;
  pool([[f, W * 0.6, 0.25], [f + 1.5, W * 0.85, 0.75], [f + 5, W * 1.25, 0.45], [f + 14, W * 2, 0]], [1, 0.93, 0.72]);
  pool([[-f - 2.4, W * 0.75, 0], [-f - 0.8, W * 0.7, 0.45], [-f, W * 0.6, 0.6]], [0.9, 0.08, 0.05]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  return g;
}

/** Share of each vehicle kind on the streets of a region. */
export function fleetMix(country) {
  const iso = country?.iso3, sub = country?.subregion || '';
  if (['BGD', 'IND', 'PAK', 'LKA', 'NPL'].includes(iso)) {
    const bd = iso === 'BGD';
    return { rickshaw: bd ? 0.24 : 0.08, cng: 0.11, moto: bd ? 0.13 : 0.24, bus: 0.07, truck: 0.05, microbus: 0.07, suv: 0.08, car: 0.25 };
  }
  if (sub.includes('South-Eastern Asia')) return { moto: 0.4, car: 0.3, suv: 0.1, microbus: 0.08, bus: 0.05, truck: 0.07 };
  return { car: 0.58, suv: 0.2, microbus: 0.06, bus: 0.04, truck: 0.07, moto: 0.05 };
}
