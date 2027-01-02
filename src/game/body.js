// The player's body, modelled in code: a man of 1.78 m in a field jacket, jeans and trainers, standing in an
// A-pose at the origin, facing +z (so +x is his left). Every part is a distance function (sculpt.js) with its
// own paint and skin weights. No three.js in here: it runs in bodyWorker.js.
import { ball, clamp, egg, limb, loft, mix, noise, polygon, sculpt, smax, smin, sstep } from './sculpt.js';

// ---- skeleton: name, parent, joint position in the bind pose ----------------------------------------
const A = (40 * Math.PI) / 180;                                      // how far the arms are held out
export const ARM = [Math.sin(A), -Math.cos(A)];                      // direction of the left arm (x, y)
export const ARM_ANGLE = A;
const UP = 0.285, FORE = 0.255, SH = [0.178, 1.432, -0.012];
const along = (l) => [SH[0] + ARM[0] * l, SH[1] + ARM[1] * l, SH[2]];
const side = (name, parent, [x, y, z]) => [[name + 'L', parent, [x, y, z]], [name + 'R', parent.replace(/L$/, 'R'), [-x, y, z]]];
export const BONES = [
  ['hips', null, [0, 0.95, 0]], ['spine', 'hips', [0, 1.07, -0.005]], ['chest', 'spine', [0, 1.23, -0.012]], ['neck', 'chest', [0, 1.47, -0.02]], ['head', 'neck', [0, 1.575, -0.005]],
  ...side('clav', 'chest', [0.03, 1.43, 0]), ...side('arm', 'clavL', SH), ...side('fore', 'armL', along(UP)), ...side('hand', 'foreL', along(UP + FORE)), ...side('grip', 'handL', along(UP + FORE + 0.092)),
  ...side('thigh', 'hips', [0.092, 0.92, 0]), ...side('shin', 'thighL', [0.1, 0.495, 0.006]), ...side('foot', 'shinL', [0.104, 0.085, -0.028]), ...side('toe', 'footL', [0.108, 0.026, 0.1]),
];
const ID = Object.fromEntries(BONES.map(([n], i) => [n, i]));
const at = Object.fromEntries(BONES.map(([n, , p]) => [n, p]));

const srgb = (hex) => [16, 8, 0].map((s) => { const v = ((hex >> s) & 255) / 255; return v < 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
const put = (o, c, k = 1) => { o[0] = c[0] * k; o[1] = c[1] * k; o[2] = c[2] * k; };
const tint = (o, c, k) => { o[0] = mix(o[0], c[0], k); o[1] = mix(o[1], c[1], k); o[2] = mix(o[2], c[2], k); };

// ---- head and neck ------------------------------------------------------------------------------------
const HY = 1.652, HZ = 0.012;                                        // middle of the head, between the eyes' height and the ears
const EYE = [0.0315, 0.006, 0.0735];
const cranium = (x, y, z) => smin(egg(x, y, z, 0, 0.034, -0.02, 0.0745, 0.084, 0.095), egg(x, y, z, 0, 0.03, 0.036, 0.062, 0.062, 0.052), 0.05);

function head(px, y, pz) {
  const s = px < 0 ? -1 : 1, x = Math.abs(px), z = pz - HZ;
  y -= HY;
  let d = cranium(x, y, z);
  d = smin(d, egg(x, y, z, 0, -0.03, 0.026, 0.0585, 0.076, 0.06), 0.04);                        // face
  d = smin(d, limb(x, y, z, 0.049, -0.046, 0.0, 0.018, -0.098, 0.06, 0.0185, 0.0165), 0.03);     // jaw line
  d = smin(d, egg(x, y, z, 0, -0.1, 0.069, 0.02, 0.014, 0.0135), 0.02);                         // chin
  d = smin(d, egg(x, y, z, 0.047, -0.018, 0.052, 0.018, 0.012, 0.017), 0.03);                  // cheekbones
  d = smin(d, limb(x, y, z, 0.008, 0.026, 0.083, 0.046, 0.027, 0.067, 0.0085, 0.0075), 0.02);   // brow
  d = smax(d, -egg(x, y, z, 0.031, 0.004, 0.098, 0.019, 0.0125, 0.016), 0.016);                 // eye sockets
  d = smin(d, egg(x, y, z, 0, -0.064, 0.068, 0.031, 0.024, 0.0175), 0.024);                       // mouth area
  // nose: bridge, tip, wings, nostrils
  d = smin(d, limb(x, y, z, 0, 0.02, 0.083, 0, -0.026, 0.1025, 0.0072, 0.0092), 0.018);
  d = smin(d, egg(x, y, z, 0, -0.033, 0.1045, 0.0115, 0.0092, 0.0105), 0.008);
  d = smin(d, egg(x, y, z, 0.0128, -0.0365, 0.0945, 0.0072, 0.0072, 0.0095), 0.007);
  d = smax(d, -egg(x, y, z, 0.0068, -0.0452, 0.099, 0.0032, 0.0036, 0.005), 0.003);
  // lips follow the curve of the teeth
  const bend = x * x * 9;
  d = smin(d, limb(x, y + x * 0.1, z + bend, 0, -0.0606, 0.0868, 0.022, -0.0618, 0.0858, 0.0044, 0.0022), 0.008);
  d = smin(d, limb(x, y - x * 0.04, z + bend, 0, -0.0704, 0.0852, 0.02, -0.0688, 0.0842, 0.0052, 0.0024), 0.008);
  d = smax(d, -limb(x, y, z + bend, 0, -0.0655, 0.0924, 0.024, -0.0655, 0.0902, 0.0012, 0.001), 0.004);
  d = smax(d, -egg(x, y, z, 0, -0.0825, 0.0895, 0.015, 0.0035, 0.005), 0.01);                   // dip above the chin
  // eyelids: a skin over the eyeball, opened along the eye
  const lid = smax(ball(x, y, z, EYE[0], EYE[1], EYE[2], 0.0136), -egg(x, y - (x - EYE[0]) * 0.07, z, EYE[0], EYE[1] - 0.0016, 0.0905, 0.0146, 0.0031, 0.0165), 0.0012);
  d = smin(smax(d, -ball(x, y, z, EYE[0], EYE[1], EYE[2], 0.0119), 0.001), lid, 0.004);
  // ears: rim, bowl, lobe
  const ex = x - 0.0775 - (0.012 - z) * 0.18 * sstep(0.02, -0.03, z), ey = y + 0.008, ez = z + 0.012 + ey * 0.18;
  let ear = egg(ex, ey, ez, 0, 0, 0, 0.0075, 0.0315, 0.0185);
  ear = smax(ear, -egg(ex, ey, ez, 0.0075, 0.003, 0.003, 0.0055, 0.0225, 0.0115), 0.004);
  ear = smin(ear, egg(ex, ey, ez, 0.0005, -0.0265, 0.006, 0.0045, 0.0075, 0.007), 0.008);
  d = smin(d, ear, 0.006);
  // neck with its tendons
  const Y = y + HY;
  let neck = limb(x, Y, pz, 0, 1.4, -0.032, 0, 1.62, -0.012, 0.064, 0.054);
  neck = smin(neck, limb(x, Y, pz, 0.052, 1.6, -0.014, 0.014, 1.447, 0.03, 0.01, 0.008), 0.022);
  neck = smin(neck, egg(x, Y, pz, 0, 1.524, 0.043, 0.0095, 0.012, 0.009), 0.014);
  d = smin(d, neck, 0.026);
  return d + noise(px * 55, Y * 55, pz * 55 + s) * 0.00035;
}

const SKIN = srgb(0xa07356), LIP = srgb(0x8a5042), RED = srgb(0xa8573f), BEARD = srgb(0x33271f), SHADE = srgb(0x6b412b);
function paintHead(x, y, z, nx, ny, nz, o) {
  const ax = Math.abs(x), v = y - HY, w = z - HZ;
  put(o, SKIN, 1 + noise(x * 30, y * 30, z * 30) * 0.07 + noise(x * 140, y * 140, z * 140) * 0.05);
  tint(o, RED, 0.34 * Math.exp(-(((ax - 0.042) / 0.018) ** 2 + ((v + 0.03) / 0.018) ** 2)) * sstep(0.02, 0.06, w));          // cheeks
  tint(o, RED, 0.36 * Math.exp(-((ax / 0.014) ** 2 + ((v + 0.034) / 0.013) ** 2)) * sstep(0.08, 0.095, w));                  // nose
  tint(o, RED, 0.4 * sstep(0.074, 0.084, ax) * sstep(0.03, 0.0, w));                                                         // ears
  tint(o, SHADE, 0.55 * Math.exp(-(((ax - 0.031) / 0.016) ** 2 + ((v - 0.002) / 0.011) ** 2)) * sstep(0.05, 0.07, w));       // around the eyes
  // three days without a razor
  const jaw = sstep(-0.012, -0.05, v + ax * 0.25 - sstep(0.05, 0.068, ax) * 0.045) * sstep(1.49, 1.535, y) * sstep(-0.012, 0.012, w);
  const clear = Math.exp(-(((ax - 0.04) / 0.014) ** 2 + ((v + 0.036) / 0.013) ** 2));
  tint(o, BEARD, 0.34 * jaw * (1 - clear) * (0.88 + 0.12 * noise(x * 90, y * 90, z * 90)));
  const lip = Math.exp(-(((ax / 0.0215) ** 6) + (((v + 0.0655) / 0.0098) ** 4))) * sstep(0.066, 0.074, w);
  tint(o, LIP, lip * 0.8);
  if (Math.abs(v + 0.0655) < 0.0016 && ax < 0.024 && w > 0.066) tint(o, SHADE, 0.75);
}
const onHead = (x, y, z, add) => {
  const k = sstep(1.5, 1.6, y - (z > 0 ? 0.02 : 0)), c = sstep(1.5, 1.44, y);
  add(ID.head, k); add(ID.chest, c); add(ID.neck, Math.max(0, 1 - k - c));
};

// short hair: a shell over the skull, longer on top, combed back in clumps
function hair(px, y, pz) {
  const x = Math.abs(px), z = pz - HZ;
  y -= HY;
  const top = sstep(0.035, 0.1, y), ang = Math.atan2(px, z + 0.03);
  const flow = px * 190 + Math.sin(z * 60 + px * 25) * 0.9, clump = noise(flow * 0.42, z * 16 + y * 14, 3) * 0.6 + noise(flow, z * 30, 9) * 0.4;
  const round = noise(ang * 24, y * 26, 5);
  const thick = mix(0.0055, 0.0185, top) + sstep(0.02, 0.08, z) * top * 0.004 + mix(round * 0.0012, clump * 0.0048, top);
  const line = mix(0.064 - x * 0.16 + sstep(0.035, 0.052, x) * 0.012, mix(-0.002, -0.058, sstep(-0.01, -0.045, z)), sstep(0.052, 0.026, z));   // forehead, temples, nape
  const burn = limb(x, y, z, 0.0725, 0.03, 0.006, 0.0715, -0.022, 0.011, 0.0055, 0.0035);
  // thins out towards the hairline, as a cut does
  let d = smax(cranium(x, y, z) - thick * mix(0.3, 1, sstep(0, mix(0.02, 0.034, sstep(0, 0.05, z)), y - line)), line - y + noise(px * 120, 0, pz * 120) * 0.0016, 0.008);
  // trimmed around the ear
  d = smax(d, -egg(x, y, z, 0.082, -0.008, -0.012, 0.016, 0.038, 0.024), 0.004);
  const nape = smax(limb(x, y, z, 0, 0.0, -0.045, 0, -0.06, -0.034, 0.066, 0.0585), -0.064 - y, 0.01);
  return smin(smin(d, smax(nape, z + 0.022, 0.012), 0.012), burn, 0.006);
}
/** Brows lie on the skin: a thin layer over the head, cut out along an arch. */
const brow = (px, y, pz) => {
  const x = Math.abs(px), v = y - HY - 0.0225 - 0.0075 * Math.sin(clamp((x - 0.01) / 0.042, 0, 1) * 2.3), half = mix(0.0032, 0.0014, sstep(0.02, 0.05, x));
  return smax(head(px, y, pz) - 0.0021 - noise(px * 300, y * 170, 4) * 0.0009, Math.max(Math.abs(v) - half, 0.011 - x, x - 0.051), 0.002);
};
const HAIR = srgb(0x17110d), GREY = srgb(0x3a2c22);
const paintHair = (x, y, z, nx, ny, nz, o) => { put(o, HAIR); tint(o, GREY, 0.35 * clamp(0.4 + noise(x * 170, z * 14, y * 20), 0, 1)); };

// ---- jacket, shirt ----------------------------------------------------------------------------------------
const trunk = loft([
  [0.79, 0.179, 0.128, -0.004], [0.88, 0.179, 0.129, -0.004], [0.98, 0.169, 0.117, -0.002], [1.08, 0.16, 0.107, 0], [1.18, 0.168, 0.113, 0.002], [1.28, 0.18, 0.124, -0.001],
  [1.36, 0.18, 0.12, -0.008], [1.42, 0.16, 0.1, -0.014], [1.46, 0.116, 0.08, -0.018], [1.5, 0.078, 0.071, -0.018], [1.55, 0.068, 0.067, -0.016],
], 2.35);
const armAxis = (x, y) => (x - SH[0]) * ARM[0] + (y - SH[1]) * ARM[1];
const sleeveCore = (x, y, z) => smin(
  limb(x, y, z, SH[0] - 0.026, SH[1] - 0.012, SH[2], ...along(UP), 0.062, 0.049),
  limb(x, y, z, ...along(UP), ...along(UP + FORE - 0.004), 0.0485, 0.0375), 0.03);
/** Creases that run around a limb: strongest where the cloth bunches. */
const creases = (t, ang, where, width, amp, seed) => {
  const k = Math.exp(-(((t - where) / width) ** 2));
  return k < 0.01 ? 0 : k * amp * (0.62 + 0.6 * noise(t * 9, ang * 1.3, seed + 20)) * (1 - Math.abs(Math.sin(t * 74 + Math.sin(ang + seed) * 2.6 + noise(t * 12, ang, seed) * 2.2))) ** 1.4;
};
const LAPEL = polygon([[0.0, 1.165], [0.034, 1.225], [0.07, 1.31], [0.101, 1.377], [0.077, 1.386], [0.091, 1.413], [0.066, 1.47], [0.03, 1.5], [0.02, 1.4]]);
const OPENING = polygon([[-0.01, 1.172], [0.006, 1.178], [0.022, 1.27], [0.039, 1.38], [0.052, 1.462], [0.056, 1.56], [-0.01, 1.56]]);
const rect = (x, y, cx, cy, hx, hy, r) => { const a = Math.abs(x - cx) - hx + r, b = Math.abs(y - cy) - hy + r; return Math.hypot(Math.max(a, 0), Math.max(b, 0)) + Math.min(Math.max(a, b), 0) - r; };
function trunkCloth(px, y, z) {
  const ang = Math.atan2(px, z);
  // pulled in at the waist, hanging in soft columns below it
  return trunk(px, y, z) - creases(y * 0.7, ang, 0.755, 0.05, 0.0048, px > 0 ? 1 : 4) - sstep(1.05, 0.84, y) * 0.0042 * noise(ang * 2.6, y * 2, 7) - 0.0035 * noise(px * 11, y * 8, z * 11);
}
function jacket(px, y, z) {
  const x = Math.abs(px), s = px < 0 ? 5 : 2;
  const base = smax(trunkCloth(px, y, z), y - 1.482 + z * 0.12, 0.006), t = armAxis(x, y), ang = Math.atan2(z - SH[2], (x - SH[0]) * -ARM[1] + (y - SH[1]) * ARM[0]);
  let arm = sleeveCore(x, y, z) - creases(t, ang, UP, 0.075, 0.0085, s) - creases(t, ang, 0.06, 0.05, 0.004, s + 3) - creases(t, ang, UP + FORE - 0.05, 0.045, 0.005, s + 1) - 0.0022 * noise(x * 16, y * 16, z * 16 + s);
  arm = smin(arm, Math.max(limb(x, y, z, ...along(UP + FORE - 0.035), ...along(UP + FORE - 0.004), 0.043, 0.0425), UP + FORE - 0.036 - t), 0.0025);                 // cuff
  arm = smax(arm, t - (UP + FORE + 0.006), 0.006);
  let d = smin(base, arm, 0.05);
  if (z > 0) {
    d = smax(d, -Math.max(OPENING(x, y), -(base + 0.017)), 0.009);
    // what is sewn on top, as soft steps: lapels, front edge (left over right), pocket flaps, pockets, chest welt
    const on = (edge, k) => k * sstep(0.005, -0.005, edge);
    const raise = Math.max(on(LAPEL(x, y), 0.008), on(Math.max(-px - 0.002, px - 0.024, y - 1.165), 0.005), on(rect(x, y, 0.1, 0.982, 0.06, 0.027, 0.006), 0.0075), on(rect(x, y, 0.1, 0.9, 0.055, 0.07, 0.01), 0.0045), px > 0 ? on(rect(x, y, 0.104, 1.262, 0.042, 0.01, 0.002), 0.005) : 0);
    d -= raise * sstep(0.03, 0.005, Math.abs(base));
  } else {
    d = smax(d, -Math.max(Math.abs(px) - 0.0016, y - 1.43, -(base + 0.0022)), 0.002);                      // centre seam and the vent
    d = smax(d, -Math.max(Math.abs(px) - 0.0045, y - 0.9, -(base + 0.01)), 0.004);
  }
  // collar: folded over at the back, lying open on the lapels in front
  const lean = z * 0.16, ring = trunk(px, Math.max(y, 1.44), z), cy = y + lean;
  const fall = smax(Math.abs(ring - 0.0105 - (1.53 - cy) * 0.14) - 0.0068, Math.abs(cy - 1.494) - 0.034, 0.008);
  d = smin(d, smax(fall, z - 0.045 + Math.max(0, 0.06 - x) * 1.4, 0.008), 0.011);
  return smax(d, 0.795 - y, 0.008);
}
const CLOTH = srgb(0x3b4136), CLOTH_WORN = srgb(0x565b49), DARK = srgb(0x1c1f1a), STITCH = srgb(0x23271f);
function paintJacket(px, y, z, nx, ny, nz, o) {
  const x = Math.abs(px), t = armAxis(x, y), wear = 0.5 + 0.5 * noise(px * 9, y * 9, z * 9);
  put(o, CLOTH, 0.94 + 0.12 * noise(px * 34, y * 34, z * 34));
  tint(o, CLOTH_WORN, clamp(wear * 0.45 + sstep(1.43, 1.49, y) * 0.3, 0, 0.65));
  if (x < 0.2) {
    const seam = (d) => { if (Math.abs(d) < 0.0035) tint(o, STITCH, 0.6); };
    if (z < 0) seam(px); else { seam(LAPEL(x, y) + 0.008); seam(rect(x, y, 0.1, 0.982, 0.053, 0.02, 0.004)); }
    seam(x - 0.172 + Math.max(0, 1.36 - y) * 0.15);
  }
  if (t > UP + FORE - 0.042 && t < UP + FORE - 0.034) tint(o, STITCH, 0.7);
  if (ny < -0.8 && y < 0.82) put(o, DARK);
}
const shirt = (x, y, z) => smax(trunk(x, y, z) + 0.0105 - (z > 0 ? 0.0016 * (1 - Math.abs(Math.sin(y * 64 + Math.sin(x * 30) * 1.2))) ** 2 : 0) - 0.0028 * sstep(0.008, 0.005, Math.abs(trunk(x, y, z) + 0.0105)) * sstep(1.484, 1.49, y + Math.abs(x) * 0.1), y - 1.505 + z * 0.24, 0.005);
const SHIRT = srgb(0xb9b5aa);
const paintShirt = (x, y, z, nx, ny, nz, o) => { put(o, SHIRT, 0.95 + 0.08 * noise(x * 50, y * 50, z * 50)); if (Math.abs(y + z * 0.24 - 1.482) < 0.002) tint(o, [0.25, 0.24, 0.22], 0.5); };

function onTrunk(px, y, z, add) {
  const x = Math.abs(px), S = px < 0 ? 'R' : 'L', t = armAxis(x, y);
  const arm = sstep(-0.028, 0.03, trunk(x, y, z) - sleeveCore(x, y, z)) * sstep(-0.07, 0.0, t + (x - 0.15) * 0.4), rest = 1 - arm;
  const fore = sstep(UP - 0.045, UP + 0.045, t);
  add(ID['arm' + S], arm * (1 - fore)); add(ID['fore' + S], arm * fore);
  const clav = sstep(0.05, 0.15, x) * sstep(1.33, 1.44, y) * 0.75, neck = sstep(1.47, 1.54, y) * 0.55;
  const chest = sstep(1.1, 1.26, y), hips = sstep(1.1, 0.96, y), skirt = sstep(0.95, 0.8, y) * 0.3, b = rest * (1 - clav) * (1 - neck), left = sstep(-0.06, 0.06, px);
  add(ID['clav' + S], rest * clav * (1 - neck)); add(ID.neck, rest * neck);
  add(ID.chest, b * chest); add(ID.spine, b * Math.max(0, 1 - chest - hips));
  add(ID.hips, b * hips * (1 - skirt)); add(ID.thighL, b * hips * skirt * left); add(ID.thighR, b * hips * skirt * (1 - left));
}

// ---- jeans ---------------------------------------------------------------------------------------------------
const seat = loft([[0.76, 0.142, 0.096, -0.012], [0.84, 0.152, 0.105, -0.014], [0.92, 0.15, 0.104, -0.012], [1.0, 0.142, 0.098, -0.004], [1.06, 0.143, 0.098, 0]], 2.3);
function jeans(px, y, z) {
  const x = Math.abs(px), s = px < 0 ? 11 : 3, ang = Math.atan2(x - 0.1, z);
  let leg = smin(limb(x, y, z, 0.084, 0.87, -0.006, ...at.shinL, 0.081, 0.0615), limb(x, y, z, ...at.shinL, 0.104, 0.1, -0.02, 0.0615, 0.0545), 0.03);
  leg = smin(leg, egg(x, y, z, 0.102, 0.36, -0.02, 0.052, 0.11, 0.052), 0.03);                                  // calf
  leg -= creases(y, ang, 0.5, 0.06, 0.0075, s) + creases(y, ang, 0.13, 0.055, 0.0095, s + 2) + creases(y, ang + 1.5, 0.83, 0.05, 0.005, s + 4) + 0.0022 * noise(x * 15, y * 9, z * 15 + s);
  let d = smin(smax(seat(px, y, z), 0.775 - y, 0.04), leg, 0.028);
  d = smax(d, -Math.max(x - 0.0035, y - 0.79), 0.014);
  const hem = smax(limb(x, y, z, 0.104, 0.07, -0.02, 0.104, 0.1, -0.02, 0.0625, 0.0615), y - 0.088, 0.003);
  d = smin(d, hem, 0.003);
  return smax(smax(d, y - 1.05, 0.005), 0.062 - y, 0.004);
}
const DENIM = srgb(0x2a3a55), FADED = srgb(0x566a86), THREAD = srgb(0x8a6a3c);
function paintJeans(px, y, z, nx, ny, nz, o) {
  const x = Math.abs(px), f = sstep(0.1, 0.9, nz);
  put(o, DENIM, 0.95 + 0.14 * noise(px * 42, y * 12, z * 42));
  const thigh = Math.exp(-(((y - 0.72) / 0.13) ** 2)), knee = Math.exp(-(((y - 0.5) / 0.07) ** 2)), behind = Math.exp(-(((y - 0.84) / 0.07) ** 2)) * sstep(-0.2, -0.9, nz);
  tint(o, FADED, clamp((thigh * 0.6 + knee * 0.5) * f + behind * 0.45 + 0.12 + 0.16 * noise(px * 18, y * 18, z * 18), 0, 0.8));
  if (Math.abs(z + 0.008) < 0.0035 && Math.abs(nx) > 0.6) tint(o, DENIM, 0.6);
  if (Math.abs(y - 0.0865) < 0.0025) tint(o, THREAD, 0.5);
  if (ny < -0.7 && y < 0.08) put(o, DARK);
}
function onJeans(px, y, z, add) {
  const S = px < 0 ? 'R' : 'L', hips = sstep(0.82, 0.96, y + Math.abs(px) * 0.25), left = sstep(-0.025, 0.025, px), knee = sstep(0.545, 0.445, y), foot = sstep(0.11, 0.06, y) * 0.45;
  add(ID.hips, hips);
  add(ID.thighL, (1 - hips) * (1 - knee) * left); add(ID.thighR, (1 - hips) * (1 - knee) * (1 - left));
  add(ID['shin' + S], (1 - hips) * knee * (1 - foot)); add(ID['foot' + S], (1 - hips) * knee * foot);
}

// ---- trainers --------------------------------------------------------------------------------------------------
const last = (x, z, grow) => {                                                     // outline of the sole from above
  const t = clamp((z + 0.062) / 0.215, 0, 1), cx = 0.104 + 0.012 * Math.sin(t * 2.6), r = mix(0.034, 0.047, sstep(0.1, 0.72, t)) - 0.006 * Math.exp(-(((t - 0.35) / 0.16) ** 2)) - 0.004 * sstep(0.85, 1, t);
  const a = x - cx, b = z + 0.062 - t * 0.215;
  return Math.sqrt(a * a + b * b) - r - grow;
};
const upper = (x, y, z) => {
  const top = mix(0.1, 0.05, sstep(-0.01, 0.125, z)) - sstep(0.12, 0.2, z) * 0.012;
  let d = smax(last(x, z, -0.001 - sstep(0.03, 0.1, y) * 0.011), y - top, 0.034);
  d = smin(d, limb(x, y, z, 0.104, 0.06, -0.03, 0.104, 0.102, -0.034, 0.041, 0.038), 0.02);
  d = smax(d, y - 0.108 - (z < -0.05 ? 0.006 : 0), 0.008);
  return smax(d, 0.018 - y, 0.003);
};
const midsole = (x, y, z) => { const roll = sstep(0.1, 0.19, z) * 0.013; return smax(last(x, z, 0.0035), Math.abs(y - 0.0165 - roll * 0.6) - 0.0155 + roll * 0.25, 0.006); };
function shoe(px, y, z) {
  const x = Math.abs(px);
  let u = upper(x, y, z);
  u = smin(u, smax(u - 0.0024, last(x, z, -0.004) * -1 - 0.016 - Math.abs(y - 0.03) * 0.1, 0.002), 0.002);
  // laces across the tongue
  for (let k = 0; k < 5; k++) { const lz = 0.018 + k * 0.017, ly = 0.0905 - k * 0.0088; u = smin(u, limb(x, y, z, 0.104 + 0.006 - 0.018, ly - 0.0035, lz, 0.104 + 0.006 + 0.018, ly - 0.0035, lz + 0.004, 0.0031, 0.0031), 0.0015); }
  return smin(u, midsole(x, y, z) - 0.0006 * Math.sin(y * 900), 0.0015);
}
const LEATHER = srgb(0x5b6068), SUEDE = srgb(0x3a3f47), LACE = srgb(0xd8d5cb), RUBBER = srgb(0xdedad0), TAB = srgb(0xc4c1b6), OUT = srgb(0x4a4238);
function paintShoe(px, y, z, nx, ny, nz, o) {
  const x = Math.abs(px);
  put(o, midsole(x, y, z) < upper(x, y, z) ? RUBBER : LEATHER, 0.94 + 0.1 * noise(px * 60, y * 60, z * 60));
  if (y < 0.006) put(o, OUT);
  else if (midsole(x, y, z) > upper(x, y, z)) {
    if (z > 0.115 || z < -0.055 || y < 0.043) tint(o, SUEDE, 0.85);                                      // toe cap, heel counter, mudguard
    const lace = (z - 0.018) / 0.017; if (z > 0.01 && z < 0.093 && Math.abs(x - 0.11) < 0.021 && ny > 0.35) put(o, Math.abs(lace - Math.round(lace)) < 0.27 ? LACE : SUEDE);
    const stripe = Math.abs(z * 0.9 + y * 0.9 - 0.06); if (stripe < 0.009 && Math.abs(nx) > 0.45) tint(o, TAB, 0.9);
    if (y > 0.1 && ny > 0.3) put(o, DARK);
  }
  tint(o, srgb(0x6e6250), clamp(0.5 - y * 9 + noise(px * 40, y * 40, z * 40) * 0.2, 0, 0.5));          // street dust
}
const onShoe = (px, y, z, add) => { const S = px < 0 ? 'R' : 'L', k = sstep(0.078, 0.122, z); add(ID['toe' + S], k); add(ID['foot' + S], 1 - k); };

// ---- hands: modelled hanging down (fingers along -y, thumb forward, palm towards the body), then turned with the arm --------
const WR = along(UP + FORE), FINGERS = [[0.029, 0.072, 0.0083], [0.0098, 0.08, 0.0087], [-0.0095, 0.075, 0.0083], [-0.027, 0.06, 0.0073]];
const toHand = (x, y) => { const a = x - WR[0], b = y - WR[1]; return [a * -ARM[1] + b * ARM[0], -(a * ARM[0] + b * ARM[1])]; };
function hand(px, py, pz) {
  const [x, y] = toHand(Math.abs(px), py), z = pz - WR[2];
  let d = egg(x, y, z, 0.001, -0.052, 0.002, 0.0145, 0.05, 0.041);
  d = smin(d, limb(x, y, z, 0, 0.055, 0, 0, -0.01, 0, 0.0285, 0.024) + Math.abs(z) * 0.02, 0.028);
  d = smin(d, egg(x, y, z, -0.009, -0.038, 0.026, 0.013, 0.03, 0.014), 0.014);                               // ball of the thumb
  let f = 1;
  for (const [fz, len, r] of FINGERS) {
    // three bones each, relaxed and slightly curled towards the palm
    const a = len * 0.46, b = len * 0.3, y0 = -0.09 + Math.abs(fz) * 0.18, z1 = fz * 1.08, z2 = fz * 1.1;
    const x1 = -0.006, y1 = y0 - a, x2 = x1 - b * 0.42, y2 = y1 - b * 0.9, x3 = x2 - len * 0.17, y3 = y2 - len * 0.17;
    let g = limb(x, y, z, 0.002, y0, fz, x1, y1, z1, r * 1.06, r * 0.96);
    g = smin(g, limb(x, y, z, x1, y1, z1, x2, y2, z2, r * 0.96, r * 0.88), 0.003);
    g = smin(g, limb(x, y, z, x2, y2, z2, x3, y3, z2, r * 0.9, r * 0.74), 0.003);
    g = smin(g, ball(x, y, z, x1 + 0.0022, y1, z1, r * 0.9), 0.004);                                          // knuckle
    f = f === 1 ? g : smin(f, g, 0.0016);
    d = smin(d, ball(x, y, z, 0.0075, y0 + 0.004, fz, 0.0085), 0.012);
  }
  d = smin(d, f, 0.008);
  let th = limb(x, y, z, -0.006, -0.026, 0.03, -0.012, -0.062, 0.05, 0.0125, 0.0105);
  th = smin(th, limb(x, y, z, -0.012, -0.062, 0.05, -0.017, -0.092, 0.053, 0.0102, 0.0078), 0.004);
  return smin(d, th, 0.012);
}
const NAIL = srgb(0xc99a80);
function paintHand(px, py, pz, nx, ny, nz, o) {
  const [x, y] = toHand(Math.abs(px), py), out = (px < 0 ? -nx : nx) * -ARM[1] + ny * ARM[0];
  put(o, SKIN, (out > 0 ? 0.94 : 1.1) + 0.08 * noise(px * 70, py * 70, pz * 70));
  tint(o, RED, clamp(sstep(-0.1, -0.16, y) * 0.3 + (out < 0 ? 0.16 : 0), 0, 0.5));
  if (out > 0.2) for (const k of [-0.086, -0.124]) tint(o, SHADE, 0.28 * Math.exp(-(((y - k) / 0.004) ** 2)));
  if (out > 0.45 && y < -0.152) tint(o, NAIL, 0.6);
}
const onHand = (px, py, pz, add) => { const S = px < 0 ? 'R' : 'L', [, y] = toHand(Math.abs(px), py), k = sstep(-0.078, -0.108, y) * sstep(0.046, 0.036, pz - WR[2]), w = sstep(-0.005, 0.03, y); add(ID['grip' + S], k); add(ID['fore' + S], w); add(ID['hand' + S], Math.max(0, 1 - k - w)); };

// ---- eyes: a ball each, painted by the angle from its axis ------------------------------------------------------
function eyes() {
  const P = [], N = [], C = [], si = [], sw = [], I = [], U = 20, V = 22, white = srgb(0xe6ddd2), iris = srgb(0x4a2c17);
  for (const s of [1, -1]) {
    const s0 = P.length / 3;
    for (let j = 0; j <= V; j++) for (let i = 0; i <= U; i++) {
      const th = ((j / V) ** 1.5) * Math.PI * 0.62, a = (i / U) * Math.PI * 2, r = 0.0121 + 0.0007 * sstep(0.5, 0.1, th);       // the cornea stands out a little
      const n = [Math.sin(th) * Math.cos(a), Math.sin(th) * Math.sin(a), Math.cos(th)], c = [0, 0, 0];
      P.push(s * EYE[0] + n[0] * r, HY + EYE[1] + n[1] * r, HZ + EYE[2] + n[2] * r); N.push(...n);
      put(c, white); tint(c, srgb(0xb06a58), 0.35 * sstep(0.7, 1.3, th));
      if (th < 0.5) put(c, iris, 0.8 + 0.7 * (0.5 + 0.5 * Math.sin(a * 17)) * sstep(0.18, 0.4, th));
      if (th > 0.42 && th < 0.56) put(c, srgb(0x1d130d));
      if (th < 0.2) put(c, [0.004, 0.004, 0.004]);
      C.push(...c); si.push(ID.head, 0, 0, 0); sw.push(1, 0, 0, 0);
      if (i < U && j < V) { const q = s0 + j * (U + 1) + i; I.push(q, q + U + 1, q + 1, q + 1, q + U + 1, q + U + 2); }
    }
  }
  return { pos: Float32Array.from(P), nor: Float32Array.from(N), col: Float32Array.from(C), si: Uint8Array.from(si), sw: Float32Array.from(sw), idx: Uint32Array.from(I) };
}

// ---- everything ---------------------------------------------------------------------------------------------------
const cuff = along(UP + FORE + 0.03);
const box = (s, x0, x1, y0, y1, z0, z1) => (s > 0 ? [x0, y0, z0, x1, y1, z1] : [-x1, y0, z0, -x0, y1, z1]);
const shoeOf = (s) => () => sculpt(shoe, box(s, 0.04, 0.18, -0.012, 0.13, -0.12, 0.22), 0.0054, paintShoe, onShoe, 0.012);
const handOf = (s) => () => sculpt(hand, box(s, WR[0] - 0.07, WR[0] + 0.19, WR[1] - 0.2, WR[1] + 0.07, WR[2] - 0.06, WR[2] + 0.08), 0.0043, paintHand, onHand, 0.01);
/** [material, build()] of every part, the most expensive ones first so that they can be shared out evenly. */
export const PARTS = [
  ['skin', () => sculpt(head, [-0.105, 1.43, -0.125, 0.105, 1.785, 0.135], 0.0044, paintHead, onHead, 0.014)],
  ['cloth', () => sculpt(jacket, [-cuff[0] - 0.05, 0.775, -0.155, cuff[0] + 0.05, 1.57, 0.155], 0.009, paintJacket, onTrunk, 0.03)],
  ['hair', () => sculpt(hair, [-0.1, 1.57, -0.135, 0.1, 1.79, 0.12], 0.0046, paintHair, onHead, 0.008)],
  ['denim', () => sculpt(jeans, [-0.2, 0.05, -0.16, 0.2, 1.06, 0.14], 0.0098, paintJeans, onJeans, 0.03)],
  ['skin', handOf(1)], ['skin', handOf(-1)],
  ['shoe', shoeOf(1)], ['shoe', shoeOf(-1)],
  ['cloth', () => sculpt(shirt, [-0.075, 1.1, 0.02, 0.075, 1.53, 0.14], 0.007, paintShirt, onTrunk, 0.02)],
  ['hair', () => sculpt(brow, [-0.056, HY + 0.014, 0.075, 0.056, HY + 0.04, 0.115], 0.0018, paintHair, onHead, 0.003)],
  ['eye', eyes],
];
