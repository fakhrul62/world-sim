// City interaction: tool palette, pointer handling, entity selection + editing, reset.
import * as THREE from 'three/webgpu';
import { h, icon } from './dom.js';
import { vec3ToLL } from '../core/geo.js';
import { CATEGORIES } from '../city/cyclone.js';
import { setupImpact } from './impact.js';
import { VEHICLE_NAMES } from '../city/traffic.js';

const TOOLS = [
  { id: 'inspect', icon: 'cursor', name: 'Inspect & edit', tip: 'Click anything — a building, vehicle, person, tree or street — to see and change its properties.' },
  { id: 'grab', icon: 'hand', name: 'Grab & move', tip: 'Drag a vehicle or a person and drop it somewhere else.' },
  { id: 'traffic', icon: 'car', name: 'Add traffic', tip: 'Click a spot to pour extra vehicles onto the nearby streets.' },
  { id: 'block', icon: 'block', name: 'Close a road', tip: 'Click a street to close it. Click again to reopen.' },
  { id: 'rain', icon: 'rain', name: 'Rainstorm', tip: 'Click to place a storm cell. Water collects and flows downhill.' },
  { id: 'flood', icon: 'flood', name: 'Flood', tip: 'Click to open a water source (burst main / breached bank). Click it again to close.' },
  { id: 'cyclone', icon: 'cyclone', name: 'Cyclone', tip: 'Press where it starts, drag in the direction it should travel, release to launch.' },
  { id: 'tree', icon: 'tree', name: 'Plant / clear trees', tip: 'Click the ground to plant a tree. Click a tree to remove it.' },
];

export function setupTools(app) {
  const root = document.getElementById('ui');
  const canvas = app.renderer.domElement;
  const opt = { trafficCount: 80, rainRadius: 320, rainMm: 140, rainMin: 4, floodRate: 150, floodMode: 'source', cat: 3, cycSize: 230, cycSpeed: 12 };
  app.tool = 'inspect';
  let city = null;

  // ------------------------------------------------------------------ DOM
  // Extension points for other modules (they must not edit this file):
  //   app.extraTools.push({ id, icon, name, tip, options?(city, ui) -> nodes[], click?(city, groundPoint|null, ray, event),
  //                         drag?: { start(city, g, ray) -> truthy to capture, move(city, g), end(city, g) } })
  //   (app.toolExtras[toolId] ??= []).push((city, ui) -> nodes[])     extra option rows for an existing tool
  app.extraTools ??= [];
  app.toolExtras ??= {};
  const allTools = () => [...TOOLS, ...app.extraTools];
  let toolBtns = [];
  const grid = h('div', { class: 'tool-grid' });
  const buildGrid = () => {
    toolBtns = allTools().map((t) => h('button', { class: 'tool-btn', title: `${t.name} — ${t.tip}`, onclick: () => setTool(t.id) }, icon(t.icon, 19)));
    grid.replaceChildren(...toolBtns);
  };
  const optBox = h('div', { class: 'tool-opts' });
  const head = h('div', { class: 'tool-head' });
  const speedBtns = [1, 2, 4, 8].map((s) => h('button', { class: 'chip', title: `Run the city ${s}× faster`, onclick: () => { app.citySpeed = s; syncSpeed(); } }, s + '×'));
  const syncSpeed = () => speedBtns.forEach((b, i) => b.classList.toggle('on', [1, 2, 4, 8][i] === app.citySpeed));
  const panel = h('div', { class: 'tools panel', style: { display: 'none' } },
    head,
    grid,
    optBox,
    h('div', { class: 'tool-foot' },
      h('div', { class: 'row' }, h('span', { class: 'dim tiny' }, 'CITY SPEED'), h('div', { class: 'chips' }, speedBtns)),
      h('div', { class: 'row' },
        h('button', { class: 'btn', title: 'Repair buildings, replant trees, drain water, clear storms and restart traffic', onclick: resetAll }, icon('reset', 14), 'Reset city'),
        h('button', { class: 'btn', title: 'Stop simulating this area', onclick: () => { app.setSelection(null); app.leaveCity(); } }, icon('close', 14), 'Leave'))));
  root.appendChild(panel);
  syncSpeed();

  const slider = (label, key, min, max, step, fmt, onChange) => {
    const val = h('span', { class: 'mono' }, fmt(opt[key]));
    const inp = h('input', { type: 'range', min, max, step, value: opt[key], oninput: () => { opt[key] = +inp.value; val.textContent = fmt(opt[key]); onChange?.(opt[key]); } });
    return h('label', { class: 'field' }, h('div', { class: 'row' }, h('span', { class: 'dim grow' }, label), val), inp);
  };

  function setTool(id) {
    app.tool = id;
    const tools = allTools();
    if (!tools.some((x) => x.id === id)) id = 'inspect';
    app.tool = id;
    toolBtns.forEach((b, i) => b.classList.toggle('on', tools[i].id === id));
    canvas.classList.toggle('tool', id !== 'inspect');
    const t = tools.find((x) => x.id === id);
    const body = [h('div', { class: 'tool-name' }, t.name), h('div', { class: 'tool-tip dim' }, t.tip)];
    if (id === 'traffic') {
      body.push(slider('Vehicles per click', 'trafficCount', 10, 300, 10, (v) => v));
      body.push(sliderLive('Overall traffic demand', () => city?.traffic.density ?? 1, 0.2, 3, 0.1, (v) => v.toFixed(1) + '×', (v) => { if (city) { city.traffic.density = v; city.touched = true; } }));
      body.push(toggle('Show congestion colours', () => city?.traffic.overlay ?? false, (v) => { if (city) city.traffic.overlay = v; }));
      body.push(h('button', { class: 'btn', onclick: () => city?.traffic.reset() }, 'Restart traffic'));
    } else if (id === 'block') {
      body.push(h('button', { class: 'btn', onclick: () => { if (!city) return; for (const s of city.roads.segs) if (s.blocked) city.roads.setBlocked(s, false); } }, 'Reopen all roads'));
    } else if (id === 'rain') {
      body.push(slider('Storm size', 'rainRadius', 120, 800, 20, (v) => v + ' m'));
      body.push(slider('Intensity', 'rainMm', 20, 300, 10, (v) => v + ' mm/h'));
      body.push(slider('Duration', 'rainMin', 1, 15, 1, (v) => v + ' min'));
      body.push(sliderLive('Fair-weather clouds', () => city?.weather.cloudiness ?? 0.35, 0, 1, 0.05, (v) => Math.round(v * 100) + '%', (v) => { if (city) city.weather.cloudiness = v; }));
      body.push(h('button', { class: 'btn', onclick: () => city?.weather.clear() }, 'Stop the rain'));
    } else if (id === 'flood') {
      body.push(h('div', { class: 'seg' }, ['source', 'surge'].map((m) => h('button', { class: 'chip' + (opt.floodMode === m ? ' on' : ''), onclick: (e) => { opt.floodMode = m; [...e.target.parentNode.children].forEach((c) => c.classList.toggle('on', c === e.target)); } }, m === 'source' ? 'Steady source' : 'Sudden surge'))));
      body.push(slider('Flow', 'floodRate', 20, 800, 10, (v) => v + ' m³/s'));
      body.push(sliderLive('Drainage capacity', () => city?.water.drain ?? 12, 0, 80, 2, (v) => v + ' mm/h', (v) => { if (city) city.water.drain = v; }));
      body.push(sliderLive('Water time-lapse', () => city?.water.timeScale ?? 20, 1, 60, 1, (v) => v + '×', (v) => { if (city) city.water.timeScale = v; }));
      body.push(h('button', { class: 'btn', onclick: () => city?.water.clear() }, 'Drain all flood water'));
    } else if (id === 'cyclone') {
      const sel = h('select', { class: 'quality wide', onchange: () => { opt.cat = +sel.value; } }, CATEGORIES.map((c, i) => h('option', { value: i, selected: i === opt.cat }, `${c.name} — ${Math.round(c.vmax * 3.6)} km/h`)));
      body.push(h('label', { class: 'field' }, h('span', { class: 'dim' }, 'Strength'), sel));
      body.push(slider('Eye-wall radius', 'cycSize', 120, 600, 10, (v) => v + ' m'));
      body.push(slider('Travel speed', 'cycSpeed', 3, 30, 1, (v) => v + ' m/s'));
      body.push(h('button', { class: 'btn', onclick: () => city?.cyclones.dissipate() }, 'Dissipate cyclones'));
    }
    const ui = { h, icon, slider: sliderLive, toggle, button: (label, onclick) => h('button', { class: 'btn', onclick }, label) };
    try {
      if (t.options) body.push(...(t.options(city, ui) || []));
      for (const fn of app.toolExtras[id] || []) body.push(...(fn(city, ui) || []));
    } catch (e) { console.error('tool options failed', id, e); }
    optBox.replaceChildren(...body);
  }
  const sliderLive = (label, get, min, max, step, fmt, set) => {
    const val = h('span', { class: 'mono' }, fmt(get()));
    const inp = h('input', { type: 'range', min, max, step, value: get(), oninput: () => { set(+inp.value); val.textContent = fmt(+inp.value); } });
    return h('label', { class: 'field' }, h('div', { class: 'row' }, h('span', { class: 'dim grow' }, label), val), inp);
  };
  const toggle = (label, get, set) => {
    const inp = h('input', { type: 'checkbox', checked: get(), onchange: () => set(inp.checked) });
    return h('label', { class: 'check' }, inp, h('span', {}, label));
  };

  // ------------------------------------------------------------------ selection ring
  const ringMat = new THREE.LineBasicMaterial({ color: 0x5fe3ff, depthTest: false, transparent: true });
  let ring = null, ringFollow = null;
  function setRing(points, follow = null) {
    if (ring) { ring.parent?.remove(ring); ring.geometry.dispose(); ring = null; }
    ringFollow = follow;
    if (!points || !city) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
    ring = new THREE.LineSegments(g, ringMat);
    ring.renderOrder = 90;
    ring.frustumCulled = false;
    city.group.add(ring);
  }
  const circle = (r, y = 0.4, n = 28) => {
    const p = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * 6.283, b = ((i + 1) / n) * 6.283;
      p.push(Math.cos(a) * r, y, Math.sin(a) * r, Math.cos(b) * r, y, Math.sin(b) * r);
      p.push(Math.cos(a) * r * 1.25, y, Math.sin(a) * r * 1.25, Math.cos(b) * r * 1.25, y, Math.sin(b) * r * 1.25);
    }
    return p;
  };
  const boxOutline = (b) => {
    const p = [], r = b.ring, n = r.length / 2;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      for (const y of [b.top + 0.4, b.base + 0.6]) p.push(r[i * 2], y, r[i * 2 + 1], r[j * 2], y, r[j * 2 + 1]);
      p.push(r[i * 2], b.base + 0.6, r[i * 2 + 1], r[i * 2], b.top + 0.4, r[i * 2 + 1]);
    }
    return p;
  };
  const roadOutline = (seg) => {
    const p = [], P = { x: 0, z: 0, dx: 1, dz: 0 }, hw = seg.width / 2 + 0.6;
    let prev = null;
    for (let s = 0; s <= seg.len + 1e-3; s += Math.max(4, seg.len / 40)) {
      city.roads.pointOnSeg(seg, Math.min(s, seg.len), P);
      const y = city.heightAt(P.x, P.z) + 0.6;
      const cur = [P.x - P.dz * hw, y, P.z + P.dx * hw, P.x + P.dz * hw, y, P.z - P.dx * hw];
      if (prev) p.push(prev[0], prev[1], prev[2], cur[0], cur[1], cur[2], prev[3], prev[4], prev[5], cur[3], cur[4], cur[5]);
      prev = cur;
    }
    return p;
  };

  // ------------------------------------------------------------------ entity descriptions
  const hex = (c) => '#' + c.getHexString();
  const colorInput = (label, color, set) => {
    const inp = h('input', { type: 'color', value: hex(color), oninput: () => set(new THREE.Color(inp.value)) });
    return h('label', { class: 'field row' }, h('span', { class: 'dim grow' }, label), inp);
  };
  const rangeInput = (label, value, min, max, step, fmt, set) => {
    const val = h('span', { class: 'mono' }, fmt(value));
    const inp = h('input', { type: 'range', min, max, step, value, oninput: () => { set(+inp.value); val.textContent = fmt(+inp.value); } });
    return h('label', { class: 'field' }, h('div', { class: 'row' }, h('span', { class: 'dim grow' }, label), val), inp);
  };
  const touch = () => { if (city) city.touched = true; };

  function buildingSel(b) {
    const B = city.buildings;
    const title = b.poi?.name || (b.poi?.cls ? cap(b.poi.cls.replace(/_/g, ' ')) : `Building ${b.id + 1}`);
    return {
      type: 'building', name: title, sticky: true, entity: b,
      onSelect: () => setRing(boxOutline(b)),
      describe: () => ({
        kicker: ['Building', b.poi?.cls && b.poi.name ? cap(b.poi.cls.replace(/_/g, ' ')) : null].filter(Boolean).join(' · '),
        title,
        rows: [['Footprint', Math.round(b.area) + ' m²'], ['Wind resistance', Math.round(b.strength * 3.6) + ' km/h']],
        live: () => [
          ['Height', `${b.h.toFixed(1)} m · ${b.floors} floors${b.estimated && b.h === b.h0 ? ' (estimated)' : ''}`],
          ['Condition', b.state === 'intact' ? 'Intact' : `${cap(b.state)} — ${Math.round(b.damage * 100)}% damage`],
          ['Flood depth at walls', b.flood > 0.02 ? b.flood.toFixed(2) + ' m' : 'dry'],
          ['Electricity', b.power ? 'on' : 'cut'],
        ],
        custom: h('div', { class: 'edit' },
          rangeInput('Height', Math.round(b.h), 3, 300, 1, (v) => v + ' m', (v) => { b.h0 = v; B.setHeight(b, v); city.shadowDirty = true; touch(); setRing(boxOutline(b)); }),
          colorInput('Wall colour', b.wall, (c) => { B.setColor(b, c); touch(); }),
          colorInput('Roof paint', b.custom ? b.roofTint : new THREE.Color(0.7, 0.7, 0.7), (c) => { b.custom = true; B.setColor(b, b.wall, c, 1); touch(); }),
          rangeInput('Wind resistance', Math.round(b.strength * 3.6), 60, 500, 10, (v) => v + ' km/h', (v) => { b.strength = v / 3.6; touch(); })),
        actions: [
          { label: 'Demolish', icon: 'trash', danger: true, onClick: () => { B.setDamage(b, 1); city.debris?.spawn(b.cx, b.base + 4, b.cz, 18, 'rubble', Math.sqrt(b.area)); city.shadowDirty = true; touch(); setRing(boxOutline(b)); } },
          { label: 'Restore', icon: 'reset', onClick: () => { B.repair(b); city.shadowDirty = true; setRing(boxOutline(b)); } },
          { label: b.power ? 'Cut power' : 'Restore power', icon: 'bolt', onClick: () => { B.setPower(b, !b.power); touch(); app.refreshInspector(); } },
        ],
      }),
    };
  }

  function carSel(car) {
    const T = city.traffic;
    const names = VEHICLE_NAMES;
    return {
      type: 'car', name: names[car.kind], sticky: true, entity: car,
      onSelect: () => setRing(circle(car.len * 0.75), car),
      onDeselect: () => { if (app.follow === car) app.follow = null; },
      describe: () => ({
        kicker: 'Vehicle', title: names[car.kind],
        live: () => [
          ['Speed', (car.v * 3.6).toFixed(0) + ' km/h'],
          ['Status', car.state === 'drive' ? (car.v < 0.5 ? 'waiting' : 'driving') : car.state === 'frozen' ? (car.windStop ? 'stopped by wind' : 'broken down') : car.state === 'stalled' ? 'stalled in water' : car.state === 'wreck' ? 'wrecked' : car.state],
          ['Street', car.edge?.seg.name || (car.edge ? cap(car.edge.seg.cls) + ' road' : '–')],
          ['Distance to go', car.edge ? Math.round(car.route.slice(car.ri + 1).reduce((s, e) => s + e.len, car.edge.len - car.s)) + ' m' : '–'],
        ],
        custom: h('div', { class: 'edit' },
          rangeInput('Driving style', car.v0f, 0.3, 2.5, 0.05, (v) => (v < 0.8 ? 'slow ' : v > 1.25 ? 'fast ' : 'normal ') + v.toFixed(2) + '×', (v) => { car.v0f = v; touch(); }),
          colorInput('Colour', car.color, (c) => T.setColor(car, c))),
        actions: [
          { label: car.state === 'frozen' || car.state === 'wreck' || car.state === 'stalled' ? 'Repair & go' : 'Break down here', icon: 'block', onClick: () => { if (car.state === 'drive') T.setFrozen(car, true); else { car.state = 'drive'; car.roll = 0; car.windStop = false; } touch(); app.refreshInspector(); } },
          { label: app.follow === car ? 'Stop following' : 'Follow', icon: 'target', onClick: () => { app.follow = app.follow === car ? null : car; app.refreshInspector(); } },
          { label: 'Remove', icon: 'trash', danger: true, onClick: () => { T.remove(car); app.setSelection(null); touch(); } },
        ],
      }),
    };
  }

  function personSel(p) {
    const P = city.people;
    return {
      type: 'person', name: 'Pedestrian', sticky: true, entity: p,
      onSelect: () => setRing(circle(0.9, 0.3, 18), p),
      describe: () => ({
        kicker: 'Person', title: 'Pedestrian',
        live: () => [['Doing', p.state === 'walk' ? 'walking' : p.state === 'stranded' ? 'stranded by water' : 'sheltering'], ['Street', p.seg.name || cap(p.seg.cls)], ['Pace', (p.speed * 3.6).toFixed(1) + ' km/h']],
        custom: h('div', { class: 'edit' },
          rangeInput('Walking pace', p.speed, 0.4, 6, 0.1, (v) => (v * 3.6).toFixed(1) + ' km/h', (v) => { p.speed = v; }),
          rangeInput('Nerve (wind they tolerate)', Math.round(p.nerve * 3.6), 20, 200, 5, (v) => v + ' km/h', (v) => { p.nerve = v / 3.6; }),
          colorInput('Clothes', p.color, (c) => P.setColor(p, c))),
      }),
    };
  }

  function treeSel(t) {
    const TR = city.trees;
    return {
      type: 'tree', name: 'Tree', sticky: true, entity: t,
      onSelect: () => setRing(circle(2.6 * t.sx, 0.4), t),
      describe: () => ({
        kicker: 'Vegetation', title: 'Tree',
        live: () => [['Height', (7 * t.s).toFixed(1) + ' m'], ['State', t.fallen ? 'uprooted' : 'standing'], ['Uproots at', Math.round(t.strength * 3.6) + ' km/h wind']],
        custom: h('div', { class: 'edit' },
          rangeInput('Size', t.s, 0.4, 3, 0.05, (v) => (7 * v).toFixed(1) + ' m', (v) => { TR.setScale(t, v); setRing(circle(2.6 * t.sx, 0.4), t); }),
          rangeInput('Root strength', Math.round(t.strength * 3.6), 40, 400, 10, (v) => v + ' km/h', (v) => { t.strength = v / 3.6; }),
          colorInput('Leaf colour', t.color, (c) => TR.setColor(t, c))),
        actions: [
          { label: 'Fell it', icon: 'wind', onClick: () => { const w = city.weather.windAt(t.x, t.z); TR.fell(t, w.x || 1, w.z); touch(); } },
          { label: 'Remove', icon: 'trash', danger: true, onClick: () => { TR.remove(t); app.setSelection(null); touch(); } },
        ],
      }),
    };
  }

  function roadSel(seg) {
    const R = city.roads;
    const edges = [seg.fwd, seg.rev].filter(Boolean);
    return {
      type: 'road', name: seg.name || cap(seg.cls) + ' road', sticky: true, entity: seg,
      onSelect: () => setRing(roadOutline(seg)),
      describe: () => ({
        kicker: `${cap(seg.cls)} road${seg.oneway ? ' · one-way' : ''}`, title: seg.name || 'Unnamed street',
        rows: [['Length', Math.round(seg.len) + ' m'], ['Lanes', seg.car ? `${seg.lanes}${seg.oneway ? '' : ' each way'}` : 'footpath']],
        live: () => seg.car ? [
          ['Vehicles on it', edges.reduce((s, e) => s + e.cars.reduce((a, l) => a + l.length, 0), 0)],
          ['Average speed', (Math.min(...edges.map((e) => e.avgSpeed)) * 3.6).toFixed(0) + ' km/h'],
          ['Water on road', edges.some((e) => e.flood > 0.05) ? Math.round(Math.max(...edges.map((e) => e.flood)) * 50) + ' cm' : 'dry'],
          ['Status', seg.blocked ? `closed (${seg.closedBy})` : 'open'],
        ] : [],
        custom: seg.car ? h('div', { class: 'edit' },
          rangeInput('Speed limit', Math.round(seg.speed * 3.6), 5, 130, 5, (v) => v + ' km/h', (v) => { seg.speed = v / 3.6; for (const e of edges) e.speed = v / 3.6; touch(); })) : null,
        actions: seg.car ? [
          { label: seg.blocked ? 'Reopen road' : 'Close road', icon: 'block', danger: !seg.blocked, onClick: () => { R.setBlocked(seg, !seg.blocked, seg.len / 2); touch(); app.refreshInspector(); } },
          { label: 'Add 40 vehicles', icon: 'car', onClick: () => { const p = R.pointOnSeg(seg, seg.len / 2); city.traffic.addAround(p.x, p.z, Math.max(80, seg.len / 2), 40); touch(); } },
        ] : [],
      }),
    };
  }

  function sourceSel(s) {
    return {
      type: 'source', name: 'Water source', sticky: true, entity: s,
      onSelect: () => setRing(circle(9, city.heightAt(s.x, s.z) + 1).map((v, i) => (i % 3 === 0 ? v + s.x : i % 3 === 2 ? v + s.z : v))),
      describe: () => ({
        kicker: 'Flood', title: 'Water source',
        live: () => [['Flow', Math.round(s.rate) + ' m³/s'], ['Flood depth here', city.water.depthAt(s.x, s.z).toFixed(2) + ' m']],
        custom: h('div', { class: 'edit' }, rangeInput('Flow', s.rate, 10, 1500, 10, (v) => v + ' m³/s', (v) => { s.rate = v; })),
        actions: [{ label: 'Close source', icon: 'close', danger: true, onClick: () => { city.water.removeSource(s); app.setSelection(null); } }],
      }),
    };
  }

  const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

  // ------------------------------------------------------------------ picking
  const active = () => city && city.ready && city.group.visible;
  const rayAt = (e) => city.localRay(app.controls.rayAt(e.clientX, e.clientY));

  function pickEntity(ray) {
    const bHit = city.buildings.pick(ray);
    const bt = bHit ? bHit.t : Infinity;
    const along = (x, y, z) => (x - ray.origin.x) * ray.direction.x + (y - ray.origin.y) * ray.direction.y + (z - ray.origin.z) * ray.direction.z;
    const car = city.traffic?.pick(ray);
    if (car && along(car.x, car.y, car.z) < bt + 2) return carSel(car);
    const person = city.people?.pick(ray);
    if (person && along(person.x, person.y, person.z) < bt + 2) return personSel(person);
    const tree = city.trees?.pick(ray);
    if (tree && along(tree.x, tree.y + 3, tree.z) < bt + 3) return treeSel(tree);
    if (bHit) return buildingSel(bHit.building);
    const g = city.groundHit(ray);
    if (!g || !city.inside(g.x, g.z)) return null;
    const src = city.water?.sourceNear(g.x, g.z);
    if (src) return sourceSel(src);
    const road = city.roads.nearest(g.x, g.z, 14);
    if (road && road.dist < road.seg.width / 2 + 2) return roadSel(road.seg);
    return null;
  }

  // drag state for grab / cyclone
  let drag = null;
  const arrowMat = new THREE.LineBasicMaterial({ color: 0xffb347, depthTest: false, transparent: true });
  let arrow = null;
  const setArrow = (a, b) => {
    if (arrow) { arrow.parent?.remove(arrow); arrow.geometry.dispose(); arrow = null; }
    if (!a) return;
    const d = new THREE.Vector3().subVectors(b, a), L = d.length() || 1, n = d.clone().divideScalar(L), s = new THREE.Vector3(-n.z, 0, n.x);
    const y = city.heightAt(a.x, a.z) + 6;
    const pts = [a.x, y, a.z, b.x, y, b.z];
    const hx = b.x - n.x * Math.min(60, L * 0.3), hz = b.z - n.z * Math.min(60, L * 0.3), w = Math.min(30, L * 0.15);
    pts.push(b.x, y, b.z, hx + s.x * w, y, hz + s.z * w, b.x, y, b.z, hx - s.x * w, y, hz - s.z * w);
    pts.push(...circle(opt.cycSize, y, 40).map((v, i) => (i % 3 === 0 ? v + a.x : i % 3 === 2 ? v + a.z : v)));
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    arrow = new THREE.LineSegments(g, arrowMat);
    arrow.renderOrder = 91; arrow.frustumCulled = false;
    city.group.add(arrow);
  };

  app.controls.intercept = (e, phase) => {
    if (!active()) return false;
    if (phase === 'down') {
      if (e.button !== 0 || e.shiftKey || e.ctrlKey) return false;
      const ray = rayAt(e);
      if (app.tool === 'grab') {
        const car = city.traffic.pick(ray, 3.4), person = car ? null : city.people.pick(ray, 2);
        if (!car && !person) return false;
        drag = { kind: car ? 'car' : 'person', item: car || person };
        (car ? city.traffic : city.people).hold(drag.item);
        canvas.classList.add('dragging');
        return true;
      }
      const xt = app.extraTools.find((x) => x.id === app.tool);
      if (xt?.drag) {
        const g = city.groundHit(ray);
        if (!xt.drag.start(city, g, ray)) return false;
        drag = { kind: 'extra', tool: xt };
        return true;
      }
      if (app.tool === 'cyclone') {
        const g = city.groundHit(ray);
        if (!g) return false;
        drag = { kind: 'cyclone', a: g.clone(), b: g.clone() };
        setArrow(drag.a, drag.b);
        return true;
      }
      return false;
    }
    if (!drag) return false;
    if (drag.kind === 'extra') {
      const g = city.groundHit(rayAt(e));
      if (phase === 'move') drag.tool.drag.move?.(city, g);
      else { drag.tool.drag.end?.(city, g); drag = null; }
      return true;
    }
    const g = city.groundHit(rayAt(e));
    if (phase === 'move') {
      if (!g) return true;
      if (drag.kind === 'cyclone') { drag.b.copy(g); setArrow(drag.a, drag.b); }
      else (drag.kind === 'car' ? city.traffic : city.people).moveHeld(drag.item, g.x, g.y, g.z);
      return true;
    }
    // up
    canvas.classList.remove('dragging');
    if (drag.kind === 'cyclone') {
      const d = new THREE.Vector3().subVectors(drag.b, drag.a);
      // no drag = head for the middle of the map
      if (d.length() < 25) d.set(-drag.a.x, 0, -drag.a.z);
      if (d.length() < 1) d.set(1, 0, 0);
      d.normalize().multiplyScalar(opt.cycSpeed);
      city.cyclones.spawn({ x: drag.a.x, z: drag.a.z, vx: d.x, vz: d.z, category: opt.cat, rm: opt.cycSize });
      setArrow(null);
    } else {
      const it = drag.item, x = g ? g.x : it.x, z = g ? g.z : it.z;
      const ok = drag.kind === 'car' ? city.traffic.drop(it, x, z) : city.people.drop(it, x, z);
      if (!ok && drag.kind === 'car') city.traffic.remove(it);
      city.touched = true;
      if (ok) app.setSelection(drag.kind === 'car' ? carSel(it) : personSel(it));
    }
    drag = null;
    return true;
  };

  app.clickHandlers.unshift((e) => {
    if (!active()) return false;
    const ray = rayAt(e);
    const g = city.groundHit(ray);
    const inside = g && city.inside(g.x, g.z);
    switch (app.tool) {
      case 'inspect':
      case 'grab': {
        app.setSelection(pickEntity(ray));
        return true;
      }
      case 'traffic':
        if (inside) { city.traffic.addAround(g.x, g.z, 170, opt.trafficCount); city.touched = true; }
        return true;
      case 'block': {
        const road = inside && city.roads.nearest(g.x, g.z, 16, true);
        if (road) { city.roads.setBlocked(road.seg, !road.seg.blocked, road.s); city.touched = true; }
        return true;
      }
      case 'rain':
        if (g) city.weather.addRain(g.x, g.z, opt.rainRadius, opt.rainMm, opt.rainMin * 60);
        return true;
      case 'flood': {
        if (!inside) return true;
        const near = city.water.sourceNear(g.x, g.z);
        if (near) city.water.removeSource(near);
        else if (opt.floodMode === 'surge') city.water.splash(g.x, g.z, opt.floodRate * 400, 70);
        else city.water.addSource(g.x, g.z, opt.floodRate);
        return true;
      }
      case 'tree': {
        const t = city.trees.pick(ray);
        if (t) city.trees.remove(t);
        else if (inside && !city.buildings.at(g.x, g.z)) city.trees.add(g.x, g.z, city.photoColor(g.x, g.z));
        city.touched = true;
        return true;
      }
      default: {
        const xt = app.extraTools.find((x) => x.id === app.tool);
        if (!xt) return false;
        try { xt.click?.(city, inside ? g : null, ray, e); } catch (err) { console.error('tool failed', xt.id, err); }
        return true;
      }
    }
  });

  function resetAll() {
    if (!city) return;
    const safe = (fn) => { try { fn(); } catch (e) { console.error('reset step failed', e); } };
    safe(() => { if (city.cyclones.clear) city.cyclones.clear(); else { for (const c of city.cyclones.list) city.weather.dropDeck?.(c.deck); city.cyclones.list.length = 0; } });
    safe(() => { for (const c of city.weather.cells) if (c.cloud?.deck) city.weather.dropDeck(c.cloud.deck); city.weather.cells.length = 0; city.weather.clear(); });
    safe(() => city.water.clear());
    safe(() => city.debris.clear());
    safe(() => city.buildings.repairAll());
    safe(() => city.trees.restoreAll());
    safe(() => { for (const s of city.roads.segs) if (s.blocked) city.roads.setBlocked(s, false); });
    safe(() => { const st = city.cyclones.stats; st.wrecked = st.roadsBlocked = st.powerOut = 0; });
    safe(() => { city.traffic.density = 1; city.traffic.reset(); });
    city.shadowDirty = true;
    city.touched = false;
    city.emit('reset', {});
    app.setSelection(null);
    app.emit('cityReset', city);
    setTool(app.tool);
  }

  // ------------------------------------------------------------------ lifecycle
  app.on('selection', (sel) => { if (!sel || !sel.entity) setRing(null); });

  app.on('cityEnter', (c) => {
    city = c;
    panel.style.display = '';
    head.replaceChildren(
      h('div', { class: 'kicker' }, 'Live simulation'),
      h('div', { class: 'title small' }, c.name),
      h('div', { class: 'dim tiny' }, `${(c.half * 2 / 1000).toFixed(1)} × ${(c.half * 2 / 1000).toFixed(1)} km · ${c.buildings.list.length.toLocaleString('en-US')} buildings · ${c.roads.segs.length.toLocaleString('en-US')} street sections · ${c.trees.list.length.toLocaleString('en-US')} trees`));
    buildGrid();
    setTool('inspect');
  });
  app.on('cityLeave', () => { city = null; drag = null; ring = null; arrow = null; app.follow = null; panel.style.display = 'none'; canvas.classList.remove('tool'); });

  const impact = setupImpact(app);
  const tmp = new THREE.Vector3();
  app.frameHooks.push(() => {
    const show = !!active();
    panel.style.display = city ? (show ? '' : 'none') : 'none';
    document.body.classList.toggle('in-city', show);
    impact.setVisible(show);
    if (!show) return;
    // keep the highlight on a moving entity
    if (ring && ringFollow) ring.position.set(ringFollow.x, (ringFollow.y ?? 0), ringFollow.z);
    ringMat.opacity = 0.65 + 0.35 * Math.sin(performance.now() * 0.006);
    // camera follow
    const f = app.follow;
    if (f && f.state !== 'gone') {
      const ll = vec3ToLL(city.toWorld(tmp.set(f.x, f.y, f.z)));
      app.controls.goal.lat = ll.lat; app.controls.goal.lon = ll.lon;
    }
  });
}
