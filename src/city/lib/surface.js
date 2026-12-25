// Shared shader building blocks (TSL) for everything on the ground of the city view,
// so rain, puddles, mud, cloud shadow and wetness look the same on every surface.
import {
  texture, vec2, vec3, float, positionLocal, normalView, positionViewDirection, dot, mix, smoothstep, clamp, pow, time, step, max,
} from 'three/tsl';
import { smoothNoise, whiteNoise } from './textures.js';

/** Weather-map uv for a vertex of a mesh that sits directly in city.group (positions in local metres). */
export const wuvLocal = (city) => vec2(positionLocal.x.add(city.half).div(2 * city.half), positionLocal.z.add(city.half).div(2 * city.half));

/** Weather-map uv from any vec2 node holding local (x, z) metres. */
export const wuvAt = (city, xz) => xz.add(city.half).div(2 * city.half);

/** Raw weather sample: r = rain (0..1 = 0..300 mm/h), g = cloud shadow, b = wetness, a = flood silt. */
export const weatherAt = (city, wuv) => texture(city.weatherTex, wuv);

/**
 * Weathered look of an outdoor surface. Feed the result into a MeshPhongNodeMaterial:
 *   const s = weatherSurface(city, albedoNode, { puddles: 1 });
 *   mat.colorNode = s.color; mat.specularNode = s.specular; mat.shininessNode = s.shininess;
 *
 * @param albedo  vec3 node, the dry colour
 * @param opts.wuv      weather uv (default: from positionLocal — only valid for non-instanced meshes in city.group)
 * @param opts.xz       local (x, z) metres used for the puddle pattern (default positionLocal.xz)
 * @param opts.puddles  0..1, how readily water pools here (1 roads and paved ground, 0 walls / roofs with slope)
 * @param opts.wetDark  how much a soaked surface darkens (0.2 concrete .. 0.5 soil / asphalt)
 * @param opts.gloss    specular strength of the dry surface (0..1)
 */
export function weatherSurface(city, albedo, { wuv = wuvLocal(city), xz = positionLocal.xz, puddles = 0, wetDark = 0.35, gloss = 0.04 } = {}) {
  const w = weatherAt(city, wuv);
  const wet = w.b, rain = w.r;
  const lit = w.g.mul(0.52).oneMinus();                       // cloud shadow
  // flood silt left behind as water recedes
  const base = mix(albedo, vec3(0.3, 0.235, 0.16), w.a.mul(0.82)).mul(lit).mul(wet.mul(wetDark).oneMinus());

  if (!puddles) {
    const g = float(gloss).add(wet.mul(0.22));
    return { color: base, specular: vec3(g), shininess: mix(float(14.0), float(70.0), wet), wet, rain, puddle: float(0) };
  }
  // water pools in the hollows of a soft noise field once the surface is soaked
  const hollow = texture(smoothNoise(), xz.div(27.0)).r.mul(0.7).add(texture(smoothNoise(), xz.div(6.3)).g.mul(0.3));
  // (nothing pools on a dry surface, however deep the hollow)
  const puddle = smoothstep(0.0, 0.07, wet.mul(0.46).sub(hollow.sub(0.22))).mul(smoothstep(0.02, 0.15, wet)).mul(puddles);
  // a puddle mirrors the sky, more strongly at grazing angles
  const fres = pow(dot(normalView, positionViewDirection).clamp(0.0, 1.0).oneMinus(), 3.0).mul(0.75).add(0.1);
  // rain drops dimple the surface
  const drops = step(0.9, texture(whiteNoise(), xz.mul(0.9).add(vec2(time.mul(2.7), time.mul(1.9)))).r).mul(smoothstep(0.02, 0.2, rain)).mul(0.5);
  const pool = base.mul(0.42).add(city.uSky.mul(fres.add(drops)));
  const g = float(gloss).add(wet.mul(0.25)).add(puddle.mul(0.6));
  return {
    color: mix(base, pool, puddle),
    specular: vec3(g),
    shininess: mix(mix(float(14.0), float(70.0), wet), float(260.0), puddle),
    wet, rain, puddle,
  };
}

/** Multiplies a colour by cloud shadow + wet darkening only (cheap; for things that just need to match the ground). */
export function weatherDim(city, wuv, wetDark = 0.3) {
  const w = weatherAt(city, wuv);
  return w.g.mul(0.52).oneMinus().mul(w.b.mul(wetDark).oneMinus());
}

/**
 * Wind vector (m/s, local x/z) at a local (x, z) position, from the wind-field texture kept by the
 * weather system. Use it in vertex shaders so trees, wires and flags lean with the local wind,
 * which differs across the map inside a cyclone.
 */
export const windAt = (city, xz) => texture(city.windTex, wuvAt(city, xz)).level(0).rg.sub(0.5).mul(160.0);

/** 1 close to the camera -> 0 far away (metres). For fading expensive detail with distance. */
export const nearFactor = (city, near, far) => smoothstep(float(near), float(far), positionLocal.sub(city.uCam).length()).oneMinus();

export { clamp, max };
