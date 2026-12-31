// Geometry kit for vehicles. A body is a "shell": a closed skin lofted from cross-sections, rounded in
// plan at both ends, raked, with wheel arches cut out. Windows, lamps, grilles and shut lines are patches
// that follow the skin a few millimetres above it, so everything keeps the curvature of the panel below.
//
// Frame: nose towards +z, wheels on y = 0, +x is the vehicle's left. Every vertex carries
//   color  own colour        surf  (takes the paint, gloss, metal, glows at night)
//   axle   (centre y, centre z, 1 / radius) of the wheel it turns with, or zeros
import * as THREE from 'three/webgpu';

const { sin, cos, abs, min, max, sqrt, PI, sign, hypot } = Math;
export const lerp = (a, b, t) => a + (b - a) * t;
const clamp01 = (t) => min(1, max(0, t));

export const mat = (r, g, b, { paint = 0, gloss = 0.1, metal = 0, glow = 0 } = {}) => ({ c: [r, g, b], s: [paint, gloss, metal, glow] });
export const M = {
  paint: mat(1, 1, 1, { paint: 1, gloss: 0.9 }),
  matte: mat(1, 1, 1, { paint: 1, gloss: 0.3 }),
  glass: mat(0.012, 0.016, 0.019, { gloss: 1 }),
  seal: mat(0.012, 0.012, 0.013, { gloss: 0.35 }),
  plastic: mat(0.022, 0.022, 0.024, { gloss: 0.22 }),
  dark: mat(0.006, 0.006, 0.007, { gloss: 0 }),
  gap: mat(0.01, 0.01, 0.011, { gloss: 0 }),
  chrome: mat(0.72, 0.73, 0.75, { gloss: 0.9, metal: 1 }),
  alloy: mat(0.27, 0.275, 0.29, { gloss: 0.7, metal: 0.6 }),
  steel: mat(0.2, 0.2, 0.21, { gloss: 0.5, metal: 0.4 }),
  tyre: mat(0.017, 0.017, 0.018, { gloss: 0.12 }),
  tread: mat(0.011, 0.011, 0.012, { gloss: 0.04 }),
  lamp: mat(0.72, 0.75, 0.78, { gloss: 1, metal: 0.35, glow: 1 }),
  lens: mat(0.045, 0.05, 0.055, { gloss: 1, metal: 0.1 }),
  tail: mat(0.36, 0.008, 0.008, { gloss: 0.9, glow: 0.75 }),
  amber: mat(0.65, 0.17, 0.01, { gloss: 0.9, glow: 0.25 }),
  plate: mat(0.62, 0.62, 0.58, { gloss: 0.3 }),
  skin: mat(0.2, 0.105, 0.062, { gloss: 0.15 }),
  hair: mat(0.012, 0.01, 0.009, { gloss: 0.25 }),
};

/** Smooth curve through [x, y] points without overshoot (monotone cubic). */
export function curve(pts) {
  const n = pts.length, d = [], m = [];
  for (let i = 0; i + 1 < n; i++) d.push((pts[i + 1][1] - pts[i][1]) / (pts[i + 1][0] - pts[i][0]));
  for (let i = 0; i < n; i++) m.push(i === 0 ? d[0] : i === n - 1 ? d[n - 2] : d[i - 1] * d[i] <= 0 ? 0 : (2 * d[i - 1] * d[i]) / (d[i - 1] + d[i]));
  return (x) => {
    if (x <= pts[0][0]) return pts[0][1];
    if (x >= pts[n - 1][0]) return pts[n - 1][1];
    let i = 0;
    while (x > pts[i + 1][0]) i++;
    const h = pts[i + 1][0] - pts[i][0], t = (x - pts[i][0]) / h, t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * pts[i][1] + (t3 - 2 * t2 + t) * h * m[i] + (3 * t2 - 2 * t3) * pts[i + 1][1] + (t3 - t2) * h * m[i + 1];
  };
}

/**
 * The outer skin of a body part.
 * @param o.z0 / o.z1       rear and front end          @param o.w        full width
 * @param o.bottom / o.top  heights along z (number or function)
 * @param o.sec             width factor by height       @param o.taper    width factor along z
 * @param o.lf / o.lr       length of the rounded zone at the nose / tail; o.nf / o.nr how square its corners are
 * @param o.rakeF / rakeR   how far the nose / tail moves along z at a given height
 * @param o.edge            radius between flank and roof @param o.crown   how much the top bulges in the middle
 * @param o.arches          [{ z, y, r }] wheel openings  @param o.flare   how far the wings stand out around them
 */
export function shell(o) {
  const fnOf = (v, d) => (typeof v === 'function' ? v : () => v ?? d);
  const s = { lf: 0.5, lr: 0.5, nf: 3, nr: 3, edge: 0.07, crown: 0.02, arches: [], flare: 0, roundF: 0, roundR: 0, ...o };
  const bottom = fnOf(o.bottom, 0), top0 = fnOf(o.top, 1), sec = fnOf(o.sec, 1), taper = fnOf(o.taper, 1), rF = fnOf(o.rakeF, 0), rR = fnOf(o.rakeR, 0);
  const tf = (z) => clamp01((z - (s.z1 - s.lf)) / s.lf), tr = (z) => clamp01((s.z0 + s.lr - z) / s.lr);
  const drop = (t, e) => (e && t > 0.6 ? e * (1 - sqrt(max(0, 1 - ((t - 0.6) / 0.4) ** 2))) : 0);
  s.top = (z) => top0(z) - drop(tf(z), s.roundF) - drop(tr(z), s.roundR);
  s.plan = (z) => (1 - tf(z) ** s.nf) ** (1 / s.nf) * (1 - tr(z) ** s.nr) ** (1 / s.nr) * taper(z);
  s.X = (z, y) => {
    let x = (s.w / 2) * s.plan(z) * sec(y);
    if (s.flare) for (const a of s.arches) { const d = (hypot(z - a.z, y - a.y) - a.r) / 0.2; if (d < 1) x += s.flare * (1 - max(0, d) ** 2) ** 2 * s.plan(z); }
    return x;
  };
  s.Z = (z, y) => z + rF(y) * tf(z) + rR(y) * tr(z);
  s.side = (z, y, k = 1) => [s.X(z, y) * k, y, s.Z(z, y)];
  /** Point on the nose (end 1) or tail (end -1) at angle a from the centre line: 0 middle, ±PI/2 flank. */
  s.end = (end, a, y) => {
    const n = end > 0 ? s.nf : s.nr, t = abs(cos(a)) ** (2 / n), z = end > 0 ? s.z1 - s.lf + s.lf * t : s.z0 + s.lr - s.lr * t;
    return [s.X(z, y) * sign(a || 1) * (abs(a) < 1e-9 ? 0 : 1), y, s.Z(z, y)];
  };
  s.over = (z, k) => { const y = s.top(z), x = s.X(z, y); return [x * k, y + s.crown * (1 - k * k) * min(1, (2 * x) / s.w), s.Z(z, y)]; };
  s.low = (z) => {
    let y = bottom(z);
    for (const a of s.arches) if (abs(z - a.z) <= a.r) y = max(y, a.y + sqrt(max(0, a.r * a.r - (z - a.z) ** 2)));
    return y;
  };
  s.bottom = bottom;
  return s;
}

export class Mesher {
  /** @param q level of detail: 0 close up, 1 across the street, 2 far away */
  constructor(q = 0) {
    this.q = q;
    this.pos = []; this.nrm = []; this.col = []; this.surf = []; this.axle = []; this.idx = [];
    this.lift = [0.004, 0.012, 0.05][q];         // clearance of patches: wider where the depth buffer is coarser
    this.wheel = [0, 0, 0];
    this.axles = [];
  }

  /** Pick a value by level of detail. */
  lod(a, b, c) { return [a, b, c][this.q]; }

  /**
   * A smooth sheet through fn(u, v), u and v from 0 to 1. It faces away from the point `ref`.
   * @param o.shade (u, v, p) -> brightness
   */
  sheet(fn, nu, nv, m, { ref = [0, 0.4, 0], shade = null } = {}) {
    const P = [], base = this.pos.length / 3, W = nu + 1;
    for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) P.push(fn(i / nu, j / nv, i, j));
    const N = P.map(() => [0, 0, 0]), F = [];
    let face = 0;
    const tri = (a, b, c) => {
      const p = P[a], q = P[b], r = P[c], ux = q[0] - p[0], uy = q[1] - p[1], uz = q[2] - p[2], vx = r[0] - p[0], vy = r[1] - p[1], vz = r[2] - p[2];
      const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
      if (x * x + y * y + z * z < 1e-16) return;
      for (const k of [a, b, c]) { N[k][0] += x; N[k][1] += y; N[k][2] += z; }
      face += x * (p[0] - ref[0]) + y * (p[1] - ref[1]) + z * (p[2] - ref[2]);
      F.push(a, b, c);
    };
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) { const a = j * W + i; tri(a, a + 1, a + W + 1); tri(a, a + W + 1, a + W); }
    const f = face < 0 ? -1 : 1;
    P.forEach((p, k) => {
      const n = N[k], l = (hypot(n[0], n[1], n[2]) || 1) * f;
      this._v(p, n[0] / l, n[1] / l, n[2] / l, m, shade ? shade((k % W) / nu, ((k / W) | 0) / nv, p) : 1);
    });
    for (let k = 0; k < F.length; k += 3) this.idx.push(base + F[k], base + F[k + (f > 0 ? 1 : 2)], base + F[k + (f > 0 ? 2 : 1)]);
  }

  _v(p, nx, ny, nz, m, k = 1) {
    this.pos.push(p[0], p[1], p[2]); this.nrm.push(nx, ny, nz);
    this.col.push(m.c[0] * k, m.c[1] * k, m.c[2] * k); this.surf.push(...m.s); this.axle.push(...this.wheel);
  }

  /** The skin of a shell, its wheel wells, and a dark floor so nobody looks through it. */
  skin(s, m = M.paint, { side = this.lod(9, 4, 2), top = this.lod(6, 2, 1), arc = this.lod(4, 2, 1), len = this.lod(16, 5, 2), ends = this.lod(9, 3, 2), arch = this.lod(12, 5, 0), floor = true, ao = true } = {}) {
    const zs = [];
    const za = s.z0 + s.lr, zb = s.z1 - s.lf;
    for (let i = 0; i <= len; i++) zs.push(lerp(za, zb, i / len));
    for (let i = 1; i <= ends; i++) { const a = (1 - i / ends) * (PI / 2); zs.push(za - s.lr * cos(a) ** (2 / s.nr), zb + s.lf * cos(a) ** (2 / s.nf)); }
    if (this.q < 2) for (const a of s.arches) {
      for (let i = 0; i <= arch; i++) zs.push(a.z - a.r * cos((i / arch) * PI));
      zs.push(a.z - a.r - 1e-4, a.z + a.r + 1e-4);
    }
    zs.sort((a, b) => a - b);
    const Z = zs.filter((z, i) => !i || z - zs[i - 1] > 5e-5);
    const half = side + arc + top, n = half * 2;
    this.sheet((_u, _v, i, j) => {
      const z = Z[j], k = i <= half ? i : n - i, sg = i <= half ? 1 : -1;
      const yb = this.q === 2 ? s.bottom(z) : s.low(z), yt = max(yb + 0.004, s.top(z)), xt = s.X(z, yt), r = min(s.edge, (yt - yb) * 0.45, xt * 0.6);
      let x, y;
      if (k <= side) { y = lerp(yb, yt - r, k / side); x = s.X(z, y); }
      else if (k <= side + arc) { const a = ((k - side) / arc) * (PI / 2); x = s.X(z, yt - r) - r * (1 - cos(a)); y = yt - r + r * sin(a); }
      else { const xe = s.X(z, yt - r) - r, q = 1 - (k - side - arc) / top; x = xe * q; y = yt + s.crown * (1 - q * q) * min(1, (2 * xt) / s.w); }
      return [x * sg, y, s.Z(z, y)];
    }, n, Z.length - 1, m, { ref: [0, (s.bottom(0) + s.top((s.z0 + s.z1) / 2)) / 2, (s.z0 + s.z1) / 2], shade: ao ? (_u, _v, p) => lerp(0.55, 1, clamp01((p[1] - 0.12) / 0.45)) : null });
    for (const a of s.arches) this.well(s, a);
    if (floor && this.q < 2) {
      const inset = s.arches.length ? s.w / 2 - 0.34 : s.w / 2 - 0.05, yb = s.bottom((s.z0 + s.z1) / 2);
      this.box(-inset, inset, yb + 0.02, yb + 0.05, s.z0 + 0.25, s.z1 - 0.25, M.dark);
      if (s.arches.length) for (const a of s.arches) this.box(-inset, inset, yb, a.y + a.r, a.z - a.r - 0.05, a.z + a.r + 0.05, M.dark);
    }
  }

  /** Dark lining between a wheel opening and the inside of the wing. */
  well(s, a) {
    if (this.q === 2) return;
    const yb = s.bottom(a.z), n = this.lod(14, 7, 0);
    for (const k of [1, -1]) this.sheet((u, v) => {
      const g = lerp(-0.25, PI + 0.25, u), z = a.z + a.r * cos(min(PI, max(0, g))), y = max(yb, a.y + (g < 0 || g > PI ? (g < 0 ? g : PI - g) * 1.2 : a.r * sin(g)));
      return [lerp(s.X(z, y) - 0.004, s.w / 2 - 0.36, v) * k, y, s.Z(z, y)];
    }, n, 1, M.dark, { ref: [k * s.w, a.y + a.r * 3, a.z] });
  }

  /** Lift a point of a surface p(a, b) off along its normal. `out` is a point inside the body. */
  _off(p, a, b, d, out) {
    const e = 1e-3, o = p(a, b), q = p(a + e, b), r = p(a, b + e);
    const ux = q[0] - o[0], uy = q[1] - o[1], uz = q[2] - o[2], vx = r[0] - o[0], vy = r[1] - o[1], vz = r[2] - o[2];
    let x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
    const l = hypot(x, y, z) || 1, f = x * (o[0] - out[0]) + y * (o[1] - out[1]) + z * (o[2] - out[2]) < 0 ? -d / l : d / l;
    return [o[0] + x * f, o[1] + y * f, o[2] + z * f];
  }

  /**
   * Patch on both flanks between z0..z1 and heights y0..y1 (numbers, or functions of the position along the
   * other axis: z of v, y of z). `cut` rounds the corners by that many metres.
   */
  flank(s, z0, z1, y0, y1, m, { nu = this.lod(8, 3, 1), nv = this.lod(5, 2, 1), up = 1, sides = [1, -1], cut = 0 } = {}) {
    const f = (v) => (typeof v === 'function' ? v : () => v), Z0 = f(z0), Z1 = f(z1), Y0 = f(y0), Y1 = f(y1);
    for (const k of sides) this.sheet((u, v) => {
      const za = Z0(v), zb = Z1(v), z = lerp(za, zb, u);
      let a = Y0(z), b = Y1(z);
      if (cut) { const e = min(z - za, zb - z), c = e < cut ? cut - sqrt(max(0, cut * cut - (cut - e) ** 2)) : 0; a += c; b -= c; }
      const y = lerp(a, b, v);
      return this._off((p, q) => s.side(p, q, k), z, y, this.lift * up, [0, y - 0.05, z]);
    }, nu, nv, m, { ref: [0, 0.4, lerp(Z0(0.5), Z1(0.5), 0.5)] });
  }

  /** Patch on the nose (end 1) or the tail (-1) between angles a0..a1 and heights y0..y1; `both` mirrors it. */
  face(s, end, a0, a1, y0, y1, m, { nu = this.lod(10, 4, 1), nv = this.lod(4, 2, 1), up = 1, both = false, cut = 0 } = {}) {
    const f = (v) => (typeof v === 'function' ? v : () => v), A0 = f(a0), A1 = f(a1), Y0 = f(y0), Y1 = f(y1);
    for (const k of both ? [1, -1] : [1]) this.sheet((u, v) => {
      const aa = A0(v), ab = A1(v), a = lerp(aa, ab, u);
      let lo = Y0(a), hi = Y1(a);
      if (cut) { const e = min(a - aa, ab - a), c = e < cut ? cut - sqrt(max(0, cut * cut - (cut - e) ** 2)) : 0; lo += c * (hi - lo); hi -= c * (hi - lo); }
      const y = lerp(lo, hi, v), t = abs(a) < 2e-3 ? 2e-3 : a;
      return this._off((p, q) => s.end(end, p, q), t * k, y, this.lift * up, [0, y - 0.02, (s.z0 + s.z1) / 2]);
    }, nu, nv, m, { ref: [0, 0.4, (s.z0 + s.z1) / 2] });
  }

  /** Patch on the upper surface between z0..z1 and k0..k1 (-1..1 across the width). */
  roof(s, z0, z1, k0, k1, m, { nu = this.lod(8, 3, 1), nv = this.lod(6, 2, 1), up = 1 } = {}) {
    this.sheet((u, v) => { const p = s.over(lerp(z0, z1, v), lerp(k0, k1, u)); p[1] += this.lift * up; return p; }, nu, nv, m, { ref: [0, -9, (z0 + z1) / 2] });
  }

  /** Thin dark lines where panels meet. Points are [z, y] on the flank. */
  seams(s, lines, w = 0.007) {
    if (this.q) return;
    for (const pts of lines) for (let i = 0; i + 1 < pts.length; i++) {
      const [z0, y0] = pts[i], [z1, y1] = pts[i + 1], l = hypot(z1 - z0, y1 - y0), nz = (-(y1 - y0) / l) * w, ny = ((z1 - z0) / l) * w;
      for (const k of [1, -1]) this.sheet((u, v) => this._off((p, q) => s.side(p, q, k), lerp(z0, z1, u) + nz * (v - 0.5), lerp(y0, y1, u) + ny * (v - 0.5), 0.003, [0, y0, z0]), max(1, Math.round(l / 0.12)), 1, M.gap, { ref: [0, 0.4, z0] });
    }
  }

  box(x0, x1, y0, y1, z0, z1, m, round = 0) {
    const c = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2], h = [(x1 - x0) / 2, (y1 - y0) / 2, (z1 - z0) / 2];
    const r = this.q === 0 ? min(round, h[0], h[1], h[2]) : 0;
    if (r) {
      // rounded: a sphere's directions pushed out to the corners
      const n = 8;
      this.sheet((_u, _v, i, j) => {
        const a = (i / 16) * 2 * PI, b = (j / n - 0.5) * PI, d = [cos(b) * cos(a + 0.001), sin(b), cos(b) * sin(a + 0.001)];
        return d.map((e, k) => c[k] + (abs(e) < 1e-6 ? 0 : sign(e)) * (h[k] - r) + e * r);
      }, 16, n, m, { ref: c });
      return;
    }
    for (let a = 0; a < 3; a++) for (const d of [1, -1]) {
      const b = (a + 1) % 3, e = (a + 2) % 3, base = this.pos.length / 3, n = [0, 0, 0];
      n[a] = d;
      for (const [i, j] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { const p = []; p[a] = c[a] + h[a] * d; p[b] = c[b] + h[b] * i; p[e] = c[e] + h[e] * j; this._v(p, ...n, m); }
      if (d > 0) this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3); else this.idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
    }
  }

  /** Round bar through points [x, y, z]; r is a radius or one per point. */
  tube(pts, r, m, { n = this.lod(8, 5, 3), mirror = false, caps = true } = {}) {
    const R = (i) => (Array.isArray(r) ? r[i] : r);
    const V = pts.map((p) => new THREE.Vector3(...p)), dir = V.map((_, i) => new THREE.Vector3().subVectors(V[min(i + 1, V.length - 1)], V[max(i - 1, 0)]).normalize());
    let nx = new THREE.Vector3(1, 0, 0);
    if (abs(dir[0].x) > 0.8) nx.set(0, 1, 0);
    const F = dir.map((d) => { nx = nx.clone().addScaledVector(d, -nx.dot(d)).normalize(); return [nx, new THREE.Vector3().crossVectors(d, nx)]; });
    for (const k of mirror ? [1, -1] : [1]) {
      const base = this.pos.length / 3;
      const ring = (i, rad, tilt) => {
        for (let j = 0; j <= n; j++) {
          const a = (j / n) * 2 * PI, c = cos(a), s = sin(a), [e, f] = F[i], d = dir[i];
          const ox = e.x * c + f.x * s, oy = e.y * c + f.y * s, oz = e.z * c + f.z * s;
          this._v([(V[i].x + ox * rad) * k, V[i].y + oy * rad, V[i].z + oz * rad], (tilt ? d.x * tilt : ox) * k, tilt ? d.y * tilt : oy, tilt ? d.z * tilt : oz, m);
        }
      };
      const wall = (a, b) => { for (let j = 0; j < n; j++) { const p = a + j, q = b + j; if (k > 0) this.idx.push(p, p + 1, q, q, p + 1, q + 1); else this.idx.push(p, q, p + 1, q, q + 1, p + 1); } };
      for (let i = 0; i < V.length; i++) ring(i, R(i), 0);
      for (let i = 0; i + 1 < V.length; i++) wall(base + i * (n + 1), base + (i + 1) * (n + 1));
      if (caps && this.q < 2) for (const [i, t] of [[0, -1], [V.length - 1, 1]]) {
        const b = this.pos.length / 3;
        ring(i, 0, t); ring(i, R(i), t);
        if (t < 0) wall(b, b + n + 1); else wall(b + n + 1, b);
      }
    }
  }

  ball(x, y, z, rx, ry, rz, m, { n = this.lod(12, 7, 4), from = -0.5, to = 0.5 } = {}) {
    this.sheet((u, v) => { const a = u * 2 * PI, b = lerp(from, to, v) * PI; return [x + rx * cos(b) * cos(a), y + ry * sin(b), z + rz * cos(b) * sin(a)]; }, n, max(3, n >> 1), m, { ref: [x, y, z] });
  }

  /**
   * Surface of revolution about the axle through (y, z). Profile points are [x, radius]; k mirrors it.
   * Listed from the inner rim over the tread to the outer face it looks outwards; s = -1 turns it round.
   */
  lathe(prof, y, z, x, k, n, m, { bump = null, shade = null, s = 1 } = {}) {
    const P = prof.length - 1, base = this.pos.length / 3;
    // normals from the profile, so the seam around the wheel stays smooth
    const N = prof.map((_, i) => { const a = prof[max(0, i - 1)], b = prof[min(P, i + 1)], dx = b[0] - a[0], dr = b[1] - a[1], l = hypot(dx, dr) || 1; return [-dr / l, dx / l]; });
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * 2 * PI, c = cos(a), sn = sin(a);
      for (let j = 0; j <= P; j++) {
        const r = prof[j][1] * (bump ? bump(i, j) : 1);
        this._v([x + prof[j][0] * k, y + sn * r, z + c * r], N[j][0] * s * k, sn * N[j][1] * s, c * N[j][1] * s, m, shade ? shade(i, j) : 1);
      }
    }
    for (let i = 0; i < n; i++) for (let j = 0; j < P; j++) {
      const a = base + i * (P + 1) + j, b = a + P + 1;
      if ((k > 0) === (s > 0)) this.idx.push(a, a + 1, b, b, a + 1, b + 1); else this.idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }

  /**
   * One wheel. @param x centre of the tyre  @param k side its face looks to (1 = +x, -1)
   * @param style 'alloy' car, 'steel' lorry, 'wire' cycle, 'cast' motorbike
   */
  roller(x, y, z, r, w, k, style) {
    const hw = w / 2, q = this.q, bike = style === 'wire' || style === 'cast';
    const N = this.lod(30, 13, 7), rim = r * (style === 'wire' ? 0.9 : style === 'cast' ? 0.74 : style === 'steel' ? 0.6 : 0.68);
    this.wheel = [y, z, 1 / r];
    const L = (p, m, o) => this.lathe(p, y, z, x, k, N, m, o);
    if (q === 2) {
      L(bike ? [[-hw, rim], [-hw, r], [hw, r], [hw, rim]] : [[-hw, r], [hw, r], [hw, rim]], M.tyre);
      if (style !== 'wire') L([[hw, rim], [hw * 0.8, 0]], M.alloy);
      this.wheel = [0, 0, 0];
      return;
    }
    if (q === 1) L([[-hw * 0.9, bike ? rim : r * 0.9], [-hw * 0.8, r * 0.985], [hw * 0.8, r * 0.985], [hw, lerp(rim, r, 0.5)], [hw * 0.86, rim]], M.tyre);
    else {
      // tyre: bulging sidewall, rounded shoulder, tread with grooves and blocks
      L([[-hw * 0.86, rim], [-hw, lerp(rim, r, 0.45)], [-hw * 0.94, r * 0.955], [-hw * 0.8, r * 0.985]], M.tyre);
      L([[hw * 0.8, r * 0.985], [hw * 0.94, r * 0.955], [hw, lerp(rim, r, 0.45)], [hw * 0.86, rim]], M.tyre);
      if (q === 0 && !bike) {
        const g = 0.968;
        L([[-hw * 0.8, r * 0.985], [-hw * 0.4, r], [-hw * 0.38, r * g], [-hw * 0.3, r * g], [-hw * 0.28, r], [hw * 0.28, r], [hw * 0.3, r * g], [hw * 0.38, r * g], [hw * 0.4, r], [hw * 0.8, r * 0.985]], M.tread,
          { shade: (i, j) => (j === 2 || j === 3 || j === 6 || j === 7 ? 0.3 : i % 2 ? 0.75 : 1.25), bump: (i, j) => ((j < 2 || j > 7) && i % 2 && i !== N ? 0.985 : 1) });
      } else L([[-hw * 0.8, r * 0.985], [0, r], [hw * 0.8, r * 0.985]], M.tread);
    }

    if (style === 'alloy') {
      L(q ? [[hw * 0.86, rim], [hw * 0.2, rim * 0.88]] : [[hw * 0.86, rim], [hw * 0.92, rim * 0.985], [hw * 0.8, rim * 0.93], [hw * 0.2, rim * 0.88]], M.alloy);
      L([[hw * 0.2, rim * 0.9], [hw * 0.12, 0.001]], M.dark);
      if (q === 0) L([[hw * 0.22, rim * 0.68], [hw * 0.24, rim * 0.3]], M.steel);
      const spokes = 5;
      for (let i = 0; i < spokes; i++) for (const d of q ? [0] : [-0.17, 0.17]) {
        const a0 = (i / spokes) * 2 * PI + d * 0.6, a1 = (i / spokes) * 2 * PI + d * 1.7, t0 = q ? 0.17 : 0.075, t1 = q ? 0.12 : 0.055;
        const at = (a, rad, t, dx) => [x + k * dx, y + rad * sin(a) + t * r * cos(a), z + rad * cos(a) - t * r * sin(a)];
        // slightly domed bar: face and both flanks in one sheet
        this.sheet((u, v) => {
          const rad = lerp(r * 0.09, rim * 0.95, v), t = lerp(t0, t1, v) * [-1, -0.8, 0.8, 1][Math.round(u * 3)], out = lerp(hw * 0.9, hw * 0.84, v) - 0.03 * sin(v * PI) * (hw / 0.1);
          return at(lerp(a0, a1, v), rad, t, u < 0.2 || u > 0.8 ? out - hw * 0.45 : out);
        }, 3, this.lod(3, 1, 1), M.alloy, { ref: [x - k, y, z] });
      }
      if (!q) L([[hw * 0.5, rim * 0.24], [hw * 0.9, rim * 0.21], [hw * 0.98, rim * 0.12], [hw, 0.001]], M.alloy);
    } else if (style === 'steel') {
      L([[hw * 0.86, rim], [hw * 0.9, rim * 0.95], [hw * 0.35, rim * 0.88], [hw * 0.2, rim * 0.74], [hw * 0.42, rim * 0.52], [hw * 0.45, rim * 0.34]], M.alloy);
      L([[hw * 0.45, rim * 0.34], [hw * 0.95, rim * 0.3], [hw * 1.02, rim * 0.2], [hw * 1.02, 0.001]], M.steel);
      if (q === 0) for (let i = 0; i < 10; i++) {
        const a = (i / 10) * 2 * PI, c = cos(a), s = sin(a);
        this.tube([[x + k * hw * 0.4, y + s * rim * 0.44, z + c * rim * 0.44], [x + k * hw * 0.55, y + s * rim * 0.44, z + c * rim * 0.44]], r * 0.03, M.steel, { n: 6 });
        const b = a + PI / 10, e = rim * 0.7;                 // hand holes
        this.sheet((u, v) => { const t = u * 2 * PI, rr = r * 0.055 * v; return [x + k * (hw * 0.27 + 0.012), y + sin(b) * e + sin(t) * rr, z + cos(b) * e + cos(t) * rr]; }, 8, 1, M.dark, { ref: [x - k, y, z] });
      }
    } else {
      // two-wheelers: open wheels, the same from both sides
      for (const f of [1, -1]) L([[hw * 0.86 * f, rim], [hw * 0.7 * f, rim * 0.93], [0, rim * 0.92]], M.alloy, { s: f });
      L([[-hw * 0.9, rim * 0.12], [hw * 0.9, rim * 0.12]], M.alloy);
      const n = style === 'wire' ? this.lod(20, 8, 0) : 5;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * 2 * PI, b = a + (style === 'wire' ? (i % 2 ? 0.35 : -0.35) : 0), e = style === 'wire' ? (i % 2 ? 1 : -1) * hw * 0.7 : 0;
        this.tube([[x + e, y + sin(a) * rim * 0.1, z + cos(a) * rim * 0.1], [x, y + sin(b) * rim * 0.94, z + cos(b) * rim * 0.94]], style === 'wire' ? 0.0035 : [0.024, 0.015], M.alloy, { n: style === 'wire' ? 3 : this.lod(6, 4, 3), caps: false });
      }
      if (style === 'cast') for (const f of [1, -1]) L([[(hw * 0.8 + 0.004) * f, rim * 0.62], [(hw * 0.8 + 0.004) * f, rim * 0.34]], M.steel, { s: f });
    }
    this.wheel = [0, 0, 0];
  }

  /** Person on a saddle: hips at (y, z), hands and feet where the vehicle wants them. */
  person({ y, z, hand, foot, shirt, legs, helmet = null, lean = 0.12 }) {
    const n = this.lod(9, 5, 3), S = mat(...shirt, { gloss: 0.06 }), P = mat(...legs, { gloss: 0.06 }), sy = y + 0.5, sz = z + lean;
    this.tube([[0, y - 0.04, z - 0.02], [0, y + 0.1, z], [0, y + 0.32, z + lean * 0.7], [0, sy - 0.02, sz], [0, sy + 0.06, sz + 0.01]], [0.14, 0.155, 0.165, 0.15, 0.06], S, { n });
    this.tube([[0, sy + 0.02, sz], [0, sy + 0.13, sz + 0.03]], 0.05, M.skin, { n });
    const hy = sy + 0.23, hz = sz + 0.05;
    this.ball(0, hy, hz, 0.078, 0.115, 0.095, M.skin);
    if (helmet) { this.ball(0, hy + 0.02, hz - 0.012, 0.125, 0.135, 0.145, mat(...helmet, { gloss: 0.8 }), { from: -0.2 }); if (this.q < 2) this.ball(0, hy + 0.005, hz + 0.025, 0.105, 0.05, 0.118, M.glass, { from: -0.5 }); }
    else this.ball(0, hy + 0.025, hz - 0.015, 0.086, 0.108, 0.098, M.hair, { from: 0.02 });
    const r = 0.045;
    this.tube([[0.17, sy - 0.03, sz], [0.25, lerp(sy, hand[1], 0.6) - 0.06, lerp(sz, hand[2], 0.42)], [hand[0], hand[1] + 0.02, hand[2] - 0.03]], [0.058, r, 0.034], S, { n, mirror: true });
    this.ball(hand[0], hand[1] + 0.02, hand[2], 0.04, 0.035, 0.05, M.skin, { n: this.lod(7, 5, 3) });
    this.ball(-hand[0], hand[1] + 0.02, hand[2], 0.04, 0.035, 0.05, M.skin, { n: this.lod(7, 5, 3) });
    for (const k of [1, -1]) {
      const f = k > 0 ? foot : foot2(foot), knee = [f[0] + 0.05, lerp(y, f[1], 0.36) + 0.1, max(z, f[2]) + 0.24];
      this.tube([[0.08 * k, y, z], [knee[0] * k, knee[1], knee[2]], [f[0] * k, f[1] + 0.07, f[2] - 0.05]], [0.088, 0.064, 0.042], P, { n });
      if (this.q < 2) this.box(f[0] * k - 0.045, f[0] * k + 0.045, f[1], f[1] + 0.07, f[2] - 0.09, f[2] + 0.16, M.hair, 0.03);
    }
  }

  build() {
    const g = new THREE.BufferGeometry(), put = (n, a, k) => g.setAttribute(n, new THREE.Float32BufferAttribute(a, k));
    put('position', this.pos, 3); put('normal', this.nrm, 3); put('color', this.col, 3); put('surf', this.surf, 4); put('axle', this.axle, 3);
    g.setIndex(this.idx);
    g.userData.axles = this.axles;
    return g;
  }
}
/** The other foot: half a pedal turn away when the rider pedals. */
const foot2 = (f) => (f[3] ? [f[0], f[1] + f[3], f[2]] : f);
