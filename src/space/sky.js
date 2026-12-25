// Stars + Milky Way (real equatorial coordinates), the Sun and the Moon at their true positions.
import * as THREE from 'three/webgpu';
import { texture, uv, uniform, normalWorld, dot, max, pow, vec3, smoothstep } from 'three/tsl';
import * as Astronomy from 'astronomy-engine';
import { AU_KM, DEG } from '../core/geo.js';
import { U, state } from '../core/shared.js';

const FAR_SHELL = 1.5e5;          // celestial bodies are drawn projected onto this distance
const MOON_RADIUS = 1737.4;
const SUN_RADIUS = 695700;

/** Geocentric position of a body in the Earth-fixed scene frame (km). */
function bodyEcef(body, date, out) {
  const j = body === 'Moon' ? Astronomy.GeoMoon(date) : Astronomy.GeoVector(Astronomy.Body[body], date, true);
  const d = Astronomy.RotateVector(Astronomy.Rotation_EQJ_EQD(date), j);
  const g = Astronomy.SiderealTime(date) * 15 * DEG;
  const cg = Math.cos(g), sg = Math.sin(g);
  const xe = d.x * cg + d.y * sg, ye = -d.x * sg + d.y * cg;
  return out.set(xe, d.z, -ye).multiplyScalar(AU_KM);
}

function glowTexture() {
  const s = 512, c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  grd.addColorStop(0.0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.035, 'rgba(255,252,240,1)');
  grd.addColorStop(0.06, 'rgba(255,236,190,0.75)');
  grd.addColorStop(0.14, 'rgba(255,200,120,0.28)');
  grd.addColorStop(0.35, 'rgba(255,170,90,0.08)');
  grd.addColorStop(1.0, 'rgba(255,150,80,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, s, s);
  // diffraction streaks
  g.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 6; i++) {
    g.save();
    g.translate(s / 2, s / 2);
    g.rotate((i / 6) * Math.PI);
    const lg = g.createLinearGradient(-s / 2, 0, s / 2, 0);
    lg.addColorStop(0, 'rgba(255,220,170,0)');
    lg.addColorStop(0.5, 'rgba(255,240,210,0.22)');
    lg.addColorStop(1, 'rgba(255,220,170,0)');
    g.fillStyle = lg;
    g.fillRect(-s / 2, -1.2, s, 2.4);
    g.restore();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export class Sky {
  constructor(scene, loader, quality) {
    this.scene = scene;
    this.sunPos = new THREE.Vector3(AU_KM, 0, 0);
    this.moonPos = new THREE.Vector3(0, 0, 384400);
    this.moonPhase = 0;
    this.gast = 0;

    // ---- star sphere (texture is equirectangular in RA/Dec, RA increasing with u) ----
    const N = 96, M = 48;
    const pos = [], uvs = [], idx = [];
    for (let j = 0; j <= M; j++) {
      const dec = (j / M - 0.5) * Math.PI;
      for (let i = 0; i <= N; i++) {
        const ra = (i / N) * Math.PI * 2;
        const c = Math.cos(dec);
        pos.push(c * Math.cos(ra), Math.sin(dec), -c * Math.sin(ra));
        uvs.push(i / N, j / M);
      }
    }
    for (let j = 0; j < M; j++) for (let i = 0; i < N; i++) {
      const a = j * (N + 1) + i, b = a + 1, c = a + N + 1, d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    sg.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    sg.setIndex(idx);
    const starTex = loader.load(`/textures/sky_equatorial_${quality.tex}.jpg`);
    starTex.colorSpace = THREE.SRGBColorSpace;
    starTex.wrapS = THREE.RepeatWrapping;
    starTex.anisotropy = 4;
    this.starBrightness = uniform(1.0);
    const sm = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide, depthWrite: false, fog: false });
    const tex = texture(starTex, uv()).rgb;
    // lift faint stars a little, keep the background black
    sm.colorNode = pow(tex, vec3(0.82)).mul(1.9).mul(this.starBrightness);
    this.stars = new THREE.Mesh(sg, sm);
    // drawn after the opaque world at the far end of the depth range, so hidden pixels cost nothing
    this.stars.scale.setScalar(3e5);
    this.stars.renderOrder = 100;
    this.stars.frustumCulled = false;
    scene.add(this.stars);

    // ---- Sun --------------------------------------------------------------------------
    this.sun = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTexture(), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false,
    }));
    this.sun.renderOrder = 120;
    scene.add(this.sun);

    // ---- Moon -------------------------------------------------------------------------
    const moonTex = loader.load('/textures/moon_2k.jpg');
    moonTex.colorSpace = THREE.SRGBColorSpace;
    const mm = new THREE.MeshBasicNodeMaterial({ fog: false });
    const lambert = max(dot(normalWorld, U.sunDir), 0.0);
    const lit = smoothstep(0.0, 0.35, lambert).mul(0.35).add(lambert.mul(0.9));
    // earthshine keeps the dark limb faintly visible
    mm.colorNode = texture(moonTex, uv()).rgb.mul(lit.add(0.012)).mul(1.25);
    this.moon = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 32), mm);
    this.moon.renderOrder = 110;
    scene.add(this.moon);

    // ---- real light sources (used by lit materials in city view) -------------------------
    this.sunLight = new THREE.DirectionalLight(0xfff4e0, 3.0);
    this.moonLight = new THREE.DirectionalLight(0x9db4ff, 0.0);
    scene.add(this.sunLight, this.sunLight.target, this.moonLight, this.moonLight.target);
  }

  update(date, camera) {
    bodyEcef('Sun', date, this.sunPos);
    bodyEcef('Moon', date, this.moonPos);
    this.gast = Astronomy.SiderealTime(date) * 15 * DEG;
    U.sunDir.value.copy(this.sunPos).normalize();
    U.moonDir.value.copy(this.moonPos).normalize();

    const cam = camera.position;

    // stars: Earth-fixed frame means the sky turns once per sidereal day
    this.stars.position.copy(cam);
    this.stars.rotation.y = -this.gast;
    // inside the atmosphere in daylight the sky outshines the stars
    const inAir = 1 - Math.min(1, state.altKm / 120);
    this.starBrightness.value = 1 - 0.97 * inAir * state.dayAtCamera;

    // Sun: project onto the far shell so it keeps its true direction and angular size
    const toSun = this.sunPos.clone().sub(cam);
    const ds = toSun.length();
    this.sun.position.copy(cam).addScaledVector(toSun, FAR_SHELL / ds);
    // the sprite is mostly glow: the visible disc is ~7% of its width
    this.sun.scale.setScalar(((SUN_RADIUS * 2) / ds) * FAR_SHELL / 0.07);

    // Moon
    const toMoon = this.moonPos.clone().sub(cam);
    const dm = toMoon.length();
    const k = Math.min(1, FAR_SHELL / dm);
    this.moon.position.copy(cam).addScaledVector(toMoon, k);
    this.moon.scale.setScalar(MOON_RADIUS * k);
    // tidally locked: texture centre faces Earth, north roughly along Earth's axis
    const x = this.moonPos.clone().normalize().negate();
    const z = new THREE.Vector3().crossVectors(x, new THREE.Vector3(0, 1, 0)).normalize();
    const y = new THREE.Vector3().crossVectors(z, x);
    this.moon.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));

    // illuminated fraction for the HUD
    this.moonPhase = (1 - U.sunDir.value.dot(U.moonDir.value)) / 2;
  }
}
