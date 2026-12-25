// Flocks of birds wheeling over the city (classic boids), flapping in the vertex shader.
import * as THREE from 'three/webgpu';
import { positionLocal, positionGeometry, instanceIndex, hash, sin, abs, time, vec3 } from 'three/tsl';

function birdGeometry() {
  const g = new THREE.BufferGeometry();
  // body spine + two swept wings, wingspan ~1.6 m (exaggerated so flocks read from above)
  const pos = [0, 0, 0.7, 0, 0, -0.5, 1.6, 0, -0.35, 0, 0, 0.7, -1.6, 0, -0.35, 0, 0, -0.5, 0, 0.12, 0.2, 0.25, 0, -0.5, -0.25, 0, -0.5];
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
  return g;
}

export class Birds {
  constructor(city) {
    this.city = city;
    const q = city.app.quality.tier;
    const N = this.n = q === 'low' ? 90 : q === 'medium' ? 160 : q === 'high' ? 260 : 400;
    this.p = new Float32Array(N * 3); this.v = new Float32Array(N * 3);
    this.stats = { flying: N };
    const half = city.half;
    // a few flocks, each starting around its own centre
    const flocks = Math.max(2, Math.round(N / 45));
    for (let i = 0; i < N; i++) {
      const f = i % flocks, a = (f / flocks) * 6.28;
      this.p[i * 3] = Math.cos(a) * half * 0.45 + (Math.random() - 0.5) * 120;
      this.p[i * 3 + 1] = 45 + Math.random() * 60;
      this.p[i * 3 + 2] = Math.sin(a) * half * 0.45 + (Math.random() - 0.5) * 120;
      this.v[i * 3] = (Math.random() - 0.5) * 16; this.v[i * 3 + 2] = (Math.random() - 0.5) * 16;
    }
    const mat = new THREE.MeshLambertNodeMaterial({ color: 0x23211f, side: THREE.DoubleSide });
    const flap = sin(time.mul(13.0).add(hash(instanceIndex).mul(6.28)));
    // positionLocal is already instance-transformed here; the wing span comes from the raw model vertex
    mat.positionNode = positionLocal.add(vec3(0, abs(positionGeometry.x).mul(flap).mul(0.55), 0));
    this.mesh = new THREE.InstancedMesh(birdGeometry(), mat, N);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    city.group.add(this.mesh);
  }

  update(dt, simDt) {
    const N = this.n, p = this.p, v = this.v, city = this.city, half = city.half;
    const weather = city.weather;
    const h = Math.min(simDt, 0.1);
    const a = this.mesh.instanceMatrix.array;
    // birds roost at night and in storms
    const night = city.uNight.value > 0.75;
    const storm = weather ? weather.peakWind > 22 : false;
    let flying = 0;
    for (let i = 0; i < N; i++) {
      const ix = i * 3;
      let cx = 0, cy = 0, cz = 0, ax = 0, ay = 0, az = 0, sx = 0, sy = 0, sz = 0, cnt = 0;
      // sample a subset of neighbours: cheap, and noise makes flocks look alive
      for (let k = 0; k < 14; k++) {
        const j = ((i + 1 + ((k * 37 + (i * 7)) % (N - 1))) % N) * 3;
        const dx = p[j] - p[ix], dy = p[j + 1] - p[ix + 1], dz = p[j + 2] - p[ix + 2];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > 140 * 140) continue;
        cx += dx; cy += dy; cz += dz; ax += v[j]; ay += v[j + 1]; az += v[j + 2]; cnt++;
        if (d2 < 64) { const inv = 1 / (d2 + 1); sx -= dx * inv; sy -= dy * inv; sz -= dz * inv; }
      }
      let fx = 0, fy = 0, fz = 0;
      if (cnt) {
        fx += (cx / cnt) * 0.05 + (ax / cnt - v[ix]) * 0.35 + sx * 9;
        fy += (cy / cnt) * 0.05 + (ay / cnt - v[ix + 1]) * 0.35 + sy * 9;
        fz += (cz / cnt) * 0.05 + (az / cnt - v[ix + 2]) * 0.35 + sz * 9;
      }
      // stay over the map and at a comfortable height above the roofs
      const lim = half * 0.82;
      if (p[ix] > lim) fx -= (p[ix] - lim) * 0.06; if (p[ix] < -lim) fx -= (p[ix] + lim) * 0.06;
      if (p[ix + 2] > lim) fz -= (p[ix + 2] - lim) * 0.06; if (p[ix + 2] < -lim) fz -= (p[ix + 2] + lim) * 0.06;
      const ground = city.heightAt(p[ix], p[ix + 2]);
      const want = night || storm ? ground + 4 : ground + 70 + Math.sin(i * 1.7 + city.time * 0.1) * 30;
      fy += (want - p[ix + 1]) * 0.25;
      if (weather) { const w = weather.windAt(p[ix], p[ix + 2]); fx += (w.x - v[ix]) * 0.04; fz += (w.z - v[ix + 2]) * 0.04; }
      // gentle wandering turn
      fx += Math.sin(city.time * 0.23 + i) * 1.2; fz += Math.cos(city.time * 0.19 + i * 1.3) * 1.2;

      v[ix] += fx * h; v[ix + 1] += fy * h; v[ix + 2] += fz * h;
      const sp = Math.hypot(v[ix], v[ix + 1], v[ix + 2]) || 1;
      const lo = 9, hi = 19;
      const k = sp < lo ? lo / sp : sp > hi ? hi / sp : 1;
      v[ix] *= k; v[ix + 1] *= k * 0.98; v[ix + 2] *= k;
      p[ix] += v[ix] * h; p[ix + 1] += v[ix + 1] * h; p[ix + 2] += v[ix + 2] * h;

      const roost = (night || storm) && p[ix + 1] < ground + 9;
      const o = i * 16;
      if (roost) { a[o] = a[o + 5] = a[o + 10] = 0; continue; }
      flying++;
      // orient along velocity
      const hx = v[ix] / sp, hz = v[ix + 2] / sp, hl = Math.hypot(hx, hz) || 1;
      const c = hz / hl, s = hx / hl;
      a[o] = c; a[o + 1] = 0; a[o + 2] = -s; a[o + 3] = 0;
      a[o + 4] = 0; a[o + 5] = 1; a[o + 6] = 0; a[o + 7] = 0;
      a[o + 8] = s; a[o + 9] = 0; a[o + 10] = c; a[o + 11] = 0;
      a[o + 12] = p[ix]; a[o + 13] = p[ix + 1]; a[o + 14] = p[ix + 2]; a[o + 15] = 1;
    }
    this.stats.flying = flying;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose() {}
}
