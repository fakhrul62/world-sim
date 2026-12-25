// Propagates every tracked satellite with SGP4, off the main thread.
import { twoline2satrec } from '../../node_modules/satellite.js/dist/io.js';
import { sgp4 } from '../../node_modules/satellite.js/dist/propagation/sgp4.js';

let recs = [];
const jd = (ms) => ms / 86400000 + 2440587.5;

function init(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
  const meta = [];
  recs = [];
  for (let i = 0; i + 2 < lines.length + 1; i += 3) {
    const name = lines[i], l1 = lines[i + 1], l2 = lines[i + 2];
    if (!l1 || !l2 || l1[0] !== '1' || l2[0] !== '2') continue;
    try {
      const r = twoline2satrec(l1, l2);
      if (r.error) continue;
      const revPerDay = (r.no * 1440) / (2 * Math.PI);
      recs.push(r);
      meta.push({ name: name.trim(), id: r.satnum, rev: revPerDay, inc: (r.inclo * 180) / Math.PI, ecc: r.ecco });
    } catch { /* malformed element set */ }
  }
  self.postMessage({ type: 'ready', meta });
}

function propagateAll(ms) {
  const n = recs.length, j = jd(ms);
  const pos = new Float32Array(n * 3), vel = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const r = recs[i];
    const s = sgp4(r, (j - r.jdsatepoch) * 1440);
    const p = s && s.position, v = s && s.velocity;
    if (!p || !v || Number.isNaN(p.x)) { pos[i * 3] = NaN; continue; }
    // TEME (x, y, z) -> scene (x, z, -y)
    pos[i * 3] = p.x; pos[i * 3 + 1] = p.z; pos[i * 3 + 2] = -p.y;
    vel[i * 3] = v.x; vel[i * 3 + 1] = v.z; vel[i * 3 + 2] = -v.y;
  }
  self.postMessage({ type: 'state', ms, pos, vel }, [pos.buffer, vel.buffer]);
}

function orbit(index, ms) {
  const r = recs[index];
  if (!r) return;
  const periodMin = (2 * Math.PI) / r.no;
  const N = 360, pts = new Float32Array((N + 1) * 3), j0 = (jd(ms) - r.jdsatepoch) * 1440;
  for (let k = 0; k <= N; k++) {
    const s = sgp4(r, j0 + (k / N) * periodMin);
    const p = s && s.position;
    if (!p) { pts[k * 3] = NaN; continue; }
    pts[k * 3] = p.x; pts[k * 3 + 1] = p.z; pts[k * 3 + 2] = -p.y;
  }
  self.postMessage({ type: 'orbit', index, pts, periodMin }, [pts.buffer]);
}

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'init') init(m.text);
  else if (m.type === 'prop') propagateAll(m.ms);
  else if (m.type === 'orbit') orbit(m.index, m.ms);
};
