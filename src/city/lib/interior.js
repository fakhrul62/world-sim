// Interior mapping: a furnished room behind every window pane, without any geometry.
//
// The view ray that reaches the glass is followed on into a box the size of the room and shaded where it
// lands: side walls, back wall with a door and a picture, floor, ceiling lamp, one piece of furniture
// standing free in the room, curtains or blinds just behind the glass. Everything is procedural (no
// texture lookups), so it can sit behind a real branch and costs nothing beyond `near` = 0.
import { Fn, If, hash, vec2, vec3, float, mix, step, smoothstep, floor, fract, abs, min, max, sin, cos, atan, dot, length } from 'three/tsl';

export const HOME = 0, OFFICE = 1, STORE = 2;

const inBox = (p, x0, x1, y0, y1) => step(x0, p.x).mul(step(p.x, x1)).mul(step(y0, p.y)).mul(step(p.y, y1));

/**
 * Light (linear radiance) that comes out through a window pane.
 *   p     vec2   where the ray enters, metres from the lower left corner of the room (seen from outside)
 *   room  vec3   width, height, depth in metres
 *   dir   vec3   view ray: x to the right along the wall, y up, z into the building (> 0)
 *   key   float  whole number that identifies the room; the same key always gives the same room
 *   lamp  vec3   lamp light, 0 when the lights are off
 *   day   vec3   daylight outside
 *   kind  float  HOME, OFFICE or STORE
 *   near  float  1 = full room, 0 = plain pane of the same average brightness
 */
export const interior = Fn(([p, room, dir, key, lamp, day, kind, near]) => {
  const rnd = (i) => hash(key.add(i * 7919));
  const office = step(0.5, kind).mul(step(kind, 1.5)), store = step(1.5, kind), home = step(kind, 0.5);
  // plain glass: what the room averages to from far away
  const out = day.mul(rnd(1).mul(0.09).add(0.05)).add(lamp.mul(rnd(2).mul(0.3).add(0.42))).toVar();

  If(near.greaterThan(0.004), () => {
    // ---- where the ray lands ----
    const s = step(0.0, dir), g = s.mul(2.0).sub(1.0).mul(max(abs(dir), vec3(1e-4)));
    const tx = room.x.mul(s.x).sub(p.x).div(g.x).toVar(), ty = room.y.mul(s.y).sub(p.y).div(g.y).toVar(), tz = room.z.div(g.z).toVar();
    const t = min(tx, min(ty, tz)).toVar();
    const q = vec3(p, 0.0).add(dir.mul(t)).toVar();
    const back = step(tz, min(tx, ty)).toVar(), side = step(tx, min(ty, tz)).mul(back.oneMinus()).toVar();
    const flat = back.add(side).oneMinus().clamp(0.0, 1.0).toVar();

    // ---- walls ----
    const paint = mix(mix(vec3(0.74, 0.68, 0.55), vec3(0.5, 0.62, 0.64), step(0.6, rnd(3))), vec3(0.78, 0.77, 0.73), rnd(4)).toVar();
    const wall = paint.mul(mix(float(1.0), float(0.82), side)).toVar();
    wall.mulAssign(smoothstep(0.08, 0.14, q.y).mul(0.45).add(0.55));                         // skirting board
    const doorX = rnd(5).mul(max(room.x.sub(1.2), 0.1)).add(0.1);
    wall.assign(mix(wall, mix(vec3(0.2, 0.11, 0.06), vec3(0.5, 0.48, 0.44), step(0.6, rnd(6))), inBox(q, doorX, doorX.add(0.85), 0.0, 2.05).mul(back)));
    const picX = fract(rnd(5).add(0.5)).mul(max(room.x.sub(1.3), 0.1)).add(0.2);
    wall.assign(mix(wall, vec3(rnd(7), rnd(8), rnd(9)).mul(0.45).add(0.08), inBox(q, picX, picX.add(0.8), 1.35, 1.9).mul(back).mul(home)));
    // shops: shelves full of goods on every wall
    const along = mix(q.z, q.x, back), shelf = vec2(along.mul(4.5), q.y.mul(2.4)), item = floor(shelf), f = fract(shelf);
    const gk = item.x.add(item.y.mul(37.0)).add(key.mul(3.0)).add(back.mul(500.0)).add(900.0).toVar();
    const goods = vec3(hash(gk), hash(gk.add(4001.0)), hash(gk.add(8009.0))).mul(0.62).add(0.12);
    const onShelf = step(0.1, f.x).mul(step(0.14, f.y)).mul(step(f.y, hash(gk.add(12007.0)).mul(0.45).add(0.5))).mul(step(q.y, 2.1));
    wall.assign(mix(wall, mix(vec3(0.3, 0.27, 0.23), goods, onShelf), store.mul(step(q.y, 2.15))));

    // ---- floor and ceiling ----
    const tile = step(0.04, fract(q.x.mul(1.7))).mul(step(0.04, fract(q.z.mul(1.7)))).mul(0.12).add(0.88);
    const ground = mix(vec3(0.5, 0.46, 0.4).mul(tile), vec3(0.3, 0.18, 0.09).mul(fract(sin(floor(q.z.mul(7.0)).mul(12.7)).mul(43.7)).mul(0.25).add(0.8)), step(0.55, rnd(10)).mul(home));
    const col = wall.mul(back.add(side)).add(mix(ground, vec3(0.82), s.y).mul(flat)).toVar();

    // ---- furniture: one upright slab standing free in the room (sofa, cupboard, desk, counter) ----
    const zf = room.z.mul(rnd(11).mul(0.3).add(0.4)), tf = zf.div(g.z);
    const h = vec2(p.x.add(dir.x.mul(tf)), p.y.add(dir.y.mul(tf))).toVar();
    const tall = step(0.72, rnd(12)).mul(home);
    const fw = mix(rnd(13).mul(0.7).add(1.2), float(0.9), tall), fx = rnd(14).mul(max(room.x.sub(fw), 0.05));
    const fh = mix(mix(rnd(15).mul(0.2).add(0.72), float(1.95), tall), float(1.02), store);
    const hit = inBox(h, mix(fx, room.x.mul(0.12), store), mix(fx.add(fw), room.x.mul(0.7), store), 0.0, fh).mul(step(tf, t)).toVar();
    const cloth = mix(vec3(rnd(16), rnd(17), rnd(18)).mul(0.4).add(0.07), vec3(0.34, 0.31, 0.28), max(office, tall));
    col.assign(mix(col, cloth.mul(smoothstep(fh.sub(0.12), fh, h.y).mul(0.5).add(0.75)), hit));
    // desk screens / the shopkeeper behind the counter
    const mid = fx.add(fw.mul(0.5)), keeper = room.x.mul(0.4);
    const head = step(length(h.sub(vec2(keeper, 1.6))), 0.12), body = inBox(h, keeper.sub(0.22), keeper.add(0.22), 1.0, 1.46);
    const extra = inBox(h, mid.sub(0.28), mid.add(0.28), fh.add(0.08), fh.add(0.42)).mul(office).add(max(head, body).mul(store).mul(step(0.4, rnd(19)))).clamp(0.0, 1.0).mul(step(tf, t));
    col.assign(mix(col, mix(vec3(0.05, 0.06, 0.08), mix(vec3(0.16, 0.2, 0.36), vec3(0.34, 0.2, 0.13), head), store), extra));
    const depth = mix(q.z, zf, max(hit, extra)).toVar();

    // ---- light: daylight fades into the depth of the room, the lamp hangs in the middle ----
    const at = mix(q, vec3(h, zf), max(hit, extra)).toVar();
    const toLamp = at.sub(vec3(room.x.mul(0.5), room.y.sub(0.35), room.z.mul(0.5)));
    const fall = dot(toLamp, toLamp).mul(0.16).add(1.0).reciprocal();
    const corner = min(min(at.x, room.x.sub(at.x)), min(at.y, room.y.sub(at.y))).mul(3.0).clamp(0.0, 1.0).mul(0.3).add(0.7);
    const sky = day.mul(depth.mul(-0.42).exp()).mul(0.4);
    const lit = col.mul(corner).mul(sky.add(lamp.mul(fall.mul(1.3)))).toVar();
    // the lamp itself: a globe at home, strips in offices and shops
    const strip = step(abs(fract(q.z.mul(0.5)).sub(0.5)), 0.08).mul(step(0.35, q.x)).mul(step(q.x, room.x.sub(0.35)));
    const globe = step(length(q.xz.sub(room.xz.mul(0.5))), 0.24);
    lit.addAssign(lamp.mul(mix(strip, globe.mul(step(0.5, rnd(27))), home)).mul(flat).mul(s.y).mul(hit.oneMinus()).mul(1.5));
    // homes: a ceiling fan, and in every other room a tube light on the back wall instead of the globe
    const tf2 = room.y.sub(0.42).sub(p.y).div(max(dir.y, 1e-3)), fan = vec2(p.x.add(dir.x.mul(tf2)), dir.z.mul(tf2)).sub(room.xz.mul(vec2(0.5, 0.36))).toVar(), fr = length(fan);
    const blade = step(0.8, cos(atan(fan.y, fan.x).mul(3.0).add(rnd(28).mul(6.0)))).mul(step(fr, 0.62)).max(step(fr, 0.11)).mul(step(0.001, dir.y)).mul(step(tf2, t)).mul(home);
    lit.assign(mix(lit, vec3(0.16, 0.11, 0.08).mul(sky.add(lamp.mul(0.5))), blade));
    lit.addAssign(lamp.mul(inBox(q, room.x.mul(0.3), room.x.mul(0.3).add(1.15), 2.28, 2.34)).mul(back).mul(hit.oneMinus()).mul(step(rnd(27), 0.5)).mul(home).mul(2.2));

    // ---- curtains (homes) and blinds (offices) right behind the glass ----
    const open = rnd(20).mul(1.25), half = room.x.mul(0.5);
    const drawn = smoothstep(open.mul(half).sub(0.02), open.mul(half).add(0.02), abs(p.x.sub(half))).mul(home);
    const fold = sin(p.x.mul(38.0).add(sin(p.y.mul(2.0).add(key)).mul(0.8))).mul(0.18).add(0.82);
    const fabric = mix(vec3(0.78, 0.74, 0.66), vec3(rnd(21), rnd(22), rnd(23)).mul(0.5).add(0.25), step(0.45, rnd(24))).mul(fold);
    const low = room.y.sub(rnd(25).mul(rnd(26)).mul(2.6)), blind = smoothstep(low, low.add(0.03), p.y).mul(office);
    const slat = smoothstep(0.0, 0.35, fract(p.y.mul(16.0))).mul(0.4).add(0.6);
    const veil = mix(fabric, vec3(0.7, 0.7, 0.67).mul(slat), office).mul(day.mul(0.34).add(lamp.mul(0.5)));
    lit.assign(mix(lit, veil, max(drawn, blind)));

    out.assign(mix(out, lit, near));
  });
  return out;
}).setLayout({
  name: 'roomBehindGlass', type: 'vec3',
  inputs: [
    { name: 'p', type: 'vec2' }, { name: 'room', type: 'vec3' }, { name: 'dir', type: 'vec3' }, { name: 'key', type: 'float' },
    { name: 'lamp', type: 'vec3' }, { name: 'day', type: 'vec3' }, { name: 'kind', type: 'float' }, { name: 'near', type: 'float' },
  ],
});
