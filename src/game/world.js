// What the player can stand on and bump into: street and roof heights, building outlines, vehicle boxes.
// All positions are city-local metres; a heading h points along (sin h, cos h), like the traffic.
import { KERB_H } from '../city/roadmesh.js';

const ROAD_CELL = 40;                  // must match roads.js

export const solid = (b) => !!b && b.state !== 'destroyed' && b.state !== 'gone';

/** Height of the walkable surface: terrain, carriageway, raised footpath or median. */
export function groundAt(city, x, z) {
  const base = city.heightAt(x, z);
  const cell = city.roads?.grid.get(Math.floor(x / ROAD_CELL) * 4096 + Math.floor(z / ROAD_CELL));
  if (!cell) return base;
  let road = 0, pave = 0;
  for (const { seg, i } of cell) {
    const p = seg.pts, ax = p[i * 2], az = p[i * 2 + 1], dx = p[i * 2 + 2] - ax, dz = p[i * 2 + 3] - az;
    const L2 = dx * dx + dz * dz || 1;
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / L2));
    const d = Math.hypot(x - ax - dx * t, z - az - dz * t);
    const lift = seg.lift + (seg.vis?.jit || 0), w = seg.walk;
    if (d <= seg.width / 2) road = Math.max(road, lift);
    else if (w.h && d <= w.off + w.w / 2 && ((z - az) * dx - (x - ax) * dz > 0 ? w.right : w.left)) pave = Math.max(pave, lift + w.h);
  }
  return base + (road || pave);          // the carriageway cuts through footpaths at junctions
}
export const STEP_H = KERB_H + 0.3;      // tallest step taken without jumping

/** Standing building at a point that reaches above height y. */
export function wallAt(city, x, z, y) {
  const b = city.buildings?.at(x, z);
  return solid(b) && y < b.top - 0.3 ? b : null;
}

/** Closest point of a building outline: distance and the outward normal there. */
export function outline(b, x, z, out = {}) {
  const r = b.ring;
  let best = Infinity;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const ax = r[j], az = r[j + 1], dx = r[i] - ax, dz = r[i + 1] - az, L2 = dx * dx + dz * dz;
    if (L2 < 1e-6) continue;
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / L2));
    const px = ax + dx * t, pz = az + dz * t, d = Math.hypot(x - px, z - pz);
    if (d < best) { best = d; out.x = px; out.z = pz; out.ex = dx; out.ez = dz; }
  }
  out.d = best;
  const inside = pip(x, z, r);
  let nx = x - out.x, nz = z - out.z, l = Math.hypot(nx, nz);
  if (l < 1e-4) { nx = out.ez; nz = -out.ex; l = Math.hypot(nx, nz) || 1; }
  const s = inside ? -1 / l : 1 / l;
  out.nx = nx * s; out.nz = nz * s; out.inside = inside;
  return out;
}

function pip(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const zi = ring[i + 1], zj = ring[j + 1];
    if ((zi > z) !== (zj > z) && x < ((ring[j] - ring[i]) * (z - zi)) / (zj - zi) + ring[i]) inside = !inside;
  }
  return inside;
}

/** Point in a vehicle's own frame: f forward, l to its left. */
export function toBox(car, x, z, out = {}) {
  const dx = x - car.x, dz = z - car.z, s = Math.sin(car.head), c = Math.cos(car.head);
  out.f = dx * s + dz * c; out.l = dx * c - dz * s;
  return out;
}
export function boxDistance(car, x, z) {
  const p = toBox(car, x, z);
  return Math.hypot(Math.max(0, Math.abs(p.f) - car.len / 2), Math.max(0, Math.abs(p.l) - car.w / 2));
}

const _o = {}, _p = {};
/** Pushes a body of radius r out of buildings and vehicles; removes the velocity going into them. */
export function resolveBody(city, body, r, cars) {
  const B = city.buildings;
  for (let pass = 0; pass < 3; pass++) {
    let hit = false;
    const seen = new Set();
    for (let k = 0; k < 9 && B; k++) {
      const a = (k / 8) * Math.PI * 2, rr = k < 8 ? r : 0;
      const b = wallAt(city, body.x + Math.cos(a) * rr, body.z + Math.sin(a) * rr, body.y);
      if (!b || seen.has(b)) continue;
      seen.add(b);
      const o = outline(b, body.x, body.z, _o), push = o.inside ? r + o.d : r - o.d;
      if (push > 0) { shove(body, o.nx, o.nz, push); hit = true; }
    }
    for (const c of cars) {
      if (Math.abs(c.x - body.x) > 9 || Math.abs(c.z - body.z) > 9 || body.y > c.y + c.h) continue;
      const p = toBox(c, body.x, body.z, _p), of = c.len / 2 + r - Math.abs(p.f), ol = c.w / 2 + r - Math.abs(p.l);
      if (of <= 0 || ol <= 0) continue;
      const s = Math.sin(c.head), k = Math.cos(c.head);
      if (ol < of) { const q = Math.sign(p.l) || 1; shove(body, k * q, -s * q, ol); } else { const q = Math.sign(p.f) || 1; shove(body, s * q, k * q, of); }
      hit = true;
    }
    if (!hit) break;
  }
}
function shove(b, nx, nz, d) {
  b.x += nx * d; b.z += nz * d;
  const v = b.vx * nx + b.vz * nz;
  if (v < 0) { b.vx -= v * nx; b.vz -= v * nz; }
}
