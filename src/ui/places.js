// "Real world" section of the inspector: one click from any simulated thing to the real place
// (street view / satellite / map links), real photos and encyclopedia entries near it, its
// address, and the facts OpenStreetMap has mapped for it.
// Privacy: nothing here talks to a server until the user presses the button that says so.
import { h, icon, registerIcon } from './dom.js';
import { haversine, wrapLon, DEG } from '../core/geo.js';

const MAPILLARY_KEY = 'ws.mapillary';
const WORLD_M = 40075016.686;
const f6 = (v) => (+v).toFixed(6);
const cap = (s) => String(s).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const https = (u) => (typeof u === 'string' && u.startsWith('https://') ? u : null);
const stripHtml = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/\s+/g, ' ').trim();
const fmtDist = (m) => (m == null ? '' : m < 950 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(1)} km`);
const metres = (lat, lon, p) => (Number.isFinite(p.lat) && Number.isFinite(p.lon) ? haversine(lat, lon, p.lat, p.lon) * 1000 : null);
const byDist = (a, b) => (a.dist ?? 1e9) - (b.dist ?? 1e9);

// ---- city-local metres <-> latitude / longitude ----------------------------------------------------
// The patch is laid out from Web-Mercator differences (see city/osm.js); these are the exact inverse,
// so a simulated building maps back to the coordinates of the real one.
const mercY = (lat) => { const s = Math.sin(lat * DEG); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };

export function localToLL(city, x, z) {
  const k = WORLD_M * Math.cos(city.lat * DEG);
  return { lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * (mercY(city.lat) + z / k)))) / DEG, lon: wrapLon(city.lon + (x / k) * 360) };
}

export function llToLocal(city, lat, lon, out = { x: 0, z: 0 }) {
  const k = WORLD_M * Math.cos(city.lat * DEG);
  out.x = (wrapLon(lon - city.lon) / 360) * k;
  out.z = (mercY(Math.max(-85, Math.min(85, lat))) - mercY(city.lat)) * k;
  return out;
}

// ---- network helpers ---------------------------------------------------------------------------------

export async function getJSON(url, signal, timeout = 20000) {
  const ac = new AbortController();
  const stop = () => ac.abort();
  const timer = setTimeout(stop, timeout);
  if (signal) { if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true }); }
  try {
    const res = await fetch(url, { signal: ac.signal, credentials: 'omit' });
    if (!res.ok) { const e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
    return await res.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/** Cached, de-duplicated loader; a request for a new place aborts the one still running for the old place. */
function makeLoader(fetcher) {
  const cache = new Map();
  let live = null;
  return {
    peek: (key) => cache.get(key) || null,
    load(key, ...args) {
      let p = cache.get(key);
      if (p) return p;
      live?.ac.abort();
      const ac = new AbortController();
      const mine = live = { key, ac };
      p = fetcher(...args, ac.signal).finally(() => { if (live === mine) live = null; });
      cache.set(key, p);
      p.catch(() => { if (cache.get(key) === p) cache.delete(key); });
      if (cache.size > 60) cache.delete(cache.keys().next().value);
      return p;
    },
    cancelExcept(key) { if (live && live.key !== key) live.ac.abort(); },
  };
}

// ---- links ---------------------------------------------------------------------------------------

/** Links that open the real place. `scale`: 'point' | 'city' | 'region' | 'country'. */
export function realWorldLinks(lat, lon, scale = 'point') {
  const la = f6(lat), lo = f6(lon);
  const zoom = { point: 19, city: 13, region: 8, country: 6 }[scale] ?? 19;
  const range = { point: 300, city: 25000, region: 400000, country: 2500000 }[scale] ?? 300;
  const near = scale === 'point' || scale === 'city';
  const out = [];
  if (near) out.push({ label: 'Street View', tip: 'Google Street View at this spot (where Google has imagery)', url: `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${la},${lo}` });
  out.push({ label: 'Google Maps (satellite)', tip: 'Google Maps satellite photo of this spot', url: `https://www.google.com/maps/@?api=1&map_action=map&center=${la},${lo}&zoom=${zoom}&basemap=satellite` });
  out.push({ label: 'Google Earth', tip: 'Tilted 3D view in Google Earth', url: `https://earth.google.com/web/@${la},${lo},0a,${range}d,35y,0h,60t,0r` });
  out.push({ label: 'OpenStreetMap', tip: 'The map this simulation is built from', url: `https://www.openstreetmap.org/?mlat=${la}&mlon=${lo}#map=${zoom}/${la}/${lo}` });
  if (near) out.push({ label: 'Mapillary', tip: 'Crowd-sourced street-level photos', url: `https://www.mapillary.com/app/?lat=${la}&lng=${lo}&z=${scale === 'point' ? 17 : 13}` });
  return out;
}

// ---- Nominatim (address lookup, shared with locate.js; search fallback in core/select.js) -----------

let geoChain = Promise.resolve(), geoLast = 0;
/** One Nominatim request. All of them queue here: its usage policy allows one per second for the whole app. */
export function nominatim(pathAndQuery, signal) {
  geoChain = geoChain.catch(() => {}).then(async () => {
    signal?.throwIfAborted();
    const wait = geoLast + 1100 - Date.now();
    if (wait > 0) await sleep(wait);
    signal?.throwIfAborted();
    geoLast = Date.now();
    return getJSON('https://nominatim.openstreetmap.org/' + pathAndQuery + '&accept-language=en', signal);
  });
  return geoChain;
}

const geoCache = new Map();
const geoKey = (lat, lon) => (+lat).toFixed(5) + ',' + (+lon).toFixed(5);

/** Address already looked up for this spot in this session (a promise), or null. Never talks to the network. */
export function knownAddress(lat, lon) { return geoCache.get(geoKey(lat, lon)) || null; }

/**
 * Address of a coordinate from OpenStreetMap's Nominatim service. Call only from an explicit click:
 * it sends the coordinate to nominatim.openstreetmap.org. At most one request per second; cached.
 * @returns {Promise<{ name: string, address: object }>}
 */
export function reverseGeocode(lat, lon) {
  const key = geoKey(lat, lon);
  let p = geoCache.get(key);
  if (p) return p;
  p = nominatim(`reverse?format=jsonv2&lat=${f6(lat)}&lon=${f6(lon)}&zoom=18&addressdetails=1`).then((j) => {
    if (!j || j.error || !j.display_name) throw new Error(j?.error || 'no address here');
    return { name: j.display_name, address: j.address || {} };
  });
  geoCache.set(key, p);
  p.catch(() => { if (geoCache.get(key) === p) geoCache.delete(key); });
  if (geoCache.size > 200) geoCache.delete(geoCache.keys().next().value);
  return p;
}

// ---- Wikimedia Commons photos / Wikipedia articles --------------------------------------------------

async function fetchPhotos(lat, lon, radii, signal) {
  let list = [], radius = radii[0];
  for (const r of radii) {
    radius = r;
    const j = await getJSON('https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*&generator=geosearch&ggsprimary=all&ggsnamespace=6'
      + `&ggsradius=${r}&ggslimit=24&ggscoord=${lat}%7C${lon}&prop=imageinfo%7Ccoordinates&coprimary=all&colimit=50`
      + '&iiprop=url%7Cextmetadata%7Cmime&iiurlwidth=320&iiextmetadatafilter=Artist%7CLicenseShortName', signal);
    list = [];
    for (const p of Object.values(j?.query?.pages || {})) {
      const ii = p.imageinfo?.[0];
      const thumb = https(ii?.thumburl), page = https(ii?.descriptionurl);
      if (!thumb || !page) continue;
      if (ii.mime && (!ii.mime.startsWith('image/') || ii.mime.includes('svg'))) continue;     // no audio, PDFs or drawn maps
      // a file can carry the camera position and the position of its subject: keep the one nearest to the search
      let at = null, bd = Infinity;
      for (const c of p.coordinates || []) {
        const d = metres(lat, lon, c);
        if (d != null && d < bd) { bd = d; at = c; }
      }
      const md = ii.extmetadata || {};
      list.push({
        title: String(p.title || '').replace(/^File:/, '').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/_/g, ' '),
        thumb, page, lat: at?.lat, lon: at?.lon, artist: stripHtml(md.Artist?.value).slice(0, 80), licence: stripHtml(md.LicenseShortName?.value),
      });
    }
    if (list.length >= 6) break;
  }
  return { list, radius };
}

async function fetchArticles(lat, lon, radius, signal) {
  const j = await getJSON('https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&generator=geosearch'
    + `&ggscoord=${lat}%7C${lon}&ggsradius=${radius}&ggslimit=8&prop=extracts%7Cpageimages%7Ccoordinates&exintro=1&explaintext=1&exsentences=2&exlimit=8`
    + '&piprop=thumbnail&pithumbsize=120&pilimit=8&colimit=8', signal);
  const list = [];
  for (const p of Object.values(j?.query?.pages || {})) {
    if (!p.pageid || !p.title) continue;
    const c = p.coordinates?.[0];
    list.push({
      title: p.title, extract: String(p.extract || '').trim().slice(0, 420), thumb: https(p.thumbnail?.source),
      url: `https://en.wikipedia.org/?curid=${p.pageid}`, lat: c?.lat, lon: c?.lon,
    });
  }
  return { list, radius };
}

async function fetchMapillary(lat, lon, token, signal) {
  const dLat = 90 / 110574, dLon = 90 / (111320 * Math.max(0.05, Math.cos(lat * DEG)));
  const bbox = [lon - dLon, lat - dLat, lon + dLon, lat + dLat].map(f6).join(',');
  const j = await getJSON(`https://graph.mapillary.com/images?access_token=${encodeURIComponent(token)}&fields=id,thumb_256_url,thumb_1024_url,captured_at,compass_angle,geometry&bbox=${bbox}&limit=40`, signal);
  const list = [];
  for (const im of j?.data || []) {
    const thumb = https(im.thumb_256_url) || https(im.thumb_1024_url);
    if (!thumb || !im.id) continue;
    const g = im.geometry?.coordinates;
    const t = im.captured_at ? new Date(im.captured_at) : null;
    list.push({
      thumb, page: `https://www.mapillary.com/app/?pKey=${encodeURIComponent(im.id)}`,
      lat: Array.isArray(g) ? g[1] : undefined, lon: Array.isArray(g) ? g[0] : undefined,
      date: t && !Number.isNaN(t.getTime()) ? t.toISOString().slice(0, 10) : '',
    });
  }
  return { list };
}

// ------------------------------------------------------------------------------------------------------

export function setupPlaces(app) {
  registerIcon('photo', '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="m4 17 5-5 4 4 2.5-2.5L20 17.5"/>');
  registerIcon('book', '<path d="M5 4h11a2 2 0 0 1 2 2v14H7.5A2.5 2.5 0 0 1 5 17.5z"/><path d="M5 17.5A2.5 2.5 0 0 1 7.5 15H18"/>');
  registerIcon('pin', '<path d="M12 21s-6.5-6.3-6.5-11a6.5 6.5 0 0 1 13 0c0 4.7-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>');
  registerIcon('ext', '<path d="M14 5h5v5"/><path d="M19 5l-8 8"/><path d="M18 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4"/>');

  const photos = makeLoader(fetchPhotos), articles = makeLoader(fetchArticles), streets = makeLoader(fetchMapillary);
  let current = null;                  // the section now on screen: { sel, fill() }

  const getToken = () => { try { return localStorage.getItem(MAPILLARY_KEY) || ''; } catch { return ''; } };
  const setToken = (v) => { try { if (v) localStorage.setItem(MAPILLARY_KEY, v); else localStorage.removeItem(MAPILLARY_KEY); } catch { /* private mode */ } };

  // ---- where is this selection on the real Earth? -----------------------------------------------
  function locationOf(sel) {
    if (!sel) return null;
    const city = app.city;
    const local = (x, z) => {
      if (!city?.ready || !Number.isFinite(x) || !Number.isFinite(z)) return null;
      const ll = localToLL(city, x, z);
      return Number.isFinite(ll.lat) && Number.isFinite(ll.lon) ? { lat: ll.lat, lon: ll.lon, scale: 'point' } : null;
    };
    const e = sel.entity;
    switch (sel.type) {
      case 'continent': case 'satellite': return null;
      case 'building': return e ? local(e.cx, e.cz) : null;
      case 'road': {
        if (!e || !city?.roads?.pointOnSeg) return null;
        const p = city.roads.pointOnSeg(e, e.len / 2);
        return local(p.x, p.z);
      }
      case 'me': { const me = app.myLocation; return me ? { lat: me.lat, lon: me.lon, scale: 'point', me: true } : null; }
      case 'place': case 'city': { const c = sel.items?.[0]; return c && Number.isFinite(c.lat) && Number.isFinite(c.lon) ? { lat: c.lat, lon: c.lon, scale: 'city' } : null; }
      case 'country': case 'region': {
        const it = sel.items?.[0], b = sel.bbox || it?.bbox;
        let lat, lon;
        if (Array.isArray(it?.label) && Number.isFinite(it.label[0])) [lat, lon] = it.label;
        else if (b && b[2] - b[0] < 300) { lat = (b[1] + b[3]) / 2; lon = (b[0] + b[2]) / 2; }
        return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon, scale: sel.type } : null;
      }
      default:
        if (e && Number.isFinite(e.x) && Number.isFinite(e.z)) return local(e.x, e.z);
        if (Number.isFinite(sel.lat) && Number.isFinite(sel.lon)) return { lat: sel.lat, lon: sel.lon, scale: sel.scale || 'point' };
        return null;
    }
  }
  app.locationOf = locationOf;

  // ---- what OpenStreetMap knows about the selected thing (filled in by city/realdata.js) ---------
  function facts(sel) {
    const rows = [], t = sel.entity?.tags;
    if (!t) return rows;
    if (sel.type === 'building') {
      if (t.localName) rows.push(['Local name', t.localName]);
      if (t.type) rows.push(['Type', cap(t.type)]);
      if (t.use && t.use !== t.type) rows.push(['Use', cap(t.use)]);
      if (t.levels) rows.push(['Floors (mapped)', t.levels]);
      else if (t.height) rows.push(['Height (mapped)', t.height + ' m']);
      if (t.material) rows.push(['Walls', cap(t.material)]);
      if (t.roofShape || t.roofMaterial) rows.push(['Roof', [t.roofShape, t.roofMaterial].filter(Boolean).map(cap).join(', ')]);
      if (t.addr) rows.push(['Address', t.addr]);
      if (t.built) rows.push(['Built', t.built]);
      if (t.operator) rows.push(['Operator', t.operator]);
    } else if (sel.type === 'road') {
      if (t.localName) rows.push(['Local name', t.localName]);
      if (t.highway) rows.push(['Road type', cap(t.highway)]);
      if (t.ref) rows.push(['Route number', t.ref]);
      if (t.surface) rows.push(['Surface', cap(t.surface)]);
      if (t.lanes) rows.push(['Lanes (total)', t.lanes]);
      if (t.maxspeed) rows.push(['Speed limit', t.maxspeed + ' km/h']);
      if (t.lit) rows.push(['Street lighting', t.lit === 'yes' ? 'yes' : t.lit === 'no' ? 'none' : cap(t.lit)]);
      if (t.bridge) rows.push(['Bridge', 'yes']);
      if (t.tunnel) rows.push(['Tunnel', 'yes']);
    }
    return rows;
  }

  // ---- small render helpers --------------------------------------------------------------------------
  const caption = (text) => h('div', { class: 'rw-cap' }, text);
  const fine = (...text) => h('div', { class: 'rw-fine' }, text);
  const out = { target: '_blank', rel: 'noopener noreferrer' };
  const img = (src) => h('img', { loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer', alt: '', src });
  const thumbGrid = (list, tip) => {
    const cells = list.map((p) => h('a', { class: 'rw-ph', href: p.page, ...out, title: tip(p) }, img(p.thumb)));
    if (cells.length <= 9) return [h('div', { class: 'rw-grid' }, cells)];
    const grid = h('div', { class: 'rw-grid' }, cells.slice(0, 9));
    const more = h('button', { class: 'btn', onclick: () => { grid.append(...cells.slice(9)); more.remove(); } }, `Show all ${cells.length}`);
    return [grid, more];
  };
  /** Shows "loading", then the rendered result or a short failure line. */
  const attach = (box, promise, render, failText) => {
    box.replaceChildren(caption('Loading…'));
    promise.then((res) => box.replaceChildren(...render(res))).catch((err) => {
      if (err?.name === 'AbortError') { box.replaceChildren(); return; }
      console.warn('real world lookup failed:', err);
      box.replaceChildren(caption(typeof failText === 'function' ? failText(err) : failText));
    });
  };

  // ---- the section --------------------------------------------------------------------------------------
  function section(sel) {
    current = null;
    const loc = locationOf(sel);
    if (!loc) return null;
    const { lat, lon, scale } = loc;
    const point = scale === 'point', near = point || scale === 'city';
    // photos and articles are asked for a ~100 m grid point: fewer requests, and no exact position leaves the page
    const qLat = +lat.toFixed(3), qLon = +lon.toFixed(3), key = qLat + ',' + qLon + ',' + scale, mKey = geoKey(lat, lon);
    photos.cancelExcept(key); articles.cancelExcept(key); streets.cancelExcept(mKey);
    // results are measured from the true spot, not from the grid point that was searched
    const ranked = (list) => list.map((p) => ({ ...p, dist: metres(lat, lon, p) })).sort(byDist);

    const box = h('div', { class: 'rw' });
    box.append(h('div', { class: 'list-title rw-title' }, h('span', {}, 'Real world'), h('span', { class: 'mono rw-ll', title: 'Latitude, longitude of this spot' }, `${lat.toFixed(5)}, ${lon.toFixed(5)}`)));

    // mapped facts + the patch-wide status of the detail download
    const factsBox = h('div', { class: 'kvs rw-facts' }), statusBox = h('div', { class: 'rw-fine' });
    const fill = () => {
      const rows = facts(sel);
      factsBox.replaceChildren(...rows.map(([k, v]) => h('div', { class: 'kv' }, h('span', { class: 'dim' }, k), h('span', {}, String(v)))));
      factsBox.style.display = rows.length ? '' : 'none';
      const city = app.city;
      const rd = city?.ready && city.group.visible ? city.realdata : null;
      const text = typeof rd?.summary === 'function' ? rd.summary() : '';
      statusBox.replaceChildren(text);
      if (rd?.stats?.state === 'failed' && rd.retry) statusBox.append(' ', h('button', { class: 'rw-link', onclick: () => { rd.retry(); fill(); } }, 'Try again'));
      statusBox.style.display = text ? '' : 'none';
    };
    fill();
    box.append(factsBox);

    box.append(h('div', { class: 'rw-links' }, realWorldLinks(lat, lon, scale).map((l) =>
      h('a', { class: 'btn', href: l.url, ...out, title: l.tip + ' (opens in a new tab)' }, l.label, icon('ext', 11)))));
    if (!near) {
      box.append(h('div', { class: 'rw-links' }, h('a', { class: 'btn', href: 'https://en.wikipedia.org/wiki/Special:Search?search=' + encodeURIComponent(sel.name || ''), ...out }, icon('book', 13), 'Wikipedia: ' + (sel.name || 'search'))));
      box.append(fine('Each link opens the named service in a new tab.'));
      return box;
    }

    // ---- expandable parts: nothing is requested until its button is pressed ----
    const photoBox = h('div', { class: 'rw-box' }), wikiBox = h('div', { class: 'rw-box' }), addrBox = h('div', { class: 'rw-box' }), streetBox = h('div', { class: 'rw-box' });
    const radii = point ? [300, 800, 2000] : [2000, 10000];
    const wikiRadius = point ? 3000 : 10000;

    const renderPhotos = ({ list, radius }) => (list.length
      ? [caption(`${list.length} real photos taken within ${fmtDist(radius)}, nearest first. Click one for its page.`),
        ...thumbGrid(ranked(list), (p) => [p.title, [p.dist != null ? fmtDist(p.dist) + ' away' : '', p.artist, p.licence].filter(Boolean).join(' · ')].filter(Boolean).join('\n'))]
      : [caption(`No photos found here (searched ${fmtDist(radius)} around on Wikimedia Commons).`)]);
    const showPhotos = () => attach(photoBox, photos.load(key, qLat, qLon, radii), renderPhotos, 'Wikimedia Commons could not be reached.');

    const renderArticles = ({ list, radius }) => (list.length
      ? ranked(list).map((a) => h('a', { class: 'rw-art', href: a.url, ...out },
        a.thumb && img(a.thumb),
        h('div', {}, h('b', {}, a.title), a.dist != null && h('span', { class: 'dim tiny' }, '  ' + fmtDist(a.dist)), a.extract && h('p', {}, a.extract))))
      : [caption(`No Wikipedia articles within ${fmtDist(radius)}.`)]);
    const showArticles = () => attach(wikiBox, articles.load(key, qLat, qLon, wikiRadius), renderArticles, 'Wikipedia could not be reached.');

    const renderAddress = (a) => [h('div', { class: 'rw-addr' }, a.name)];
    const showAddress = () => attach(addrBox, reverseGeocode(lat, lon), renderAddress, (err) => 'Address lookup failed (' + (err?.message || 'network') + ').');

    const renderStreets = ({ list }) => (list.length
      ? [caption('Street-level photos within about 90 m (Mapillary), nearest first.'), ...thumbGrid(ranked(list).slice(0, 12), (p) => [p.dist != null ? fmtDist(p.dist) + ' away' : '', p.date].filter(Boolean).join(' · '))]
      : [caption('No Mapillary street-level photos within about 90 m of this spot.')]);
    const showStreets = () => attach(streetBox, streets.load(mKey, lat, lon, getToken()), renderStreets,
      (err) => (err?.status === 401 || err?.status === 403 || err?.status === 400 ? 'Mapillary did not accept the token. Remove it and paste a valid client token.' : 'Mapillary could not be reached.'));

    const more = h('div', { class: 'rw-links' });
    more.append(h('button', { class: 'btn', title: 'Searches Wikimedia Commons for photos taken around this spot', onclick: showPhotos }, icon('photo', 13), 'Show real photos nearby'));
    more.append(h('button', { class: 'btn', title: 'Searches English Wikipedia for articles about places around this spot', onclick: showArticles }, icon('book', 13), 'Nearby on Wikipedia'));
    // the "my location" panel has its own, clearly labelled address action
    const canAddr = point && !loc.me;
    if (canAddr) more.append(h('button', { class: 'btn', title: "Sends these coordinates to OpenStreetMap's Nominatim service", onclick: showAddress }, icon('pin', 13), 'Look up address'));
    if (canAddr && app.setMyLocation) {
      more.append(h('button', { class: 'btn', title: 'Mark this spot as where you are. It is remembered in this browser only.', onclick: () => app.setMyLocation(lat, lon, { src: 'picked' }) }, icon('locate', 13), 'I am here'));
    }
    box.append(more);
    if (canAddr) box.append(fine("“Look up address” sends these coordinates to OpenStreetMap's Nominatim service."));
    box.append(addrBox, photoBox, wikiBox);

    // ---- Mapillary street-level photos (needs the user's own free token) ----
    if (point) {
      const mapRow = h('div', { class: 'rw-box' });
      const drawMapillary = () => {
        streetBox.replaceChildren();
        if (getToken()) {
          mapRow.replaceChildren(h('div', { class: 'rw-links' },
            h('button', { class: 'btn', title: 'Sends this position to Mapillary together with your token', onclick: showStreets }, icon('photo', 13), 'Street-level photos (Mapillary)'),
            h('button', { class: 'rw-link', title: 'Forget the Mapillary token stored in this browser', onclick: () => { setToken(''); drawMapillary(); } }, 'remove token')));
          if (streets.peek(mKey)) showStreets();
          return;
        }
        const save = () => { const v = input.value.trim(); if (v) { setToken(v); drawMapillary(); } };
        const quiet = (e) => e.stopPropagation();          // typing must not trigger the app's keyboard shortcuts
        const input = h('input', { class: 'rw-input', type: 'password', placeholder: 'Mapillary client token (MLY|…)', autocomplete: 'off', onkeydown: (e) => { quiet(e); if (e.key === 'Enter') save(); }, onkeyup: quiet });
        const form = h('div', { class: 'rw-box', style: { display: 'none' } },
          h('div', { class: 'row' }, input, h('button', { class: 'btn', onclick: save }, 'Save')),
          fine('Register an application on that page and copy its client token. It is stored in this browser only and sent only to Mapillary.'));
        mapRow.replaceChildren(
          h('div', { class: 'rw-links' }, h('button', { class: 'btn', onclick: () => { const open = form.style.display === 'none'; form.style.display = open ? '' : 'none'; if (open) input.focus(); } }, icon('plus', 13), 'Add Mapillary token')),
          fine('Street-level photos inside this panel need a free Mapillary token (free account at mapillary.com/dashboard/developers).'), form);
      };
      drawMapillary();
      box.append(mapRow, streetBox);
    }

    // results already fetched for this place come back without a click (and without a request)
    if (photos.peek(key)) showPhotos();
    if (articles.peek(key)) showArticles();
    if (canAddr && knownAddress(lat, lon)) showAddress();

    box.append(statusBox, fine(
      (loc.me ? 'Each button sends this position to the service it names, and only when you press it. ' : 'Nothing is sent anywhere until you press a button; each one contacts only the service it names. ')
      + 'Photos: Wikimedia Commons contributors (individual licences on each page). Articles: Wikipedia, CC BY-SA. Addresses: © OpenStreetMap contributors.'));
    current = { sel, fill };
    return box;
  }
  app.inspectorExtras.push((sel) => section(sel));

  // facts and the status line arrive later than the selection: refresh them in place
  const refresh = () => { if (current && app.selection === current.sel) current.fill(); };
  app.on('cityEnter', (city) => { city.on?.('realdata', refresh); city.on?.('realdataState', refresh); refresh(); });
  app.on('cityLeave', () => setTimeout(refresh, 0));

  // ---- "Real world here": the same section for the centre of the view ----------------------------------
  const spotSel = (lat, lon, scale) => ({
    type: 'spot', name: 'View centre', sticky: true, lat, lon, scale,
    describe: () => {
      const country = app.borders?.countryAt?.(lat, lon);
      return {
        kicker: 'Centre of the view', title: 'This spot',
        rows: [
          ['Latitude', `${Math.abs(lat).toFixed(5)}°${lat >= 0 ? 'N' : 'S'}`], ['Longitude', `${Math.abs(lon).toFixed(5)}°${lon >= 0 ? 'E' : 'W'}`],
          ['Country', country ? country.name : '–'],
        ],
        actions: [{ label: 'Fly back here', icon: 'target', onClick: () => app.controls.flyTo({ lat, lon, dist: Math.min(app.controls.cur.dist, 1.2), tilt: app.controls.cur.tilt, heading: app.controls.cur.heading }) }],
      };
    },
  });
  /** Opens the inspector with the Real world section for any coordinate. */
  app.realWorldAt = (lat, lon, scale = 'point') => app.setSelection(spotSel(lat, lon, scale));

  const root = document.getElementById('ui');
  if (!root) return;
  const hereBtn = h('button', {
    class: 'rw-here panel', title: 'Street view, satellite, real photos and facts for the spot in the middle of the screen',
    onclick: () => { const c = app.controls.cur; app.realWorldAt(c.lat, wrapLon(c.lon), app.state.altKm < 12 ? 'point' : 'city'); },
  }, icon('photo', 14), h('span', {}, 'Real world here'));
  root.appendChild(hereBtn);
  // sits just right of the status line (which changes width with its text)
  const status = root.querySelector('.status');
  const place = () => {
    hereBtn.style.display = app.state.altKm < 150 ? '' : 'none';
    const r = status?.getBoundingClientRect();
    hereBtn.style.left = (r && r.width > 0 ? Math.ceil((r.right + 6) / 8) * 8 : 12) + 'px';
  };
  place();
  setInterval(place, 500);
}
