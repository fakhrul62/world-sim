// Planet-scale layers: shared surface shading, atmosphere scattering shell, cloud layer.
import * as THREE from 'three/webgpu';
import {
  Fn, texture, uv, uniform, vec2, vec3, vec4, float, dot, cross, normalize, length, max, min, mix, pow, exp, clamp,
  smoothstep, select, positionWorld, cameraPosition, oneMinus,
} from 'three/tsl';
import { R } from '../core/geo.js';
import { U } from '../core/shared.js';

export const ATMO_H = 140;        // km, visual thickness of the atmosphere shell

const DAY_BLUE = vec3(0.26, 0.52, 1.0);
const TWILIGHT = vec3(0.95, 0.42, 0.14);

export function loadEarthTextures(loader, quality) {
  const mk = (url, srgb) => {
    const t = loader.load(url);
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = THREE.RepeatWrapping;
    t.anisotropy = 4;
    return t;
  };
  return {
    day: mk('/textures/earth_day_2k.jpg', true),
    // packed helper map: R = cloud cover, G = land mask, B = city lights
    aux: mk(`/textures/aux_${quality.tex}.jpg`, false),
  };
}

/**
 * Sunlight model shared by the whole planet and (through real lights) the city view:
 * ambient sky light plus direct sun, both fading through twilight into moonlit night.
 */
export const surfaceLight = (cs, shadow = float(1.0)) => {
  const day = smoothstep(-0.1, 0.25, cs);
  const amb = mix(vec3(0.55, 0.7, 1.0).mul(U.nightFloor), vec3(0.5, 0.515, 0.55), day);
  const sunCol = mix(vec3(1.0, 0.62, 0.36), vec3(1.0, 0.97, 0.92), smoothstep(0.0, 0.3, cs));
  return amb.add(sunCol.mul(day).mul(max(cs, 0.0)).mul(0.62).mul(shadow));
};

const sunFacing = () => {
  const N = normalize(positionWorld);
  return { N, cs: dot(N, U.sunDir) };
};

const haze = (lit, N, cs) => {
  // air between the eye and the ground: strongest at grazing angles
  const V = normalize(cameraPosition.sub(positionWorld));
  const rim = pow(oneMinus(clamp(dot(N, V), 0.0, 1.0)), 3.2);
  const air = mix(TWILIGHT, DAY_BLUE, smoothstep(-0.15, 0.4, cs));
  return mix(lit, air.mul(1.05), rim.mul(0.72).mul(smoothstep(-0.25, 0.2, cs)).mul(U.hazeBoost));
};

/**
 * Full planet-scale shading: day/night, city lights, ocean glint, clouds with
 * shadows and relief, aerial perspective. `guv` = equirectangular uv of the point.
 */
export function shadeSurface(tex, albedo, guv) {
  const { N, cs } = sunFacing();
  const V = normalize(cameraPosition.sub(positionWorld));
  const day = smoothstep(-0.1, 0.3, cs);

  const still = texture(tex.aux, guv);
  const cuv = vec2(guv.x.add(U.cloudShift), guv.y);
  const c0 = texture(tex.aux, cuv).r;
  // second sample a little towards the Sun: gives cloud shadows and a sense of height
  const east = normalize(cross(vec3(0, 1, 0), N));
  const north = cross(N, east);
  const c1 = texture(tex.aux, cuv.add(vec2(dot(U.sunDir, east), dot(U.sunDir, north)).mul(0.0013))).r;
  const cover = smoothstep(0.06, 0.85, c0).mul(U.cloudOpacity);
  const shadow = oneMinus(smoothstep(0.25, 0.9, c1).mul(0.5).mul(U.cloudOpacity));

  const ocean = oneMinus(smoothstep(0.3, 0.7, still.g));
  const nh = max(dot(N, normalize(U.sunDir.add(V))), 0.0);
  const spec = pow(nh, 180.0).mul(0.75).add(pow(nh, 22.0).mul(0.1)).mul(ocean).mul(day).mul(shadow);

  const light = surfaceLight(cs, shadow);
  // the source map has a faint blue base level; only values above it are real lights
  const lights = vec3(1.0, 0.8, 0.5).mul(smoothstep(0.17, 0.8, still.b)).mul(pow(oneMinus(day), 2.0)).mul(U.cityLights).mul(2.4);
  const ground = albedo.mul(light).add(vec3(1.0, 0.94, 0.82).mul(spec)).add(lights);

  const relief = clamp(oneMinus(c1.sub(c0).mul(2.2)), 0.5, 1.25);
  const tint = mix(vec3(1.0, 0.6, 0.38), vec3(1.0), smoothstep(0.0, 0.35, cs));
  const cloudCol = tint.mul(smoothstep(-0.14, 0.3, cs)).mul(relief).add(vec3(0.03, 0.04, 0.07).mul(oneMinus(day)));
  return haze(mix(ground, cloudCol, cover), N, cs);
}

/** Cheap shading for close-up tiles: one texture read, sunlight and haze only. */
export function shadeSurfaceNear(albedo) {
  const { N, cs } = sunFacing();
  // close to the ground, haze grows with distance rather than with viewing angle
  const dist = length(cameraPosition.sub(positionWorld));
  // (same fog law and colour as the simulated city next to these tiles, so the two blend)
  const fd = dist.mul(U.fogDensity);
  const fog = oneMinus(exp(fd.mul(fd).negate())).mul(0.92).mul(max(smoothstep(-0.25, 0.2, cs), U.overcast));
  return mix(albedo.mul(surfaceLight(cs)), U.fogColor, fog);
}

export class Globe {
  constructor(scene, tex) {
    this.tex = tex;
    this.cloudsOn = true;

    // ---- low-res underlay, visible until map tiles arrive (and if the network is down) ----
    const fm = new THREE.MeshBasicNodeMaterial({ fog: false });
    fm.colorNode = shadeSurface(tex, texture(tex.day, uv()).rgb, uv());
    this.fallback = new THREE.Mesh(new THREE.SphereGeometry(R - 3, 128, 64), fm);
    scene.add(this.fallback);

    // ---- atmosphere ---------------------------------------------------------------------
    this.atmoStrength = uniform(1.0);
    const am = new THREE.MeshBasicNodeMaterial({
      side: THREE.BackSide, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
    });
    am.colorNode = Fn(() => {
      const O = cameraPosition;
      const D = normalize(positionWorld.sub(O));
      const tca = dot(O, D).negate();                    // distance along the ray to its closest approach
      const camR = length(O);
      const up = O.div(camR);
      const hCam = clamp(camR.sub(R).div(ATMO_H), 0.0, 1.0);
      const b = length(cross(O, D));
      const hRay = select(tca.greaterThan(0.0), clamp(b.sub(R).div(ATMO_H), 0.0, 1.0), hCam);
      const h = min(hRay, hCam.add(1.0));
      const density = exp(h.mul(-4.6)).mul(oneMinus(smoothstep(0.7, 1.0, h)));

      const Pc = O.add(D.mul(max(tca, 0.0)));
      const cs = dot(normalize(Pc), U.sunDir);
      const lit = smoothstep(-0.3, 0.22, cs);
      const inside = oneMinus(hCam);
      const zen = clamp(dot(D, up), 0.0, 1.0);          // 1 looking straight up
      let col = mix(TWILIGHT, DAY_BLUE, smoothstep(-0.12, 0.4, cs));
      // whiter towards the horizon when standing inside the air
      col = mix(col, vec3(0.72, 0.84, 1.0), pow(oneMinus(zen), 5.0).mul(inside).mul(0.75));
      // under storm cloud the sky above the camera turns flat grey
      const grey = dot(col, vec3(0.3, 0.5, 0.2));
      col = mix(col, vec3(grey).mul(vec3(0.82, 0.86, 0.9)), U.overcast.mul(inside));
      const zenithDim = mix(float(1.0), float(0.62), zen.mul(inside)).mul(mix(float(1.0), float(0.6), U.overcast.mul(inside)));
      const mie = pow(max(dot(D, U.sunDir), 0.0), 24.0).mul(1.4).add(pow(max(dot(D, U.sunDir), 0.0), 4.0).mul(0.25));
      const sunCol = mix(vec3(1.0, 0.55, 0.25), vec3(1.0, 0.95, 0.85), smoothstep(-0.05, 0.3, cs));
      const scatter = col.mul(density).mul(lit).mul(zenithDim).mul(1.15)
        .add(sunCol.mul(mie).mul(density).mul(smoothstep(-0.35, 0.1, cs)));
      return scatter.mul(this.atmoStrength);
    })();
    this.atmosphere = new THREE.Mesh(new THREE.SphereGeometry(R + ATMO_H, 128, 64), am);
    this.atmosphere.renderOrder = 50;
    this.atmosphere.frustumCulled = false;
    scene.add(this.atmosphere);
  }

  update(altKm, simSeconds) {
    // the global cloud deck dissolves as the camera drops towards it; local weather takes over there
    U.cloudOpacity.value = this.cloudsOn ? THREE.MathUtils.smoothstep(altKm, 250, 1800) : 0;
    U.cloudShift.value = ((simSeconds / 3600) * 0.0009) % 1;   // slow westerly drift
    U.cityLights.value = THREE.MathUtils.smoothstep(altKm, 80, 500);
    U.nightFloor.value = THREE.MathUtils.lerp(0.16, 0.025, THREE.MathUtils.smoothstep(altKm, 30, 2500));
  }
}
