// Impact monitor: live readings with history, compared against the calm baseline recorded
// before the first intervention. This is where "what happens elsewhere" becomes visible.
import { h, icon } from './dom.js';

const HISTORY = 180;

export function setupImpact(app) {
  const root = document.getElementById('ui');
  const metrics = [
    { key: 'speed', label: 'Traffic speed', unit: 'km/h', good: 'high', get: (c) => c.traffic.stats.avgKmh, fmt: (v) => v.toFixed(0) },
    { key: 'stuck', label: 'Vehicles at a standstill', unit: '%', good: 'low', get: (c) => c.traffic.stats.stopped * 100, fmt: (v) => v.toFixed(0) },
    { key: 'cars', label: 'Vehicles on the streets', unit: '', good: null, get: (c) => c.traffic.stats.count, fmt: (v) => Math.round(v).toLocaleString('en-US') },
    { key: 'closed', label: 'Roads closed', unit: '', good: 'low', get: (c) => c.roads.segs.reduce((n, s) => n + (s.blocked ? 1 : 0), 0), fmt: (v) => Math.round(v) },
    { key: 'wind', label: 'Strongest wind', unit: 'km/h', good: 'low', get: (c) => c.weather.peakWind * 3.6, fmt: (v) => v.toFixed(0) },
    { key: 'rain', label: 'Heaviest rain', unit: 'mm/h', good: 'low', get: (c) => c.weather.maxRain, fmt: (v) => v.toFixed(0) },
    { key: 'flood', label: 'Land under water', unit: '%', good: 'low', get: (c) => c.water.stats.floodedPct, fmt: (v) => v.toFixed(1) },
    { key: 'depth', label: 'Deepest flood water', unit: 'm', good: 'low', get: (c) => c.water.stats.maxDepth, fmt: (v) => v.toFixed(2) },
    { key: 'fbld', label: 'Buildings standing in water', unit: '', good: 'low', get: (c) => c.water.stats.floodedBuildings, fmt: (v) => Math.round(v).toLocaleString('en-US') },
    { key: 'dmg', label: 'Buildings damaged', unit: '', good: 'low', get: (c) => c.buildings.stats.damaged, fmt: (v) => Math.round(v).toLocaleString('en-US') },
    { key: 'dead', label: 'Buildings destroyed', unit: '', good: 'low', get: (c) => c.buildings.stats.destroyed, fmt: (v) => Math.round(v).toLocaleString('en-US') },
    { key: 'power', label: 'Buildings without power', unit: '', good: 'low', get: (c) => c.cyclones.stats.powerOut, fmt: (v) => Math.round(v).toLocaleString('en-US') },
    { key: 'trees', label: 'Trees uprooted', unit: '', good: 'low', get: (c) => c.trees.stats.fallen, fmt: (v) => Math.round(v).toLocaleString('en-US') },
    { key: 'wreck', label: 'Vehicles wrecked', unit: '', good: 'low', get: (c) => c.cyclones.stats.wrecked, fmt: (v) => Math.round(v) },
    { key: 'shelter', label: 'People sheltering / stranded', unit: '', good: 'low', get: (c) => c.people.stats.sheltering + c.people.stats.stranded, fmt: (v) => Math.round(v).toLocaleString('en-US') },
    { key: 'birds', label: 'Birds in the air', unit: '', good: null, get: (c) => c.birds.stats.flying, fmt: (v) => Math.round(v) },
  ];
  for (const m of metrics) {
    m.hist = [];
    m.base = null; m.baseSum = 0; m.baseN = 0;
    m.val = h('span', { class: 'mono imp-val' }, '–');
    m.delta = h('span', { class: 'mono imp-delta' }, '');
    m.cv = h('canvas', { width: 120, height: 24, class: 'spark' });
    m.row = h('div', { class: 'imp-row', style: { display: 'none' } }, h('div', { class: 'imp-top' }, h('span', { class: 'dim' }, m.label), h('span', {}, m.val, m.delta)), m.cv);
  }
  const body = h('div', { class: 'imp-body' }, metrics.map((m) => m.row));
  const state = h('span', { class: 'dim tiny' }, '');
  let open = true;
  const panel = h('div', { class: 'impact panel', style: { display: 'none' } },
    h('button', { class: 'imp-head', onclick: () => { open = !open; body.style.display = open ? '' : 'none'; } }, icon('chart', 15), h('span', { class: 'grow' }, 'Impact monitor'), state),
    body);
  (app.rightCol || root).appendChild(panel);

  let city = null, acc = 0;
  app.on('cityEnter', (c) => { city = c; for (const m of metrics) { m.hist.length = 0; m.base = null; m.baseSum = 0; m.baseN = 0; } });
  app.on('cityLeave', () => { city = null; });
  app.on('cityReset', () => { for (const m of metrics) { m.base = null; m.baseSum = 0; m.baseN = 0; } });

  function draw(m) {
    const g = m.cv.getContext('2d'), W = m.cv.width, H = m.cv.height, d = m.hist;
    g.clearRect(0, 0, W, H);
    if (d.length < 2) return;
    let lo = Math.min(...d), hi = Math.max(...d);
    if (m.base !== null) { lo = Math.min(lo, m.base); hi = Math.max(hi, m.base); }
    if (hi - lo < 1e-6) { hi = lo + 1; }
    const X = (i) => (i / (HISTORY - 1)) * W, Y = (v) => H - 2 - ((v - lo) / (hi - lo)) * (H - 4);
    if (m.base !== null) { g.strokeStyle = 'rgba(255,255,255,0.22)'; g.setLineDash([2, 3]); g.beginPath(); g.moveTo(0, Y(m.base)); g.lineTo(W, Y(m.base)); g.stroke(); g.setLineDash([]); }
    const off = HISTORY - d.length;
    g.beginPath();
    d.forEach((v, i) => (i ? g.lineTo(X(i + off), Y(v)) : g.moveTo(X(i + off), Y(v))));
    g.strokeStyle = m.color || '#4db8ff'; g.lineWidth = 1.5; g.stroke();
    g.lineTo(W, H); g.lineTo(X(off), H); g.closePath();
    g.fillStyle = (m.color || '#4db8ff') + '22'; g.fill();
  }

  app.frameHooks.push((dt) => {
    if (!city?.ready || app.clock.paused) return;
    acc += dt;
    if (acc < 0.5) return;
    acc = 0;
    const calm = !city.touched;
    const settled = city.time > 25;          // let traffic get up to speed before trusting the numbers
    state.textContent = calm ? (settled ? 'recording baseline' : 'settling…') : 'comparing with baseline';
    for (const m of metrics) {
      let v;
      try { v = m.get(city); } catch { continue; }
      if (!Number.isFinite(v)) continue;
      m.hist.push(v);
      if (m.hist.length > HISTORY) m.hist.shift();
      // the baseline is the average of everything seen before the user touched the city
      if (calm && settled) { m.baseSum += v; m.baseN++; m.base = m.baseSum / m.baseN; }
      else if (m.base === null) m.base = v;
      m.val.textContent = m.fmt(v) + (m.unit ? ' ' + m.unit : '');
      let cls = '', txt = '';
      if (!calm && m.base !== null && m.good) {
        const diff = v - m.base, rel = Math.abs(m.base) > 1e-6 ? diff / Math.abs(m.base) : diff !== 0 ? Infinity : 0;
        if (Math.abs(diff) > Math.max(0.5, Math.abs(m.base) * 0.04)) {
          const worse = (m.good === 'high') === (diff < 0);
          cls = worse ? 'bad' : 'ok';
          txt = Number.isFinite(rel) ? ` ${diff > 0 ? '+' : '−'}${Math.abs(rel * 100).toFixed(0)}%` : ` ${diff > 0 ? '+' : '−'}${m.fmt(Math.abs(diff))}`;
        }
      }
      m.delta.textContent = txt;
      m.delta.className = 'mono imp-delta ' + cls;
      m.color = cls === 'bad' ? '#ff5d6c' : cls === 'ok' ? '#7cf5c4' : '#4db8ff';
      // only show rows that carry information
      const interesting = ['speed', 'stuck', 'cars'].includes(m.key) || v > 0.01 || m.hist.some((x) => x > 0.01);
      m.row.style.display = interesting ? '' : 'none';
      if (interesting && open) draw(m);
    }
  });

  return { setVisible: (v) => { panel.style.display = v ? '' : 'none'; } };
}
