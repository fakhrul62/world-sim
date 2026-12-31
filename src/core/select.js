// What is selected, how clicks choose it, and how the camera frames it.
import { distanceForBox } from '../earth/borders.js';
import { fmtNum } from '../ui/dom.js';
import { fmtAlt } from './geo.js';
import { getJSON, nominatim } from '../ui/places.js';

export function setupSelection(app) {
  const { controls, borders, satellites, labels, camera } = app;
  const listeners = new Map();
  app.on = (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); };
  app.emit = (ev, data) => { for (const fn of listeners.get(ev) || []) fn(data); };
  app.selection = null;
  app.selectLevel = 'auto';            // auto | continent | country | region
  app.clickHandlers = [];              // (event) => true when consumed (city tools register here)
  app.hoverHandlers = [];

  const continentSel = (name) => ({ type: 'continent', name, items: borders.continents.get(name) || [] });
  const countrySel = (c) => ({ type: 'country', name: c.name, items: [c] });
  const regionSel = (r) => ({ type: 'region', name: r.name, items: [r] });

  app.describe = (sel) => {
    if (!sel) return null;
    if (sel.type === 'continent') {
      const list = [...sel.items].sort((a, b) => b.pop - a.pop);
      return {
        kicker: 'Continent', title: sel.name,
        rows: [['Countries', list.length], ['Population', fmtNum(list.reduce((s, c) => s + (c.pop || 0), 0))], ['GDP', '$' + fmtNum(list.reduce((s, c) => s + (c.gdp || 0), 0) * 1e6)]],
        lists: [{ title: 'Countries', items: list.slice(0, 60).map((c) => ({ label: c.name, sub: fmtNum(c.pop), onClick: () => app.setSelection(countrySel(c), { fly: true }) })) }],
      };
    }
    if (sel.type === 'country') {
      const c = sel.items[0];
      const cities = labels.cities.filter((x) => x.country === c.long || x.country === c.name).slice(0, 14);
      const regs = borders.regions.get(c.iso3);
      const lists = [];
      if (regs?.length) lists.push({ title: 'Regions', items: regs.map((r) => ({ label: r.name, onClick: () => app.setSelection(regionSel(r), { fly: true }) })) });
      if (cities.length) lists.push({ title: 'Largest cities', items: cities.map((x) => ({ label: x.name, sub: fmtNum(x.pop), onClick: () => app.setSelection({ type: 'city', name: x.name, items: [x] }, { fly: true }) })) });
      return {
        kicker: [c.subregion, c.continent].filter(Boolean).join(' · '), title: c.long || c.name,
        rows: [['Population', fmtNum(c.pop)], ['GDP', '$' + fmtNum((c.gdp || 0) * 1e6)], ['ISO code', c.iso3], ['Regions', regs === null ? 'loading…' : regs ? regs.length : '–']],
        lists,
        crumbs: [{ label: c.continent, onClick: () => app.setSelection(continentSel(c.continent), { fly: true }) }],
      };
    }
    if (sel.type === 'region') {
      const r = sel.items[0];
      const cities = labels.cities.filter((x) => (x.country === r.country.long || x.country === r.country.name) && x.region && r.name.toLowerCase().includes(x.region.toLowerCase().split(' ')[0])).slice(0, 12);
      return {
        kicker: 'Region of ' + r.country.name, title: r.name,
        rows: [['Country', r.country.name], ['Span', `${(r.bbox[2] - r.bbox[0]).toFixed(1)}° × ${(r.bbox[3] - r.bbox[1]).toFixed(1)}°`]],
        lists: cities.length ? [{ title: 'Cities', items: cities.map((x) => ({ label: x.name, sub: fmtNum(x.pop), onClick: () => app.setSelection({ type: 'city', name: x.name, items: [x] }, { fly: true }) })) }] : [],
        crumbs: [
          { label: r.country.continent, onClick: () => app.setSelection(continentSel(r.country.continent), { fly: true }) },
          { label: r.country.name, onClick: () => app.setSelection(countrySel(r.country), { fly: true }) },
        ],
      };
    }
    if (sel.type === 'city') {
      const c = sel.items[0];
      const country = borders.countries.find((x) => x.long === c.country || x.name === c.country);
      return {
        kicker: [c.capital ? 'Capital city' : 'City', c.country].join(' · '), title: c.name,
        rows: [['Population (metro)', fmtNum(c.pop)], ['Region', c.region || '–'], ['Coordinates', `${Math.abs(c.lat).toFixed(3)}°${c.lat >= 0 ? 'N' : 'S'}, ${Math.abs(c.lon).toFixed(3)}°${c.lon >= 0 ? 'E' : 'W'}`]],
        live: () => {
          const solar = new Date(app.clock.ms + (c.lon / 15) * 3600e3);
          return [['Solar time', solar.toISOString().slice(11, 16)]];
        },
        actions: [{ label: 'Enter city simulation', icon: 'bolt', primary: true, onClick: () => app.enterCity?.(c.lat, c.lon) ?? controls.flyTo({ lat: c.lat, lon: c.lon, dist: 2.2, tilt: 0.9 }) }],
        crumbs: country ? [
          { label: country.continent, onClick: () => app.setSelection(continentSel(country.continent), { fly: true }) },
          { label: country.name, onClick: () => app.setSelection(countrySel(country), { fly: true }) },
        ] : [],
      };
    }
    if (sel.type === 'place') {                        // a geocoded neighbourhood, street or address
      const p = sel.items[0];
      const country = borders.countryAt(p.lat, p.lon);
      return {
        kicker: p.kind, title: p.name,
        rows: [['Address', p.address || '–'], ['Coordinates', `${Math.abs(p.lat).toFixed(4)}°${p.lat >= 0 ? 'N' : 'S'}, ${Math.abs(p.lon).toFixed(4)}°${p.lon >= 0 ? 'E' : 'W'}`]],
        actions: [{ label: 'Simulate this area', icon: 'bolt', primary: true, onClick: () => app.enterCity(p.lat, p.lon) }],
        crumbs: country ? [
          { label: country.continent, onClick: () => app.setSelection(continentSel(country.continent), { fly: true }) },
          { label: country.name, onClick: () => app.setSelection(countrySel(country), { fly: true }) },
        ] : [],
      };
    }
    if (sel.type === 'satellite') {
      const i = sel.index;
      const base = satellites.info(i);
      return {
        kicker: base.kind, title: base.name,
        rows: [['NORAD ID', base.id], ['Inclination', base.inc.toFixed(2) + '°'], ['Period', base.periodMin.toFixed(1) + ' min'], ['Perigee / apogee', `${base.perigee.toFixed(0)} / ${base.apogee.toFixed(0)} km`]],
        live: () => {
          const s = satellites.info(i);
          return [['Altitude', fmtAlt(s.altKm)], ['Speed', s.speedKms.toFixed(2) + ' km/s (' + (s.speedKms * 3600).toFixed(0) + ' km/h)']];
        },
        note: `Orbit data: ${satellites.source}. Position computed with SGP4.`,
      };
    }
    return sel.describe ? sel.describe() : null;       // city entities provide their own description
  };

  app.flyToSelection = (sel) => {
    if (!sel) return;
    if (sel.type === 'city') { const c = sel.items[0]; controls.flyTo({ lat: c.lat, lon: c.lon, dist: 14 }); return; }
    if (sel.type === 'place') { const p = sel.items[0]; controls.flyTo({ lat: p.lat, lon: p.lon, dist: 1.4, tilt: 0.75 }); return; }
    if (sel.type === 'satellite') return;
    const b = sel.bbox;
    if (!b) return;
    let lat = (b[1] + b[3]) / 2, lon = (b[0] + b[2]) / 2;
    if (sel.type === 'country' && sel.items[0].label) [lat, lon] = sel.items[0].label;
    if (b[2] - b[0] > 300) lon = sel.items[0].label?.[1] ?? lon;      // boxes that wrap the antimeridian
    controls.flyTo({ lat, lon, dist: distanceForBox(b, camera.fov) });
  };

  app.setSelection = (sel, { fly = false } = {}) => {
    const prev = app.selection;
    if (prev?.type === 'satellite') satellites.select(-1);
    prev?.onDeselect?.();
    app.selection = sel;
    const geo = sel && ['continent', 'country', 'region'].includes(sel.type) ? sel : null;
    borders.setSelection(geo);
    if (sel?.type === 'satellite') satellites.select(sel.index, app.clock.ms);
    if (sel?.type === 'country') {
      const c = sel.items[0];
      if (borders.regions.get(c.iso3) === undefined) {
        borders.loadRegions(c).then(() => { if (app.selection === sel) { borders.refreshRegions(); app.emit('selection', sel); } });
      }
    }
    if (fly) app.flyToSelection(sel);
    app.emit('selection', sel);
    sel?.onSelect?.();
  };

  const geoAt = (lat, lon, forClick) => {
    const c = borders.countryAt(lat, lon);
    if (!c) return null;
    let level = app.selectLevel;
    const alt = app.state.altKm;
    if (level === 'auto') {
      level = alt > 9000 ? 'continent' : 'country';
      const cur = app.selection;
      const curCountry = cur?.type === 'country' ? cur.items[0] : cur?.type === 'region' ? cur.items[0].country : null;
      if (curCountry === c && alt < 3500 && borders.regions.get(c.iso3)) level = 'region';
    }
    if (level === 'continent') return continentSel(c.continent);
    if (level === 'region') {
      const r = borders.regionAt(lat, lon, c.iso3);
      if (r) return regionSel(r);
      if (forClick && borders.regions.get(c.iso3) === undefined) borders.loadRegions(c).then(() => borders.refreshRegions());
    }
    return countrySel(c);
  };

  controls.onClick = (e) => {
    for (const fn of app.clickHandlers) if (fn(e)) return;
    const alt = app.state.altKm;
    const g = controls.pickGround(e.clientX, e.clientY);
    if (alt > 150 && satellites.ready && satellites.visible !== false) {
      // With 15,000+ satellites nearly every click lands near one. Over the planet a click means
      // geography unless it is right on a station; against the black of space it means satellites.
      const rect = app.renderer.domElement.getBoundingClientRect();
      const i = satellites.pick(e.clientX - rect.left, e.clientY - rect.top, camera, rect.width, rect.height, g ? 9 : 12, g ? 'station' : null);
      if (i >= 0) { app.setSelection({ type: 'satellite', name: satellites.meta[i].name, index: i }); return; }
    }
    if (!g || alt < 25) { if (app.selection && !app.selection.sticky) app.setSelection(null); return; }
    app.setSelection(geoAt(g.lat, g.lon, true));
  };

  let lastHover = 0;
  controls.onHover = (e) => {
    const now = performance.now();
    if (now - lastHover < 70) return;
    lastHover = now;
    for (const fn of app.hoverHandlers) if (fn(e)) { borders.setHover(null); return; }
    if (app.state.altKm < 200 || !borders.visible) { borders.setHover(null); return; }
    const g = controls.pickGround(e.clientX, e.clientY);
    const sel = g ? geoAt(g.lat, g.lon, false) : null;
    // keep the same object identity while hovering one thing so geometry is not rebuilt
    if (sel && app._hoverKey === sel.type + sel.name) return;
    app._hoverKey = sel ? sel.type + sel.name : null;
    borders.setHover(sel);
  };

  app.renderer.domElement.addEventListener('dblclick', (e) => {
    if (controls.externalCamera) return;
    const g = controls.pickGround(e.clientX, e.clientY);
    if (!g) return;
    controls.flyTo({ lat: g.lat, lon: g.lon, dist: Math.max(controls.minDist * 4, controls.cur.dist * 0.3), heading: controls.cur.heading, tilt: controls.cur.tilt, duration: 1.1 });
  });

  labels.onPick = (item) => {
    if (item.type === 'city') app.setSelection({ type: 'city', name: item.name, items: [item] }, { fly: true });
    else if (item.type === 'region') app.setSelection(regionSel(item), { fly: true });
    else if (item.polys) app.setSelection(countrySel(item), { fly: true });
    else item.onPick?.();
  };

  app.search = (q) => {
    q = q.trim().toLowerCase();
    if (q.length < 2) return [];
    const out = [];
    for (const [name] of borders.continents) if (name.toLowerCase().startsWith(q)) out.push({ label: name, sub: 'Continent', score: 5, sel: () => continentSel(name) });
    for (const c of borders.countries) {
      const n = c.name.toLowerCase(), l = (c.long || '').toLowerCase();
      if (n.startsWith(q) || l.startsWith(q)) out.push({ label: c.name, sub: 'Country', score: 4, sel: () => countrySel(c) });
      else if (n.includes(q)) out.push({ label: c.name, sub: 'Country', score: 2, sel: () => countrySel(c) });
    }
    let n = 0;
    for (const c of labels.cities) {
      const nm = c.name.toLowerCase();
      const starts = nm.startsWith(q);
      if (!starts && !nm.includes(q)) continue;
      out.push({ label: c.name, sub: c.country, score: (starts ? 3 : 1) + Math.log10(c.pop + 10) / 10, sel: () => ({ type: 'city', name: c.name, items: [c] }) });
      if (++n > 40) break;
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 9);
  };

  // ---- worldwide neighbourhood / street / address search (OpenStreetMap data, no key) ----
  const placeResult = (name, parts, kind, lat, lon) => {
    const address = [...new Set(parts)].filter((x) => x && x !== name).join(', ');
    kind = kind.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
    return { label: name, sub: address, kind, sel: () => ({ type: 'place', name, items: [{ name, address, kind, lat, lon }] }) };
  };
  const searchPhoton = async (q, signal) => {
    // lang=en also matters for ranking: without it "mirpur-1, dhaka" returns only nearby colleges
    const j = await getJSON(`https://photon.komoot.io/api/?limit=6&lang=en&q=${encodeURIComponent(q)}`, signal, 6000);
    return j.features.map(({ properties: p, geometry: { coordinates: [lon, lat] } }) => {
      const street = [p.housenumber, p.street].filter(Boolean).join(' ');
      return placeResult(p.name || street || p.city || q, [street, p.locality, p.district, p.city, p.state, p.country], p.osm_value === 'yes' ? p.osm_key : p.osm_value, lat, lon);
    });
  };
  const searchNominatim = async (q, signal) => {
    const j = await nominatim(`search?format=json&limit=6&q=${encodeURIComponent(q)}`, signal);
    return j.map((r) => {
      const parts = r.display_name.split(', ');
      return placeResult(r.name || parts[0], parts, r.addresstype || r.type, +r.lat, +r.lon);
    });
  };
  /** Same result shape as app.search, from the network. Nominatim is asked only when Photon fails or finds nothing. */
  app.geocode = async (q, signal) => {
    let list = [];
    try { list = await searchPhoton(q, signal); } catch (err) {
      if (signal?.aborted) throw err;
      console.warn('Photon search failed, trying Nominatim', err);
    }
    if (!list.length) list = await searchNominatim(q, signal);
    const seen = new Set();
    return list.filter((r) => { const k = r.label + '|' + r.sub; return !seen.has(k) && seen.add(k); });
  };
}
