// Uniforms and state shared between every subsystem.
import * as THREE from 'three/webgpu';
import { uniform } from 'three/tsl';

export const U = {
  sunDir: uniform(new THREE.Vector3(1, 0, 0)),     // Earth-fixed direction to the Sun
  moonDir: uniform(new THREE.Vector3(0, 0, 1)),
  nightFloor: uniform(0.02),                        // minimum brightness on the night side
  cityLights: uniform(1),                           // global night-lights texture strength
  cloudOpacity: uniform(1),                         // planet-scale cloud layer visibility
  cloudShift: uniform(0),                           // cloud drift (texture u offset)
  hazeBoost: uniform(1),
  overcast: uniform(0),                             // 0 clear sky .. 1 solid storm cloud (set by local weather)
  fogDensity: uniform(0.012),                       // per km; fog = 1 - exp(-(d * density)^2), same law as THREE.FogExp2
  fogColor: uniform(new THREE.Color(0.62, 0.74, 0.92)),
  time: uniform(0),
};

export const state = {
  altKm: 20000,          // camera height above ground
  dayAtCamera: 1,        // 0 night .. 1 day at the point below the camera
  quality: 1,
};

/** CPU mirror of the shader light model (see surfaceLight in earth/globe.js). cs = cosine of the Sun's zenith angle. */
export function lightModel(cs, nightFloor) {
  const ss = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const day = ss(-0.1, 0.25, cs), w = ss(0, 0.3, cs);
  const lerp = (a, b, t) => a + (b - a) * t;
  return {
    day,
    amb: [lerp(0.55 * nightFloor, 0.5, day), lerp(0.7 * nightFloor, 0.515, day), lerp(1.0 * nightFloor, 0.55, day)],
    sun: [lerp(1.0, 1.0, w) * day * 0.62, lerp(0.62, 0.97, w) * day * 0.62, lerp(0.36, 0.92, w) * day * 0.62],
  };
}
