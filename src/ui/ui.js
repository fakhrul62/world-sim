// Main interface: search, layers, time controls, status line and the inspector panel.
import { h, icon } from './dom.js';
import { fmtAlt, DEG } from '../core/geo.js';
import { QUALITY_TIERS } from '../core/quality.js';

const SPEEDS = [
  { v: 1, label: '1×', tip: 'Real time' },
  { v: 60, label: '1 min/s', tip: 'One minute per second' },
  { v: 600, label: '10 min/s', tip: 'Ten minutes per second' },
  { v: 3600, label: '1 h/s', tip: 'One hour per second' },
  { v: 21600, label: '6 h/s', tip: 'Six hours per second' },
];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function initUI(app) {
  const root = document.getElementById('ui');
  const { controls, clock } = app;

  // ---------------------------------------------------------------- top left: brand + search
  const results = h('div', { class: 'search-results panel', style: { display: 'none' } });
  // local countries and cities show at once; streets, neighbourhoods and addresses follow from app.geocode
  let geo = { q: '', list: [], note: '' }, geoAbort = null, geoTimer = 0, enterWaiting = false;
  const input = h('input', {
    class: 'search-input', placeholder: 'Search any place…', spellcheck: false,
    oninput: () => lookUp(),
    onkeydown: (e) => {
      if (e.key === 'Enter') { const first = found()[0]; if (first) choose(first); else enterWaiting = !!geoAbort; }
      if (e.key === 'Escape') { input.blur(); closeSearch(); }
      e.stopPropagation();
    },
    onfocus: () => lookUp(),
  });
  function stopLookUp() { clearTimeout(geoTimer); geoAbort?.abort(); geoAbort = null; enterWaiting = false; }
  function closeSearch() { stopLookUp(); results.style.display = 'none'; }
  const choose = (r) => {
    closeSearch();
    input.value = '';
    input.blur();
    app.setSelection(r.sel(), { fly: true });
  };
  function lookUp() {
    const q = input.value.trim();
    stopLookUp();
    if (q !== geo.q || geo.note) {
      geo = { q, list: [], note: '' };
      if (q.length >= 3) {
        const ac = geoAbort = new AbortController();
        geo.note = 'Searching streets & neighbourhoods…';
        geoTimer = setTimeout(async () => {
          let list = [], note = '';
          try { list = await app.geocode(q, ac.signal); } catch (err) {
            if (!ac.signal.aborted) { console.warn('place search failed', err); note = 'Online place search is unavailable right now'; }
          }
          if (ac.signal.aborted) return;
          geoAbort = null;
          geo = { q, list, note };
          renderResults();
          if (enterWaiting) { enterWaiting = false; if (found()[0]) choose(found()[0]); }
        }, 300);
      }
    }
    renderResults();
  }
  function found() {
    const local = app.search(input.value);
    // countries and cities already listed locally are not repeated
    const online = geo.list.filter((g) => g.kind !== 'Country' && !(g.kind === 'City' && local.some((l) => l.label === g.label && g.sub.endsWith(l.sub))));
    return [...local, ...online];
  }
  function renderResults() {
    const list = found();
    const note = geo.note || (geo.q.length >= 3 && !list.length ? 'No places found' : '');
    results.replaceChildren(
      ...list.map((r) => h('button', { class: 'search-item', title: [r.label, r.sub].filter(Boolean).join(', '), onclick: () => choose(r) }, h('span', {}, r.label), h('span', { class: 'dim' }, r.sub))),
      ...(note ? [h('div', { class: 'search-note dim' }, note)] : []));
    results.style.display = list.length || note ? '' : 'none';
  }
  document.addEventListener('pointerdown', (e) => { if (!topLeft.contains(e.target)) closeSearch(); });

  const crumbs = h('div', { class: 'crumbs' });
  const topLeft = h('div', { class: 'top-left' },
    h('div', { class: 'panel brand-bar' },
      h('button', { class: 'brand', title: 'Back to the whole Earth', onclick: () => { app.setSelection(null); controls.flyTo({ lat: controls.cur.lat, lon: controls.cur.lon, dist: 21000 }); } },
        icon('globe', 18), h('span', {}, 'WORLD SIM')),
      h('div', { class: 'search' }, icon('search', 15), input)),
    results, crumbs);
  root.appendChild(topLeft);

  // ---------------------------------------------------------------- top right: layers
  const layerDefs = [
    { key: 'borders', icon: 'border', tip: 'Country borders', get: () => app.borders.visible, set: (v) => { app.borders.visible = v; } },
    { key: 'labels', icon: 'tag', tip: 'Place names', get: () => app.labels.visible, set: (v) => { app.labels.visible = v; } },
    { key: 'sats', icon: 'sat', tip: 'Satellites', get: () => app.satellites.visible !== false, set: (v) => { app.satellites.visible = v; } },
    { key: 'clouds', icon: 'cloud', tip: 'Clouds', get: () => app.globe.cloudsOn, set: (v) => { app.globe.cloudsOn = v; } },
    { key: 'air', icon: 'air', tip: 'Atmosphere', get: () => app.globe.atmosphere.visible, set: (v) => { app.globe.atmosphere.visible = v; } },
  ];
  const layerBtns = layerDefs.map((d) => {
    const b = h('button', { class: 'icon-btn on', title: d.tip, onclick: () => { d.set(!d.get()); b.classList.toggle('on', d.get()); } }, icon(d.icon, 17));
    return b;
  });
  const qualitySel = h('select', { class: 'quality', title: 'Graphics quality (reloads)', onchange: () => { localStorage.setItem('ws.quality', qualitySel.value); location.search = ''; } },
    QUALITY_TIERS.map((t) => h('option', { value: t, selected: t === app.quality.tier }, t[0].toUpperCase() + t.slice(1))));
  const levelSel = h('select', { class: 'quality', title: 'What a click selects', onchange: () => { app.selectLevel = levelSel.value; } },
    [['auto', 'Select: auto'], ['continent', 'Continents'], ['country', 'Countries'], ['region', 'Regions']].map(([v, l]) => h('option', { value: v }, l)));
  const orbitBtn = h('button', {
    class: 'chip', title: 'Free orbit mode (left-drag rotates & tilts)',
    onclick: () => { controls.orbitMode = !controls.orbitMode; orbitBtn.classList.toggle('on', controls.orbitMode); },
  }, 'Orbit');
  const fullResBtn = h('button', {
    class: 'chip' + (!app.autoRes ? ' on' : ''),
    title: 'Lock 100% native resolution (disables dynamic resolution downscaling)',
    onclick: () => {
      const next = app.autoRes;
      app.setFullRes?.(next);
      fullResBtn.classList.toggle('on', !app.autoRes);
    },
  }, '100% Res');
  const helpBtn = h('button', { class: 'icon-btn', title: 'Help & quick start (?)', onclick: () => app.toggleHelp?.() }, icon('info', 17));
  root.appendChild(h('div', { class: 'top-right panel' }, layerBtns, h('span', { class: 'sep' }), orbitBtn, fullResBtn, levelSel, qualitySel, helpBtn));

  // ---------------------------------------------------------------- right: inspector
  const insp = h('div', { class: 'inspector panel', style: { display: 'none' } });
  // right-hand column: inspector on top, impact monitor (city view) underneath
  app.rightCol = h('div', { class: 'right-col' }, insp);
  root.appendChild(app.rightCol);
  let liveRows = null, liveEls = [];
  function renderInspector(sel) {
    const d = app.describe(sel);
    crumbs.replaceChildren();
    if (!d) { insp.style.display = 'none'; liveRows = null; return; }
    const cr = [{ label: 'Earth', onClick: () => { app.setSelection(null); controls.flyTo({ lat: controls.cur.lat, lon: controls.cur.lon, dist: 21000 }); } }, ...(d.crumbs || []), { label: d.title }];
    cr.forEach((c, i) => {
      if (i) crumbs.appendChild(h('span', { class: 'crumb-sep' }, '›'));
      crumbs.appendChild(c.onClick ? h('button', { class: 'crumb', onclick: c.onClick }, c.label) : h('span', { class: 'crumb cur' }, c.label));
    });

    liveRows = d.live || null;
    liveEls = [];
    const row = ([k, v]) => h('div', { class: 'kv' }, h('span', { class: 'dim' }, k), h('span', { class: 'mono' }, String(v)));
    const body = [
      h('div', { class: 'insp-head' },
        h('div', {}, h('div', { class: 'kicker' }, d.kicker || ''), h('div', { class: 'title' }, d.title)),
        h('button', { class: 'icon-btn', title: 'Close', onclick: () => app.setSelection(null) }, icon('close', 15))),
    ];
    const acts = [...(d.actions || [])];
    if (['continent', 'country', 'region', 'city'].includes(sel.type)) acts.unshift({ label: 'Fly here', icon: 'target', onClick: () => app.flyToSelection(sel) });
    if (acts.length) body.push(h('div', { class: 'actions' }, acts.map((a) => h('button', { class: 'btn' + (a.primary ? ' primary' : '') + (a.danger ? ' danger' : ''), onclick: a.onClick }, a.icon && icon(a.icon, 14), a.label))));
    if (d.rows?.length) body.push(h('div', { class: 'kvs' }, d.rows.map(row)));
    if (liveRows) {
      const box = h('div', { class: 'kvs' });
      for (const [k, v] of liveRows()) {
        const val = h('span', { class: 'mono' }, String(v));
        liveEls.push(val);
        box.appendChild(h('div', { class: 'kv' }, h('span', { class: 'dim' }, k), val));
      }
      body.push(box);
    }
    if (d.custom) body.push(d.custom);
    // other modules may add sections: app.inspectorExtras.push((selection, description) => HTMLElement | null)
    for (const fn of app.inspectorExtras || []) { try { const el = fn(sel, d); if (el) body.push(el); } catch (e) { console.error('inspector extra failed', e); } }
    for (const l of d.lists || []) {
      body.push(h('div', { class: 'list-title' }, l.title));
      body.push(h('div', { class: 'list' }, l.items.map((it) => h('button', { class: 'list-item', onclick: it.onClick }, h('span', {}, it.label), it.sub && h('span', { class: 'dim mono' }, it.sub)))));
    }
    if (d.note) body.push(h('div', { class: 'note dim' }, d.note));
    insp.replaceChildren(...body);
    insp.style.display = '';
    insp.scrollTop = 0;
  }
  app.on('selection', renderInspector);
  app.refreshInspector = () => renderInspector(app.selection);

  // ---------------------------------------------------------------- bottom: time bar
  const playBtn = h('button', { class: 'icon-btn big', title: 'Pause / resume (Space)', onclick: () => togglePause() });
  const speedBtns = SPEEDS.map((s) => h('button', { class: 'chip', title: s.tip, onclick: () => { clock.setSpeed(s.v); clock.paused = false; syncTime(); } }, s.label));
  const dateEl = h('div', { class: 'date mono' });
  const subEl = h('div', { class: 'date-sub dim mono' });
  const slider = h('input', {
    type: 'range', min: 0, max: 1440, step: 1, class: 'time-slider', title: 'Time of day (UTC)',
    oninput: () => {
      const d = new Date(clock.ms);
      d.setUTCHours(0, 0, 0, 0);
      clock.setDate(d.getTime() + slider.value * 60000);
      syncTime();
    },
  });
  const step = (days) => () => { clock.setDate(clock.ms + days * 86400e3); syncTime(); };
  const nowBtn = h('button', { class: 'chip', title: 'Jump to the present moment', onclick: () => { clock.setNow(); clock.setSpeed(1); clock.paused = false; syncTime(); } }, 'Now');
  const skyEl = h('div', { class: 'sky-info dim' });
  const timeBar = h('div', { class: 'time-bar panel' },
    h('div', { class: 'row' },
      playBtn, h('div', { class: 'chips' }, speedBtns), h('span', { class: 'sep' }),
      h('button', { class: 'chip', title: 'One month back', onclick: step(-30.44) }, '−1 mo'),
      h('button', { class: 'chip', title: 'One day back', onclick: step(-1) }, '−1 d'),
      h('div', { class: 'date-box' }, dateEl, subEl),
      h('button', { class: 'chip', title: 'One day forward', onclick: step(1) }, '+1 d'),
      h('button', { class: 'chip', title: 'One month forward', onclick: step(30.44) }, '+1 mo'),
      nowBtn),
    h('div', { class: 'row' }, h('span', { class: 'dim tiny' }, '00'), slider, h('span', { class: 'dim tiny' }, '24 UTC')),
    skyEl,
    h('div', { class: 'attrib' }, 'Imagery © Esri, Maxar, Earthstar Geographics · Map data © OpenStreetMap contributors · Elevation: Mapzen · Orbits: CelesTrak'));
  root.appendChild(timeBar);

  function togglePause() { clock.paused = !clock.paused; syncTime(); }
  function syncTime() {
    playBtn.replaceChildren(icon(clock.paused ? 'play' : 'pause', 18));
    speedBtns.forEach((b, i) => b.classList.toggle('on', SPEEDS[i].v === clock.speed));
    nowBtn.classList.toggle('on', clock.live && !clock.paused);
  }
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    // while playing at street level Space jumps or pulls the handbrake; the clock keeps running
    if (app.gtaWalk?.active) { if (e.code === 'Space' || e.key === '/') e.preventDefault(); return; }
    if (e.code === 'Space') { e.preventDefault(); togglePause(); }
    if (e.key === '/') { e.preventDefault(); input.focus(); }
    if (e.key === 'Escape') app.setSelection(null);
  });
  syncTime();

  // ---------------------------------------------------------------- bottom left: status
  const status = h('div', { class: 'status panel mono' });
  root.appendChild(status);
  root.appendChild(h('div', { class: 'hint dim' }, 'Drag to move · Scroll to zoom · Right-drag to rotate & tilt · Double-click to dive in'));

  let sliding = false;
  slider.addEventListener('pointerdown', () => { sliding = true; });
  window.addEventListener('pointerup', () => { sliding = false; });

  setInterval(() => {
    const c = controls.cur;
    const d = clock.date;
    dateEl.textContent = `${String(d.getUTCDate()).padStart(2, '0')} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}  ${d.toISOString().slice(11, 19)} UTC`;
    const solar = new Date(clock.ms + (c.lon / 15) * 3600e3);
    subEl.textContent = `Solar time at view centre ${solar.toISOString().slice(11, 16)}`;
    if (!sliding) slider.value = d.getUTCHours() * 60 + d.getUTCMinutes();

    // Sun / Moon as seen from the ground under the view centre
    const up = controls.target.clone().normalize();
    const sunEl = Math.asin(Math.max(-1, Math.min(1, up.dot(app.U.sunDir.value)))) / DEG;
    const moonEl = Math.asin(Math.max(-1, Math.min(1, up.dot(app.U.moonDir.value)))) / DEG;
    const phase = app.sky.moonPhase;
    skyEl.textContent = `Sun ${sunEl >= 0 ? '+' : ''}${sunEl.toFixed(0)}° ${sunEl > 0 ? 'up' : sunEl > -6 ? 'twilight' : 'night'}  ·  Moon ${moonEl >= 0 ? '+' : ''}${moonEl.toFixed(0)}°, ${(phase * 100).toFixed(0)}% lit  ·  ${app.satellites.count ? app.satellites.count.toLocaleString('en-US') + ' satellites tracked' : 'loading satellites…'}`;

    status.textContent = `${Math.abs(c.lat).toFixed(4)}°${c.lat >= 0 ? 'N' : 'S'}  ${Math.abs(c.lon).toFixed(4)}°${c.lon >= 0 ? 'E' : 'W'}   alt ${fmtAlt(app.state.altKm)}   ${app.fps.toFixed(0)} fps   ${app.backend}${app.gpuMs ? ' · GPU ' + app.gpuMs.toFixed(1) + ' ms' : ''}${app.resScale < 0.99 ? ' · res ' + Math.round(app.resScale * 100) + '%' : ''}`;

    if (liveRows) { const rows = liveRows(); rows.forEach(([, v], i) => { if (liveEls[i]) liveEls[i].textContent = String(v); }); }
  }, 200);
}
