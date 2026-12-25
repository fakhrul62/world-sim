// Geodesy helpers. Scene frame is Earth-fixed: +X = lon 0, +Y = north pole, -Z = lon 90E. Units: km.
import { Vector3 } from 'three/webgpu';

export const R = 6371;
export const DEG = Math.PI / 180;
export const AU_KM = 149597870.7;

export function llToVec3(lat, lon, r = R, out = new Vector3()) {
  const la = lat * DEG, lo = lon * DEG, c = Math.cos(la);
  return out.set(r * c * Math.cos(lo), r * Math.sin(la), -r * c * Math.sin(lo));
}

export function vec3ToLL(v) {
  const r = Math.hypot(v.x, v.y, v.z);
  return { lat: Math.asin(v.y / r) / DEG, lon: Math.atan2(-v.z, v.x) / DEG, r };
}

/** East / North / Up unit vectors at a point. */
export function enu(lat, lon) {
  const la = lat * DEG, lo = lon * DEG;
  const sl = Math.sin(la), cl = Math.cos(la), so = Math.sin(lo), co = Math.cos(lo);
  return {
    east: new Vector3(-so, 0, -co),
    north: new Vector3(-sl * co, cl, sl * so),
    up: new Vector3(cl * co, sl, -cl * so),
  };
}

export const wrapLon = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

// ---- Web Mercator tiles -----------------------------------------------------
export const tileLon = (x, z) => (x / 2 ** z) * 360 - 180;
export const tileLat = (y, z) => Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) / DEG;
export const lonToTile = (lon, z) => ((lon + 180) / 360) * 2 ** z;
export const latToTile = (lat, z) => {
  const s = Math.sin(clamp(lat, -85.0511, 85.0511) * DEG);
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 2 ** z;
};

/** Great-circle distance in km. */
export function haversine(lat1, lon1, lat2, lon2) {
  const dLa = (lat2 - lat1) * DEG, dLo = (lon2 - lon1) * DEG;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function fmtAlt(km) {
  if (km >= 1000) return (km).toLocaleString('en-US', { maximumFractionDigits: 0 }) + ' km';
  if (km >= 10) return km.toFixed(0) + ' km';
  if (km >= 1) return km.toFixed(1) + ' km';
  return (km * 1000).toFixed(0) + ' m';
}
