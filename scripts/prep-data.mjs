// One-off data preparation: slims Natural Earth files down to what the app needs.
import fs from 'node:fs';

const round = (v) => Math.round(v * 1000) / 1000;

// ---- countries -------------------------------------------------------------
const cj = JSON.parse(fs.readFileSync('public/data/ne_countries_50m.geojson', 'utf8'));
const countries = cj.features.map((f) => {
  const p = f.properties;
  const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
  let w = 180, e = -180, s = 90, n = -90;
  const out = polys.map((poly) => poly.map((ring) => {
    const flat = [];
    for (const [lon, lat] of ring) {
      flat.push(round(lon), round(lat));
      if (lon < w) w = lon; if (lon > e) e = lon; if (lat < s) s = lat; if (lat > n) n = lat;
    }
    return flat;
  }));
  return {
    name: p.NAME, long: p.NAME_LONG, iso2: p.ISO_A2_EH || p.ISO_A2, iso3: p.ADM0_A3,
    continent: p.CONTINENT, subregion: p.SUBREGION, pop: p.POP_EST, gdp: p.GDP_MD,
    label: [round(p.LABEL_Y ?? (s + n) / 2), round(p.LABEL_X ?? (w + e) / 2)],
    bbox: [round(w), round(s), round(e), round(n)], polys: out,
  };
});
fs.writeFileSync('public/data/countries.json', JSON.stringify(countries));

// ---- cities ----------------------------------------------------------------
const pj = JSON.parse(fs.readFileSync('public/data/ne_places.geojson', 'utf8'));
const cities = pj.features.map((f) => {
  const p = f.properties;
  return [p.name, round(p.latitude), round(p.longitude), p.pop_max || 0, p.adm0name, p.adm0cap ? 1 : 0, p.adm1name || ''];
}).sort((a, b) => b[3] - a[3]);
fs.writeFileSync('public/data/cities.json', JSON.stringify(cities));

console.log('countries', countries.length, (fs.statSync('public/data/countries.json').size / 1e6).toFixed(2) + ' MB');
console.log('cities', cities.length, (fs.statSync('public/data/cities.json').size / 1e6).toFixed(2) + ' MB');
console.log('continents', [...new Set(countries.map((c) => c.continent))].join(', '));
