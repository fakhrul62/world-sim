// Car paint, glass, chrome and rubber in one material. What makes bodywork read as metal is the street it
// mirrors, so the shader reflects a small made-up one: asphalt below, a dark line of buildings at the
// horizon, sky above. Phong only: the physical materials are too slow for integrated graphics.
import * as THREE from 'three/webgpu';
import { attribute, cos, float, mix, normalView, positionGeometry, positionLocal, positionViewDirection, reflect, sin, smoothstep, step, transformNormalToView, vec3 } from 'three/tsl';

/**
 * @param o.sky    colour node of the sky   @param o.night 0..1 node   @param o.paint colour node of the body
 * @param o.motion instanced vec3 (cos heading, sin heading, metres driven): turns the baked-in wheels
 */
export function clearcoat({ sky, night, paint, motion = null }) {
  const m = new THREE.MeshPhongNodeMaterial();
  const own = attribute('color', 'vec3'), surf = attribute('surf', 'vec4');
  const gloss = surf.y, metal = surf.z;
  const base = mix(own, own.mul(paint), surf.x);

  const up = transformNormalToView(vec3(0, 1, 0)).toVarying().normalize();
  const facing = normalView.dot(positionViewDirection).clamp(0, 1);
  const h = reflect(positionViewDirection.negate(), normalView).dot(up);
  const street = mix(sky.mul(0.2), sky.mul(0.34), smoothstep(-0.7, -0.05, h));
  const above = mix(sky.mul(1.25).add(0.02), sky.mul(0.78), smoothstep(0.1, 0.95, h));
  const env = mix(mix(street, sky.mul(0.13), smoothstep(-0.12, 0.0, h)), above, smoothstep(0.05, 0.26, h));

  const fres = facing.oneMinus().pow(5).mul(0.94).add(0.06).mul(gloss.mul(gloss));
  m.colorNode = base.mul(metal.mul(0.75).oneMinus());
  m.emissiveNode = env.mul(fres.mul(metal.oneMinus())).add(env.mul(base).mul(metal).mul(1.1)).add(own.mul(surf.w).mul(night).mul(1.8));
  m.specularNode = vec3(mix(float(0.015), float(0.75), gloss.mul(gloss)));
  m.shininessNode = mix(float(10), float(190), gloss);

  if (motion) {
    // positionLocal is already in city metres, so the turn is worked out in model space and added as an offset
    const axle = attribute('axle', 'vec3'), a = motion.z.mul(axle.z), c = cos(a), s = sin(a);
    const y = positionGeometry.y.sub(axle.x), z = positionGeometry.z.sub(axle.y), on = step(0.001, axle.z);
    const dy = y.mul(c).sub(z.mul(s)).sub(y).mul(on), dz = y.mul(s).add(z.mul(c)).sub(z).mul(on);
    m.positionNode = positionLocal.add(vec3(dz.mul(motion.y), dy, dz.mul(motion.x)));
  }
  return m;
}
