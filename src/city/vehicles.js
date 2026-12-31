// Vehicle models. Low-poly but properly shaped: bodies are a side silhouette swept across the
// width (so bonnets slope and windscreens rake), with axle-wide wheels, glass, lamps and, for
// two- and three-wheelers, a rider. Nose towards +z, wheels on y = 0. White parts take the
// per-instance paint colour; everything else keeps its own colour.
import * as THREE from 'three/webgpu';

const GLASS = [0.06, 0.1, 0.14], TYRE = [0.035, 0.035, 0.038], RIM = [0.68, 0.7, 0.74], LAMP = [1, 0.96, 0.78], TAIL = [0.85, 0.06, 0.05];
const PAINT = [1, 1, 1], TRIM = [0.14, 0.14, 0.15], CHROME = [0.78, 0.8, 0.84], SKIN = [0.5, 0.36, 0.27];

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

function builder() {
  const pos = [], nrm = [], col = [], idx = [];
  const tri = (a, b, c, color) => {
    const v = pos.length / 3;
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    for (const p of [a, b, c]) { pos.push(p[0], p[1], p[2]); nrm.push(nx, ny, nz); col.push(color[0], color[1], color[2]); }
    idx.push(v, v + 1, v + 2);
  };
  const quad = (a, b, c, d, color) => { tri(a, b, c, color); tri(a, c, d, color); };
  /**
   * Sweeps a side silhouette (points [z, y], listed clockwise seen from the right-hand side:
   * along the bottom from the rear to the front, then back over the top) across the width.
   * `inset` narrows the top (tumblehome). colors[i] colours the panel between point i and i + 1.
   */
  const sweep = (prof, w, colors, inset = 0) => {
    const n = prof.length, hw = w / 2;
    let ymax = -1e9, ymin = 1e9;
    for (const p of prof) { ymax = Math.max(ymax, p[1]); ymin = Math.min(ymin, p[1]); }
    const X = (y) => hw - inset * ((y - ymin) / Math.max(1e-6, ymax - ymin));
    for (let i = 0; i < n; i++) {
      const p = prof[i], q = prof[(i + 1) % n];
      const c = Array.isArray(colors[0]) ? colors[i % colors.length] : colors;
      quad([X(p[1]), p[1], p[0]], [X(q[1]), q[1], q[0]], [-X(q[1]), q[1], q[0]], [-X(p[1]), p[1], p[0]], c);
    }
    const side = Array.isArray(colors[0]) ? colors[colors.length - 1] : colors;
    for (let i = 1; i + 1 < n; i++) {                 // fan caps (profiles are convex enough)
      tri([X(prof[0][1]), prof[0][1], prof[0][0]], [X(prof[i + 1][1]), prof[i + 1][1], prof[i + 1][0]], [X(prof[i][1]), prof[i][1], prof[i][0]], side);
      tri([-X(prof[0][1]), prof[0][1], prof[0][0]], [-X(prof[i][1]), prof[i][1], prof[i][0]], [-X(prof[i + 1][1]), prof[i + 1][1], prof[i + 1][0]], side);
    }
  };
  const box = (x0, x1, y0, y1, z0, z1, c) => {
    quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], c); quad([x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0], c);
    quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], c);
    quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], c); quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], c);
  };
  /** A pair of wheels as one axle-wide round drum with metallic alloy rims/hubcaps at z, radius r. */
  const axle = (z, r, w, sides = 12) => {
    const hw = w / 2, rr = r * 0.56, rw = hw + 0.008;
    for (let i = 0; i < sides; i++) {
      const a0 = (i / sides) * 6.283, a1 = ((i + 1) / sides) * 6.283;
      const p0 = [r + Math.sin(a0) * r, z + Math.cos(a0) * r], p1 = [r + Math.sin(a1) * r, z + Math.cos(a1) * r];
      const h0 = [r + Math.sin(a0) * rr, z + Math.cos(a0) * rr], h1 = [r + Math.sin(a1) * rr, z + Math.cos(a1) * rr];
      quad([hw, p0[0], p0[1]], [hw, p1[0], p1[1]], [-hw, p1[0], p1[1]], [-hw, p0[0], p0[1]], TYRE);
      tri([hw, r, z], [hw, p1[0], p1[1]], [hw, p0[0], p0[1]], TYRE); tri([-hw, r, z], [-hw, p0[0], p0[1]], [-hw, p1[0], p1[1]], TYRE);
      tri([rw, r, z], [rw, h1[0], h1[1]], [rw, h0[0], h0[1]], RIM); tri([-rw, r, z], [-rw, h0[0], h0[1]], [-rw, h1[0], h1[1]], RIM);
    }
  };
  const done = () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setIndex(idx);
    return g;
  };
  return { sweep, box, axle, quad, tri, done };
}

/** Seated / riding figure: torso, head, arms forward. */
function rider(B, z, y, shirt) {
  B.box(-0.2, 0.2, y, y + 0.55, z - 0.14, z + 0.14, shirt);
  B.box(-0.11, 0.11, y + 0.57, y + 0.8, z - 0.1, z + 0.12, SKIN);
  B.box(-0.26, -0.18, y + 0.2, y + 0.5, z + 0.1, z + 0.5, shirt); B.box(0.18, 0.26, y + 0.2, y + 0.5, z + 0.1, z + 0.5, shirt);
}

/**
 * Merged geometry of one vehicle. The drivable car leaves out the wheels (it spins and steers its own)
 * and the baked-in rider; where the axles belong is listed in geometry.userData.axles as { z, r, w }.
 */
export function vehicleGeometry(kind, { wheels = true, driver = true } = {}) {
  const t = VEHICLES[kind], L = t.len, W = t.w, H = t.h, f = L / 2, r = -L / 2;
  const B = builder(), axles = [], drum = B.axle;
  B.axle = (z, rad, w, sides) => { axles.push({ z, r: rad, w }); if (wheels) drum(z, rad, w, sides); };
  if (kind === 'car' || kind === 'suv') {
    const wr = kind === 'suv' ? 0.38 : 0.31, g = wr * 0.9, belt = g + (H - g) * 0.48;
    // lower body with bonnet and boot
    B.sweep([[r, g], [f, g], [f, belt - 0.12], [f - L * 0.2, belt], [r + L * 0.08, belt], [r, belt - 0.1]], W, PAINT);
    // glasshouse: raked windscreen, roof, rear window
    const c0 = f - L * 0.3, c1 = r + L * (kind === 'suv' ? 0.06 : 0.2);
    B.sweep([[c1 - 0.05, belt], [c0, belt], [c0 - L * 0.13, H - 0.04], [c1 + L * (kind === 'suv' ? 0.04 : 0.1), H - 0.04]], W * 0.96, [GLASS, GLASS, PAINT, GLASS, GLASS], 0.12);
    B.axle(f - L * 0.2, wr, W + 0.04); B.axle(r + L * 0.2, wr, W + 0.04);
    // front & rear bumpers, radiator grille, headlights, taillights, side mirrors
    B.box(-W * 0.49, W * 0.49, g - 0.03, g + 0.16, f - 0.04, f + 0.05, TRIM);
    B.box(-W * 0.49, W * 0.49, g - 0.03, g + 0.16, r - 0.05, r + 0.04, TRIM);
    B.box(-W * 0.24, W * 0.24, belt - 0.28, belt - 0.13, f - 0.01, f + 0.045, CHROME);
    B.box(-W * 0.44, -W * 0.26, belt - 0.25, belt - 0.11, f - 0.02, f + 0.04, LAMP);
    B.box(W * 0.26, W * 0.44, belt - 0.25, belt - 0.11, f - 0.02, f + 0.04, LAMP);
    B.box(-W * 0.44, -W * 0.25, belt - 0.24, belt - 0.11, r - 0.04, r + 0.02, TAIL);
    B.box(W * 0.25, W * 0.44, belt - 0.24, belt - 0.11, r - 0.04, r + 0.02, TAIL);
    B.box(-W * 0.58, -W * 0.47, belt + 0.02, belt + 0.12, c0 - 0.18, c0 - 0.04, TRIM);
    B.box(W * 0.47, W * 0.58, belt + 0.02, belt + 0.12, c0 - 0.18, c0 - 0.04, TRIM);
  } else if (kind === 'microbus') {
    const g = 0.32, belt = 1.05;
    B.sweep([[r, g], [f, g], [f, belt - 0.1], [f - 0.25, belt], [r, belt]], W, PAINT);
    B.sweep([[r + 0.05, belt], [f - 0.3, belt], [f - 0.75, H], [r + 0.1, H]], W * 0.97, [GLASS, GLASS, PAINT, GLASS, GLASS], 0.06);
    B.axle(f - 0.9, 0.33, W + 0.04); B.axle(r + 0.9, 0.33, W + 0.04);
    B.box(-W * 0.42, W * 0.42, 0.62, 0.76, f - 0.02, f + 0.03, LAMP); B.box(-W * 0.42, W * 0.42, 0.62, 0.76, r - 0.03, r + 0.02, TAIL);
  } else if (kind === 'bus') {
    const g = 0.42;
    B.sweep([[r, g], [f, g], [f, 1.35], [r, 1.35]], W, PAINT);                                        // lower panels
    B.sweep([[r + 0.05, 1.35], [f - 0.05, 1.35], [f - 0.25, 2.45], [r + 0.05, 2.45]], W * 0.99, GLASS);   // window band
    B.sweep([[r, 2.45], [f - 0.25, 2.45], [f - 0.35, H], [r + 0.1, H]], W, [PAINT, PAINT, [0.86, 0.86, 0.84], PAINT, PAINT]);
    B.axle(f - 2.1, 0.5, W + 0.04); B.axle(r + 2.4, 0.5, W + 0.04);
    B.box(-W * 0.44, W * 0.44, 0.7, 0.9, f - 0.02, f + 0.03, LAMP); B.box(-W * 0.44, W * 0.44, 0.75, 0.95, r - 0.03, r + 0.02, TAIL);
    B.box(-W * 0.35, W * 0.35, 2.55, 2.85, f - 0.33, f - 0.27, [0.95, 0.85, 0.2]);                     // destination board
  } else if (kind === 'truck') {
    const g = 0.5, cab = f - 2.2;
    B.sweep([[cab, g], [f, g], [f, 1.5], [f - 0.2, 2.35], [cab, 2.35]], W * 0.96, [PAINT, PAINT, GLASS, PAINT, PAINT, PAINT]);   // cab
    B.box(-W / 2, W / 2, 0.95, 1.15, r, cab - 0.1, TRIM);                                              // chassis / bed floor
    B.box(-W / 2, W / 2, 1.15, H, r, cab - 0.15, [0.84, 0.8, 0.72]);                                   // cargo box (decorated panels)
    B.box(-W / 2 - 0.01, W / 2 + 0.01, 1.3, 1.75, r + 0.2, cab - 0.35, PAINT);
    B.axle(f - 1.1, 0.5, W + 0.04); B.axle(r + 1.5, 0.5, W + 0.04); B.axle(r + 2.6, 0.5, W + 0.04);
    B.box(-W * 0.42, W * 0.42, 0.8, 0.98, f - 0.02, f + 0.03, LAMP); B.box(-W * 0.44, W * 0.44, 0.75, 0.95, r - 0.03, r + 0.02, TAIL);
  } else if (kind === 'cng') {
    B.sweep([[r, 0.3], [f - 0.35, 0.3], [f, 0.55], [f - 0.25, 1.0], [r, 1.0]], W, PAINT);              // body tub
    B.sweep([[r + 0.05, 1.0], [f - 0.3, 1.0], [f - 0.6, H - 0.06], [r + 0.15, H - 0.06]], W * 0.96, [TRIM, GLASS, [0.12, 0.13, 0.12], TRIM, TRIM], 0.08);   // cage and hood
    B.axle(r + 0.5, 0.24, W + 0.02); B.axle(f - 0.35, 0.24, 0.16);
    B.box(-0.12, 0.12, 0.62, 0.74, f - 0.02, f + 0.03, LAMP); B.box(-W * 0.4, W * 0.4, 0.5, 0.6, r - 0.03, r + 0.02, TAIL);
  } else if (kind === 'rickshaw') {
    B.box(-W / 2, W / 2, 0.55, 0.75, r, r + 1.15, PAINT);                                              // passenger bench box
    B.box(-W / 2, W / 2, 0.75, 1.15, r, r + 0.12, PAINT);                                              // seat back, painted panel
    B.box(-W * 0.46, W * 0.46, 0.75, 0.85, r + 0.12, r + 0.82, [0.55, 0.12, 0.14]);                    // padded cushion
    B.sweep([[r - 0.05, 1.15], [r + 0.95, 1.15], [r + 0.75, H], [r - 0.05, H - 0.1]], W * 0.98, [TRIM, [0.18, 0.22, 0.55], [0.8, 0.18, 0.18], TRIM, TRIM], 0.05);   // folding hood
    B.axle(r + 0.55, 0.34, W + 0.06, 12);
    B.box(-0.03, 0.03, 0.3, 0.38, r + 1.1, f - 0.3, TRIM);                                             // frame
    B.box(-0.03, 0.03, 0.34, 0.96, f - 0.48, f - 0.4, CHROME);                                         // front fork
    B.axle(f - 0.34, 0.33, 0.07, 12);
    B.box(-0.26, 0.26, 0.95, 1.0, f - 0.5, f - 0.42, CHROME);                                          // handlebar
    if (driver) rider(B, r + 1.5, 0.85, [0.75, 0.74, 0.7]);
  } else {
    // motorbike with rider
    B.sweep([[r + 0.25, 0.35], [f - 0.35, 0.35], [f - 0.3, 0.85], [r + 0.2, 0.8]], 0.3, PAINT);
    B.axle(f - 0.32, 0.3, 0.12, 12); B.axle(r + 0.32, 0.3, 0.14, 12);
    B.box(-0.32, 0.32, 0.98, 1.03, f - 0.55, f - 0.48, CHROME);
    B.box(-0.07, 0.07, 0.78, 0.88, f - 0.3, f - 0.24, LAMP);
    B.box(-0.06, 0.06, 0.74, 0.82, r + 0.18, r + 0.24, TAIL);
    if (driver) rider(B, r + 0.85, 0.8, [0.2, 0.25, 0.35]);
  }
  const g = B.done();
  g.userData.axles = axles;
  return g;
}

/** Headlight pools + tail glow, drawn additively at night. */
export function lightGeometry(L, W) {
  const g = new THREE.BufferGeometry();
  const y = 0.12, f = L / 2, r = -L / 2;
  const pos = [
    -W * 0.75, y, f, W * 0.75, y, f, -W * 1.6, y, f + 14, W * 1.6, y, f + 14,
    -W * 0.6, y, r - 2.2, W * 0.6, y, r - 2.2, -W * 0.5, y, r, W * 0.5, y, r,
  ];
  const col = [1, 0.93, 0.72, 1, 0.93, 0.72, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.9, 0.08, 0.05, 0.9, 0.08, 0.05];
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex([0, 2, 1, 1, 2, 3, 4, 6, 5, 5, 6, 7]);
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
