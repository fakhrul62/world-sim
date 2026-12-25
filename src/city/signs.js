// Shop signs, landmark boards, street-name plates and advertising hoardings.
// The names are the real ones from OpenStreetMap. Every sign is painted once into a canvas
// atlas; the signs near the view centre are written into one merged quad mesh per atlas page,
// which is refilled only when the view centre moves to another cell or a sign changes.
import * as THREE from 'three/webgpu';
import { texture, uv, attribute } from 'three/tsl';
import { weatherDim, wuvLocal } from './lib/surface.js';

const CELL = 48;                       // spatial grid (m)
const FLOOR_H = 3.1;
const ATLAS_W = 2048, GUT = 3, RESERVE = 24;
const K_FASCIA = 0, K_TOP = 1, K_ROOF = 2, K_BOARD = 3, K_PLATE = 4;
const FONT = '"Noto Sans Bengali", "Nirmala UI", "Segoe UI", "Hind Siliguri", Arial, sans-serif';

// fascia = shop signs kept, drawn = signs sent to the GPU, pages = atlas page heights (px)
const TIERS = {
  low: { fascia: 400, drawn: 300, radius: 200, boards: 30, plates: 150, pages: [1024] },
  medium: { fascia: 900, drawn: 500, radius: 250, boards: 60, plates: 300, pages: [2048, 1024] },
  high: { fascia: 1500, drawn: 750, radius: 300, boards: 90, plates: 450, pages: [2048, 2048] },
  ultra: { fascia: 2500, drawn: 1000, radius: 360, boards: 120, plates: 600, pages: [2048, 2048, 2048] },
};

function rnd(x, z, k = 0) {
  const s = Math.sin(x * 12.9898 + z * 78.233 + k * 37.719) * 43758.5453;
  return s - Math.floor(s);
}
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const pick = (arr, r) => arr[Math.min(arr.length - 1, Math.floor(r * arr.length))];

/** Three stable numbers from a name, so every branch of a chain wears the same colours. */
function nameSeeds(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  const a = (h >>> 0) / 4294967296;
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  const b = (h >>> 0) / 4294967296;
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return [a, b, (h >>> 0) / 4294967296];
}

// ---- what kind of place is it ----------------------------------------------------------------

const KEY_CAT = {};
const def = (cat, keys) => { for (const k of keys.split(' ')) KEY_CAT[k] = cat; };
def('worship', 'place_of_worship muslim christian hindu buddhist sikh jewish shinto taoist jain');
def('medical', 'hospital clinic doctors dentist veterinary nursing_home');
def('pharmacy', 'pharmacy chemist');
def('bank', 'bank atm bureau_de_change money_transfer money_lender');
def('school', 'school college university kindergarten library language_school music_school driving_school');
def('food', 'restaurant fast_food cafe food_court bar pub biergarten ice_cream bakery confectionery pastry beer deli');
def('mobile', 'mobile_phone electronics computer telecommunication hifi appliance camera photo video_games');
def('fashion', 'clothes clothing_store shoes boutique tailor fashion bag jewelry fabric watches cosmetics beauty hairdresser perfumery');
def('hotel', 'hotel guest_house hostel motel lodging');
def('gov', 'police fire_station post_office post townhall town_hall courthouse embassy government public_building community_centre');
def('mall', 'mall department_store marketplace');
def('grocery', 'supermarket convenience grocery greengrocer butcher seafood general');
def('fuel', 'fuel charging_station');
def('bus', 'bus bus_stop bus_station');
def('station', 'railway station halt tram_stop subway');
def('show', 'cinema theatre arts_centre museum art_gallery stadium sports_centre attraction');

const SKIP = new Set(('park pitch playground garden cemetery grave_yard golf golf_course campsite camp_site harbor marina entrance parking '
  + 'bicycle_parking toilets bench waste_basket recycling drinking_water gate bollard lift_gate cycle_barrier sally_port stile toll_booth '
  + 'swimming_pool swimming tree shelter picnic_site viewpoint information dog_park aerialway ferry_terminal fountain').split(' '));

const NAME_RX = [
  ['worship', /\b(masjid|mosjid|mosque|jame|eidgah|mandir|temple|church|cathedral|chapel|pagoda|vihara|gurdwara|synagogue|shrine|mazar)\b/i],
  ['medical', /\b(hospital|clinic|diagnostic|medical|health|dental|eye care|nursing)\b/i],
  ['pharmacy', /(pharma|drug ?(store|house)|medicine|chemist)/i],
  ['bank', /\b(bank|atm|finance|insurance|bkash|credit union)\b/i],
  ['school', /\b(school|college|university|academy|madrasa|madrasha|madrasah|institute|coaching|kindergarten|library)\b/i],
  ['food', /\b(restaurant|kabab|kebab|biryani|biriyani|pizza|burger|cafe|coffee|kitchen|food|foods|sweets|mishti|bakery|tea|chicken|grill|diner|bistro|dhaba)\b/i],
  ['mobile', /\b(telecom|mobile|phone|electronics|computer|digital|tech|customer care|service cent(er|re))\b/i],
  ['fashion', /\b(fashion|tailors?|boutique|shoes?|garments?|saree|sharee|jewell?ers?|salon|parlou?r|beauty)\b/i],
  ['hotel', /\b(hotel|guest house|inn|resort|residential)\b/i],
  ['mall', /\b(mall|plaza|shopping (complex|cent(er|re))|market|city cent(er|re))\b/i],
  ['grocery', /\b(bazar|bazaar|store|stores|mart|super ?shop|departmental)\b/i],
  ['fuel', /\b(filling station|petrol|cng|fuel)\b/i],
];

const LABEL = {
  atm: 'ATM BOOTH', bank: 'BANK', pharmacy: 'PHARMACY', chemist: 'CHEMIST', hospital: 'HOSPITAL', clinic: 'CLINIC',
  doctors: 'DOCTORS CHAMBER', dentist: 'DENTAL CARE', veterinary: 'VETERINARY', restaurant: 'RESTAURANT', fast_food: 'FAST FOOD',
  cafe: 'CAFE', bakery: 'BAKERY', confectionery: 'SWEETS', ice_cream: 'ICE CREAM', mobile_phone: 'MOBILE & ACCESSORIES',
  electronics: 'ELECTRONICS', computer: 'COMPUTERS', clothes: 'FASHION', clothing_store: 'FASHION', shoes: 'SHOES', tailor: 'TAILORS',
  jewelry: 'JEWELLERS', hairdresser: 'SALON', beauty: 'BEAUTY PARLOUR', supermarket: 'SUPER SHOP', convenience: 'GENERAL STORE',
  grocery: 'GROCERY', school: 'SCHOOL', college: 'COLLEGE', university: 'UNIVERSITY', kindergarten: 'KINDERGARTEN', library: 'LIBRARY',
  hotel: 'HOTEL', guest_house: 'GUEST HOUSE', lodging: 'HOTEL', police: 'POLICE', post_office: 'POST OFFICE', post: 'POST OFFICE',
  fuel: 'FILLING STATION', mall: 'SHOPPING MALL', department_store: 'DEPARTMENT STORE', marketplace: 'MARKET', cinema: 'CINEMA',
  fire_station: 'FIRE SERVICE', townhall: 'CITY OFFICE', town_hall: 'CITY OFFICE',
};
const CAT_LABEL = { bank: 'BANK', pharmacy: 'PHARMACY', medical: 'HEALTH CARE', food: 'RESTAURANT', mobile: 'ELECTRONICS', fashion: 'FASHION', hotel: 'HOTEL', grocery: 'STORE', fuel: 'FILLING STATION' };
const DULL = new Set(['', 'yes', 'shop', 'retail', 'office', 'commercial', 'building']);
const ICON = new Set(['bank', 'pharmacy', 'medical', 'mobile', 'worship']);

function classify(p, name) {
  const sub = String(p.sub || '').toLowerCase(), cls = String(p.cls || '').toLowerCase();
  if (SKIP.has(cls) || SKIP.has(sub)) return null;
  let cat = KEY_CAT[sub] || KEY_CAT[cls] || null;
  if (!cat) for (const [k, rx] of NAME_RX) if (rx.test(name)) { cat = k; break; }
  cat = cat || 'shop';
  let variant = '';
  if (cat === 'worship') {
    variant = /muslim|christian|hindu|buddhist/.test(sub) ? sub
      : /masjid|mosjid|mosque|jame|eidgah|mazar/i.test(name) ? 'muslim'
        : /mandir|temple/i.test(name) ? 'hindu' : /church|cathedral|chapel/i.test(name) ? 'christian' : /pagoda|vihara/i.test(name) ? 'buddhist' : '';
  }
  let label = cat === 'worship' ? null : LABEL[sub] || LABEL[cls] || (!DULL.has(sub) && sub.length < 20 ? sub.replace(/_/g, ' ').toUpperCase() : CAT_LABEL[cat] || null);
  if (label && name.toLowerCase().includes(label.split(' ')[0].toLowerCase())) label = null;   // "ABC Pharmacy" needs no second line
  const important = cat === 'mall' || cat === 'station' || cat === 'show'
    || (cat === 'medical' && (sub === 'hospital' || /hospital|medical college/i.test(name)))
    || (cat === 'school' && (sub === 'college' || sub === 'university' || /college|university|institute/i.test(name)))
    || (cat === 'hotel' && (sub === 'hotel' || /hotel/i.test(name)))
    || (cat === 'gov' && /police|townhall|town_hall|courthouse/.test(sub + cls));
  return { cat, label, important, variant };
}

// ---- painting --------------------------------------------------------------------------------

const PAL = {
  bank: [['#0b4ea2', '#ffffff', '#f2b705'], ['#0a7a4b', '#ffffff', '#e8d44d'], ['#7a1020', '#ffffff', '#d8b24a'], ['#123a6b', '#ffffff', '#39b54a'], ['#f4f6f8', '#0b4ea2', '#d81e2a'], ['#00695c', '#ffffff', '#ff8f00']],
  food: [['#c8102e', '#ffd23f', '#ffffff'], ['#f59e0b', '#7a1206', '#ffffff'], ['#e2580d', '#ffffff', '#ffd23f'], ['#6b1d0f', '#ffcf5c', '#ffffff'], ['#fff3d6', '#c8102e', '#f59e0b'], ['#1f7a3a', '#fff59d', '#ffffff'], ['#111111', '#ff9f1c', '#e71d36']],
  mobile: [['#e2136e', '#ffffff', '#3d0a2a'], ['#00a651', '#ffffff', '#0b3d2e'], ['#ee1c25', '#ffffff', '#1a1a1a'], ['#0072bc', '#ffffff', '#f7941d'], ['#f7941d', '#1a1a1a', '#ffffff'], ['#6f2c91', '#ffffff', '#fdd835']],
  fashion: [['#111111', '#f5f5f5', '#c9a227'], ['#f7f4ee', '#1b1b1b', '#b0122a'], ['#3b0d3f', '#f3d9a4', '#f3d9a4'], ['#0e2a47', '#ffffff', '#e0b24f'], ['#7d0a1e', '#ffe8c2', '#ffe8c2'], ['#e9e2d0', '#5a3b1c', '#5a3b1c']],
  school: [['#f3efdc', '#14315e', '#14315e'], ['#e6f0e2', '#1c4a25', '#1c4a25'], ['#fdf6c9', '#5a1010', '#5a1010'], ['#e9eef5', '#0d2b57', '#b71c1c'], ['#14315e', '#ffffff', '#ffd54f']],
  gov: [['#1f3f7a', '#ffffff', '#ffffff'], ['#0b5d3b', '#ffffff', '#f4d35e'], ['#b71c1c', '#fff8e1', '#ffd54f'], ['#263238', '#ffffff', '#90caf9']],
  hotel: [['#5a0f1e', '#e7c873', '#e7c873'], ['#1b2a4a', '#e7c873', '#e7c873'], ['#2b2b2b', '#f1d58a', '#b8893b'], ['#f6efe0', '#5a0f1e', '#b8893b']],
  grocery: [['#2e7d32', '#ffffff', '#ffeb3b'], ['#ef6c00', '#ffffff', '#1b5e20'], ['#d32f2f', '#ffffff', '#ffeb3b'], ['#fdd835', '#1b5e20', '#d32f2f'], ['#00838f', '#ffffff', '#ffca28']],
  fuel: [['#d32f2f', '#ffffff', '#fdd835'], ['#1b5e20', '#ffffff', '#fdd835'], ['#0d47a1', '#ffffff', '#ff6f00']],
  shop: [['#d81b60', '#ffffff', '#ffd600'], ['#1e88e5', '#ffffff', '#ffeb3b'], ['#fdd835', '#b71c1c', '#1a237e'], ['#00897b', '#ffffff', '#ffca28'],
    ['#e53935', '#ffffff', '#fff176'], ['#6a1b9a', '#ffeb3b', '#ff80ab'], ['#fb8c00', '#1a237e', '#ffffff'], ['#43a047', '#ffffff', '#ffee58'],
    ['#3949ab', '#ffeb3b', '#ef5350'], ['#f4511e', '#ffffff', '#263238'], ['#00acc1', '#ffffff', '#f06292'], ['#fafafa', '#d32f2f', '#1565c0'],
    ['#212121', '#ffeb3b', '#e53935'], ['#c0ca33', '#1b5e20', '#d84315']],
  top: [['#16233a', '#ffffff', '#8fb3ff'], ['#f5f5f2', '#b71c1c', '#b71c1c'], ['#7a0c1c', '#ffffff', '#ffd54f'], ['#0b5d3b', '#ffffff', '#f4d35e'], ['#202020', '#ffd54f', '#ffd54f'], ['#0d47a1', '#ffffff', '#ffffff']],
};

// invented adverts: [colour, colour 2, text, accent, headline, second line, picture]
const ADS = [
  ['#e53935', '#b71c1c', '#ffffff', '#ffeb3b', 'MEGA SALE', 'UP TO 50% OFF', 'burst'],
  ['#1565c0', '#0d47a1', '#ffffff', '#ffca28', 'FAST INTERNET', 'UNLIMITED DATA PACKS', 'bars'],
  ['#2e7d32', '#1b5e20', '#ffffff', '#fff59d', 'FRESH EVERY DAY', 'PURE MILK & DAIRY', 'drop'],
  ['#f9a825', '#ef6c00', '#263238', '#ffffff', 'DREAM HOME', 'FLATS - BOOKING OPEN', 'towers'],
  ['#6a1b9a', '#4a148c', '#ffffff', '#ff80ab', 'NEW COLLECTION', 'FESTIVE SEASON OFFERS', 'circle'],
  ['#eceff1', '#cfd8dc', '#b71c1c', '#263238', 'STRONG CEMENT', 'BUILD FOR GENERATIONS', 'towers'],
  ['#00838f', '#006064', '#ffffff', '#ffd54f', 'FLY SMART', 'DAILY FLIGHTS - BOOK NOW', 'circle'],
  ['#212121', '#000000', '#ffeb3b', '#ffffff', 'ADMISSION OPEN', 'SCHOOL & COLLEGE', 'bars'],
  ['#d84315', '#bf360c', '#ffffff', '#ffe082', 'TASTE THE SPICE', 'FAMILY RESTAURANT', 'circle'],
  ['#3949ab', '#283593', '#ffffff', '#80deea', 'SAVE MORE', 'OPEN AN ACCOUNT TODAY', 'bars'],
  ['#ffffff', '#e8f5e9', '#2e7d32', '#ef6c00', 'COOL DRINKS', 'ICE COLD REFRESHMENT', 'drop'],
  ['#ad1457', '#880e4f', '#ffffff', '#ffeb3b', 'SMART PHONES', 'EASY INSTALMENTS', 'burst'],
  ['#455a64', '#263238', '#ffffff', '#ffab40', 'TO LET', 'ADVERTISE HERE', 'none'],
  ['#0277bd', '#01579b', '#ffffff', '#fff176', 'SAFE WATER', 'A PURIFIER FOR EVERY HOME', 'drop'],
  ['#ef6c00', '#e65100', '#ffffff', '#263238', 'RIDE EASY', 'MOTORBIKES - 0% DOWN', 'circle'],
  ['#1b5e20', '#33691e', '#ffeb3b', '#ffffff', 'GARDEN TEA', 'FRESH FROM THE HILLS', 'burst'],
];

const fontOf = (px, weight = 700, italic = false) => `${italic ? 'italic ' : ''}${weight} ${Math.max(4, px).toFixed(1)}px ${FONT}`;

/** Dark or light ink, whichever reads on the given #rrggbb. */
function ink(hex) {
  const n = parseInt(hex.slice(1), 16);
  return ((n >> 16) & 255) * 0.3 + ((n >> 8) & 255) * 0.59 + (n & 255) * 0.11 > 150 ? '#151515' : '#ffffff';
}

function splitMid(t) {
  const mid = t.length / 2;
  let best = -1;
  for (let i = t.indexOf(' '); i >= 0; i = t.indexOf(' ', i + 1)) if (best < 0 || Math.abs(i - mid) < Math.abs(best - mid)) best = i;
  return best > 0 ? [t.slice(0, best), t.slice(best + 1)] : null;
}

/** Shrink (down to minK) and then cut a line so that it fits `avail` px. Leaves g.font set. */
function fit(g, text, avail, px, weight, italic, minK) {
  g.font = fontOf(px, weight, italic);
  const tw = g.measureText(text).width;
  if (tw <= avail) return { text, px };
  const k = avail / tw;
  if (k >= minK) return { text, px: px * k };
  const keep = Math.max(3, Math.floor((text.length * k) / minK) - 1);
  return { text: text.slice(0, keep).trimEnd() + '…', px: px * minK };
}

/** The name (one or two lines) plus an optional small second line, inside x0..x1. */
function drawName(g, s, x0, x1, y, h, col, o = {}) {
  const weight = o.weight || 700, italic = !!o.italic, left = o.align === 'left';
  const avail = Math.max(10, x1 - x0 - h * 0.3);
  const cx = left ? x0 + h * 0.15 : (x0 + x1) / 2;
  const name = o.upper ? s.name.toUpperCase() : s.name;
  const sub = o.sub === undefined ? s.label : o.sub;
  g.textAlign = left ? 'left' : 'center';
  g.textBaseline = 'middle';
  g.fillStyle = col;
  if (o.spacing && 'letterSpacing' in g) g.letterSpacing = o.spacing.toFixed(1) + 'px';
  const px = h * (sub ? 0.46 : 0.56);
  g.font = fontOf(px, weight, italic);
  const two = g.measureText(name).width > avail * 1.45 ? splitMid(name) : null;
  if (two) {
    const a = fit(g, two[0], avail, h * 0.37, weight, italic, 0.6), b = fit(g, two[1], avail, h * 0.37, weight, italic, 0.6);
    g.font = fontOf(Math.min(a.px, b.px), weight, italic);
    g.fillText(a.text, cx, y + h * 0.3);
    g.fillText(b.text, cx, y + h * 0.71);
    return;
  }
  const a = fit(g, name, avail, px, weight, italic, 0.5);
  g.font = fontOf(a.px, weight, italic);
  g.fillText(a.text, cx, y + h * (sub ? 0.4 : 0.53));
  if (sub) {
    if ('letterSpacing' in g) g.letterSpacing = '0px';
    g.font = fontOf(h * 0.2, 600);
    g.globalAlpha = 0.88;
    g.fillText(sub, cx, y + h * 0.81, avail);
    g.globalAlpha = 1;
  }
}

function plus(g, x, y, size, col) {
  g.fillStyle = col;
  g.fillRect(x + size * 0.33, y, size * 0.34, size);
  g.fillRect(x, y + size * 0.33, size, size * 0.34);
}

function disc(g, x, y, r, col) { g.fillStyle = col; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); }

function frame(g, x, y, w, h, inset, lw, col) {
  g.strokeStyle = col; g.lineWidth = lw;
  g.strokeRect(x + inset + lw / 2, y + inset + lw / 2, w - 2 * inset - lw, h - 2 * inset - lw);
}

// Each painter fills its cell and returns the main colour (used for the debris of a torn sign).
const PAINT = {
  bank(g, s, x, y, w, h) {
    const c = pick(PAL.bank, s.r[0]), icon = w > h * 2.8;
    g.fillStyle = c[0]; g.fillRect(x, y, w, h);
    g.fillStyle = c[2]; g.fillRect(x, y + h * 0.85, w, h * 0.15);
    if (icon) {                                     // plain nested-square emblem
      const e = h * 0.5, ex = x + h * 0.18, ey = y + h * 0.17;
      g.fillStyle = c[1]; g.fillRect(ex, ey, e, e);
      g.fillStyle = c[0]; g.fillRect(ex + e * 0.2, ey + e * 0.2, e * 0.6, e * 0.6);
      g.fillStyle = c[2]; g.fillRect(ex + e * 0.38, ey + e * 0.38, e * 0.24, e * 0.24);
    }
    drawName(g, s, x + (icon ? h * 0.78 : 0), x + w, y, h * 0.85, c[1], { upper: s.r[1] < 0.5 });
    return c[0];
  },
  pharmacy(g, s, x, y, w, h) {
    const inv = s.r[0] < 0.4, green = pick(['#0a8f3c', '#087f5b', '#1b9e3e'], s.r[1]), icon = w > h * 2.4;
    g.fillStyle = inv ? green : '#f3f7f1'; g.fillRect(x, y, w, h);
    if (!inv) frame(g, x, y, w, h, 0, Math.max(1.5, h * 0.07), green);
    if (icon) plus(g, x + h * 0.22, y + h * 0.22, h * 0.56, inv ? '#ffffff' : green);
    drawName(g, s, x + (icon ? h * 0.9 : 0), x + w, y, h, inv ? '#ffffff' : green);
    return inv ? green : '#f3f7f1';
  },
  medical(g, s, x, y, w, h) {
    const tc = pick(['#0d47a1', '#c62828', '#00695c'], s.r[0]), icon = w > h * 2.4;
    g.fillStyle = '#f6f7f5'; g.fillRect(x, y, w, h);
    g.fillStyle = '#d7191c'; g.fillRect(x, y + h * 0.9, w, h * 0.1);
    if (icon) plus(g, x + h * 0.2, y + h * 0.16, h * 0.58, '#d7191c');
    drawName(g, s, x + (icon ? h * 0.9 : 0), x + w, y, h * 0.9, tc, { upper: s.r[1] < 0.4 });
    return '#f6f7f5';
  },
  food(g, s, x, y, w, h) {
    const c = pick(PAL.food, s.r[0]), icon = w > h * 3.4;
    g.fillStyle = c[0]; g.fillRect(x, y, w, h);
    frame(g, x, y, w, h, h * 0.07, Math.max(1, h * 0.04), c[2]);
    if (icon) { disc(g, x + h * 0.56, y + h * 0.5, h * 0.27, c[1]); disc(g, x + h * 0.56, y + h * 0.5, h * 0.16, c[0]); }
    drawName(g, s, x + (icon ? h * 0.85 : h * 0.1), x + w - h * 0.1, y, h, c[1], { italic: s.r[1] < 0.6, weight: 800 });
    return c[0];
  },
  mobile(g, s, x, y, w, h) {
    const c = pick(PAL.mobile, s.r[0]), icon = w > h * 2.8;
    g.fillStyle = c[0]; g.fillRect(x, y, w, h);
    if (icon) {                                     // signal bars on a darker tab
      g.fillStyle = c[2]; g.fillRect(x, y, h * 0.95, h);
      g.fillStyle = ink(c[2]);
      for (let k = 0; k < 4; k++) g.fillRect(x + h * (0.18 + k * 0.16), y + h * (0.72 - k * 0.14), h * 0.1, h * (0.1 + k * 0.14));
    }
    g.fillStyle = c[2]; g.fillRect(x, y, w, h * 0.07);
    drawName(g, s, x + (icon ? h * 0.95 : 0), x + w, y, h, c[1], { weight: 800 });
    return c[0];
  },
  fashion(g, s, x, y, w, h) {
    const c = pick(PAL.fashion, s.r[0]);
    g.fillStyle = c[0]; g.fillRect(x, y, w, h);
    g.fillStyle = c[2]; g.fillRect(x + w * 0.2, y + h * 0.9, w * 0.6, Math.max(1, h * 0.03));
    drawName(g, s, x, x + w, y, h * 0.94, c[1], { weight: 500, upper: true, spacing: h * 0.05 });
    return c[0];
  },
  school(g, s, x, y, w, h) {
    const c = pick(PAL.school, s.r[0]);
    g.fillStyle = c[0]; g.fillRect(x, y, w, h);
    frame(g, x, y, w, h, h * 0.05, Math.max(1, h * 0.05), c[2]);
    drawName(g, s, x + h * 0.1, x + w - h * 0.1, y, h, c[1]);
    return c[0];
  },
  worship(g, s, x, y, w, h) {
    const v = s.variant, icon = w > h * 2.6;
    const c = v === 'muslim' ? ['#0f5132', '#f1d27a'] : v === 'hindu' ? ['#c2410c', '#fff7d6'] : v === 'christian' ? ['#f4f1ea', '#243b6b']
      : v === 'buddhist' ? ['#7a4a12', '#f6d98a'] : ['#d9d4c7', '#2f2f2f'];
    g.fillStyle = c[0]; g.fillRect(x, y, w, h);
    frame(g, x, y, w, h, h * 0.06, Math.max(1, h * 0.03), c[1]);
    if (icon) {
      const ix = x + h * 0.55, iy = y + h * 0.5;
      if (v === 'muslim') { disc(g, ix, iy, h * 0.24, c[1]); disc(g, ix + h * 0.09, iy - h * 0.03, h * 0.2, c[0]); }
      else if (v === 'christian') { g.fillStyle = c[1]; g.fillRect(ix - h * 0.04, y + h * 0.2, h * 0.08, h * 0.6); g.fillRect(ix - h * 0.16, y + h * 0.36, h * 0.32, h * 0.08); }
      else { g.fillStyle = c[1]; g.beginPath(); g.moveTo(ix, y + h * 0.22); g.lineTo(ix + h * 0.2, iy); g.lineTo(ix, y + h * 0.78); g.lineTo(ix - h * 0.2, iy); g.closePath(); g.fill(); }
    }
    drawName(g, s, x + (icon ? h * 0.85 : 0), x + w, y, h, c[1], { sub: null });
    return c[0];
  },
  gov(g, s, x, y, w, h) {
    const c = pick(PAL.gov, s.r[0]);
    g.fillStyle = c[0]; g.fillRect(x, y, w, h);
    g.fillStyle = c[2]; g.fillRect(x, y + h * 0.06, w, Math.max(1, h * 0.04)); g.fillRect(x, y + h * 0.9, w, Math.max(1, h * 0.04));
    drawName(g, s, x, x + w, y, h, c[1], { upper: true });
    return c[0];
  },
  hotel(g, s, x, y, w, h) {
    const c = pick(PAL.hotel, s.r[0]);
    g.fillStyle = c[0]; g.fillRect(x, y, w, h);
    frame(g, x, y, w, h, h * 0.08, Math.max(1, h * 0.03), c[2]);
    drawName(g, s, x + h * 0.12, x + w - h * 0.12, y, h, c[1], { weight: 600, spacing: h * 0.03 });
    return c[0];
  },
  grocery(g, s, x, y, w, h) {
    const c = pick(PAL.grocery, s.r[0]), icon = w > h * 3.2;
    g.fillStyle = c[0]; g.fillRect(x, y, w, h);
    g.fillStyle = c[2]; g.fillRect(x, y, w, h * 0.1);
    if (icon) { disc(g, x + h * 0.55, y + h * 0.55, h * 0.3, c[2]); disc(g, x + h * 0.55, y + h * 0.55, h * 0.12, c[0]); }
    drawName(g, s, x + (icon ? h * 0.9 : 0), x + w, y + h * 0.08, h * 0.92, c[1], { weight: 800 });
    return c[0];
  },
  fuel(g, s, x, y, w, h) {
    const c = pick(PAL.fuel, s.r[0]);
    g.fillStyle = c[0]; g.fillRect(x, y, w, h);
    g.fillStyle = c[2]; g.fillRect(x, y + h * 0.8, w, h * 0.2);
    drawName(g, s, x, x + w, y, h * 0.8, c[1], { weight: 800, upper: true, sub: null });
    return c[0];
  },
  shop(g, s, x, y, w, h) {
    const c = pick(PAL.shop, s.r[0]), lay = Math.min(3, Math.floor(s.r[1] * 4));
    g.fillStyle = c[0]; g.fillRect(x, y, w, h);
    if (lay === 0) {                                // the trade written on a stripe along the bottom
      g.fillStyle = c[2]; g.fillRect(x, y + h * 0.72, w, h * 0.28);
      drawName(g, s, x, x + w, y, h * 0.74, c[1], { sub: null, weight: 800 });
      if (s.label) {
        g.font = fontOf(h * 0.19, 700); g.fillStyle = ink(c[2]); g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(s.label, x + w / 2, y + h * 0.87, w - h * 0.3);
      }
    } else if (lay === 1) {                         // coloured tab at the left end
      g.fillStyle = c[2]; g.fillRect(x, y, h * 0.45, h);
      g.fillStyle = c[1]; g.fillRect(x + h * 0.45, y, h * 0.07, h);
      drawName(g, s, x + h * 0.52, x + w, y, h, c[1], { weight: 800 });
    } else if (lay === 2) {                         // painted frame
      frame(g, x, y, w, h, h * 0.04, Math.max(1.5, h * 0.09), c[2]);
      drawName(g, s, x + h * 0.14, x + w - h * 0.14, y, h, c[1], { weight: 800, italic: s.r[2] < 0.3 });
    } else {                                        // slanted block at the right end
      g.fillStyle = c[2];
      g.beginPath(); g.moveTo(x + w, y); g.lineTo(x + w - h * 1.2, y); g.lineTo(x + w - h * 0.6, y + h); g.lineTo(x + w, y + h); g.closePath(); g.fill();
      drawName(g, s, x, x + w - h * 0.85, y, h, c[1], { weight: 800 });
    }
    return c[0];
  },
  top(g, s, x, y, w, h) {
    const med = s.cat === 'medical';
    const c = med ? ['#f6f7f5', '#b71c1c', '#b71c1c'] : s.cat === 'hotel' ? pick(PAL.hotel, s.r[0]) : pick(PAL.top, s.r[0]);
    g.fillStyle = c[0]; g.fillRect(x, y, w, h);
    frame(g, x, y, w, h, h * 0.05, Math.max(1, h * 0.035), c[2]);
    const icon = med && w > h * 3;
    if (icon) plus(g, x + h * 0.22, y + h * 0.2, h * 0.6, '#d7191c');
    drawName(g, s, x + (icon ? h * 0.9 : h * 0.1), x + w - h * 0.1, y, h, c[1], { weight: 800, upper: true, sub: null });
    return c[0];
  },
  street(g, s, x, y, w, h) {
    const bg = s.r[0] < 0.5 ? '#0b6b3a' : '#0d47a1';
    g.fillStyle = bg; g.fillRect(x, y, w, h);
    frame(g, x, y, w, h, h * 0.07, Math.max(1, h * 0.06), '#ffffff');
    drawName(g, s, x + h * 0.1, x + w - h * 0.1, y, h, '#ffffff', { sub: null });
    return bg;
  },
  bus(g, s, x, y, w, h) {
    const blue = s.r[0] < 0.5, bg = blue ? '#1558b0' : '#f9c80e', fg = blue ? '#ffffff' : '#151515';
    g.fillStyle = bg; g.fillRect(x, y, w, h);
    // bus pictogram: a box on two wheels
    g.fillStyle = fg; g.fillRect(x + h * 0.14, y + h * 0.26, h * 0.62, h * 0.4);
    g.fillStyle = bg; g.fillRect(x + h * 0.2, y + h * 0.32, h * 0.5, h * 0.14);
    disc(g, x + h * 0.28, y + h * 0.7, h * 0.07, fg); disc(g, x + h * 0.62, y + h * 0.7, h * 0.07, fg);
    drawName(g, s, x + h * 0.85, x + w, y, h, fg, { sub: null });
    return bg;
  },
};
PAINT.station = PAINT.gov; PAINT.mall = PAINT.grocery; PAINT.show = PAINT.shop;

function paintAd(g, i, x, y, w, h) {
  const [c1, c2, fg, acc, head, sub, shape] = ADS[i % ADS.length];
  const gr = g.createLinearGradient(x, y, x + w, y + h);
  gr.addColorStop(0, c1); gr.addColorStop(1, c2);
  g.fillStyle = gr; g.fillRect(x, y, w, h);
  g.fillStyle = acc;
  g.beginPath(); g.moveTo(x + w * 0.7, y); g.lineTo(x + w, y); g.lineTo(x + w, y + h); g.lineTo(x + w * 0.6, y + h); g.closePath(); g.fill();
  const px = x + w * 0.83, py = y + h * 0.5, pr = h * 0.3, dark = ink(acc) === '#ffffff' ? '#ffffff' : c2 === '#000000' ? '#212121' : c2;
  g.fillStyle = dark;
  if (shape === 'burst') {
    g.beginPath();
    for (let k = 0; k < 24; k++) { const a = (k / 24) * Math.PI * 2, r = k % 2 ? pr * 0.68 : pr; g.lineTo(px + Math.cos(a) * r, py + Math.sin(a) * r); }
    g.closePath(); g.fill();
    disc(g, px, py, pr * 0.42, acc);
  } else if (shape === 'bars') {
    for (let k = 0; k < 4; k++) g.fillRect(px - pr + k * pr * 0.52, py + pr - pr * (0.5 + k * 0.5), pr * 0.36, pr * (0.5 + k * 0.5));
  } else if (shape === 'drop') {
    g.beginPath(); g.moveTo(px, py - pr * 1.1); g.lineTo(px + pr * 0.62, py + pr * 0.1); g.arc(px, py + pr * 0.3, pr * 0.66, -0.3, Math.PI + 0.3); g.closePath(); g.fill();
  } else if (shape === 'towers') {
    g.fillRect(px - pr * 0.95, py - pr * 0.2, pr * 0.55, pr * 1.2); g.fillRect(px - pr * 0.3, py - pr, pr * 0.6, pr * 2); g.fillRect(px + pr * 0.4, py - pr * 0.55, pr * 0.55, pr * 1.55);
  } else if (shape === 'circle') {
    disc(g, px, py, pr, dark); disc(g, px, py, pr * 0.68, acc); disc(g, px, py, pr * 0.36, dark);
  }
  g.fillStyle = fg; g.textAlign = 'left'; g.textBaseline = 'middle';
  g.font = fontOf(h * 0.25, 800); g.fillText(head, x + w * 0.05, y + h * 0.3, w * 0.52);
  g.font = fontOf(h * 0.11, 600); g.fillText(sub, x + w * 0.05, y + h * 0.54, w * 0.52);
  g.fillStyle = acc; g.fillRect(x + w * 0.05, y + h * 0.7, w * 0.42, h * 0.17);
  g.fillStyle = ink(acc); g.font = fontOf(h * 0.115, 700);
  g.fillText('CALL 555-01' + String(10 + ((i * 37) % 90)), x + w * 0.07, y + h * 0.79, w * 0.38);   // 555-01xx is a reserved fictional range
  return c1;
}

/** Tileable grime (multiplied over a finished atlas page). */
function grimeCanvas() {
  const S = 128, c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d'), img = g.createImageData(S, S), d = img.data;
  for (let i = 0; i < S * S; i++) {
    const v = 222 + Math.random() * 33;
    d[i * 4] = v; d[i * 4 + 1] = v - 3; d[i * 4 + 2] = v - 8; d[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  for (let k = 0; k < 46; k++) {                    // rain streaks and blotches
    g.fillStyle = `rgba(70,58,44,${(0.05 + Math.random() * 0.1).toFixed(3)})`;
    if (k % 3) g.fillRect(Math.random() * S, Math.random() * S, 1 + Math.random() * 1.5, 10 + Math.random() * 40);
    else { g.beginPath(); g.arc(Math.random() * S, Math.random() * S, 3 + Math.random() * 9, 0, 6.283); g.fill(); }
  }
  return c;
}

// basis of the sign being written: P = O + R a + U b + N c (R = viewer's right, N = out of the face)
let _ox = 0, _oy = 0, _oz = 0, _rx = 1, _rz = 0, _ux = 0, _uy = 1, _uz = 0, _nx = 0, _ny = 0, _nz = 1;
function setBasis(ox, oy, oz, nx, nz, tilt) {
  _ox = ox; _oy = oy; _oz = oz; _rx = nz; _rz = -nx;
  if (tilt) {
    const c = Math.cos(tilt), s = Math.sin(tilt);
    _ux = nx * s; _uy = c; _uz = nz * s; _nx = nx * c; _ny = -s; _nz = nz * c;
  } else { _ux = 0; _uy = 1; _uz = 0; _nx = nx; _ny = 0; _nz = nz; }
}

function dirFrom(n, sg, out) {
  const p = sg.pts, m = p.length;
  let dx, dz;
  if (sg.a === n) { dx = p[2] - p[0]; dz = p[3] - p[1]; } else { dx = p[m - 4] - p[m - 2]; dz = p[m - 3] - p[m - 1]; }
  const l = Math.hypot(dx, dz) || 1;
  out.x = dx / l; out.z = dz / l;
  return out;
}

function free(iv, c, w) {
  for (const v of iv) if (Math.abs(c - v[0]) < (w + v[1]) / 2 + 0.3) return false;
  return true;
}

export class Signs {
  constructor(city) {
    this.city = city;
    this.tier = city.app?.quality?.tier || 'medium';
    this.cfg = TIERS[this.tier] || TIERS.medium;
    this.stats = { signs: 0, billboards: 0, plates: 0, lost: 0, drawn: 0 };
    this.list = [];                    // every sign record
    this.grid = new Map();             // small signs by cell
    this.far = [];                     // hoardings and landmark boards (drawn from further away)
    this.byBuilding = new Map();
    this.pages = [];
    this.drawn = [];
    this.dirty = true;
    this._kx = 1e9; this._kz = 1e9; this._kr = -1; this._kf = -1;
    this._acc = 0; this._sfxT = 0; this._dead = false;
    this.maxQuads = 0;
    this.atlasScale = 1;
    this._landmarks = 0;
    this._P = { x: 0, z: 0, dx: 1, dz: 0 };

    try { this._build(); } catch (e) {
      // signs are decoration: never let them stop a city from loading
      console.error('signs: build failed', e);
      for (const pg of this.pages) if (pg.mesh) city.group.remove(pg.mesh);
      this.pages.length = 0;
    }
    this._edgeCache = this._cells = this._twc = this._mg = this._reserve = this._topped = null;

    const mine = (d) => (d && d.building ? this.byBuilding.get(d.building) : null);
    city.on?.('power', (d) => { if (!this._dead && mine(d)) this.dirty = true; });
    city.on?.('height', (d) => { if (!this._dead && mine(d)) this.dirty = true; });
    city.on?.('damage', (d) => {
      const l = this._dead ? null : mine(d);
      if (!l) return;
      const b = d.building, dead = d.state === 'destroyed' || b.state === 'destroyed';
      for (const s of l) if (!s.lost && (dead || (b.damage || 0) >= s.thresh)) this._lose(s, !dead || Math.random() < 0.3);
    });
    city.on?.('collapse', (d) => {
      const l = this._dead ? null : mine(d);
      if (l) for (const s of l) if (!s.lost) this._lose(s, Math.random() < 0.25);
    });
    city.on?.('repair', (d) => { if (!this._dead && d && d.building) this.restore(d.building); });
    city.on?.('reset', () => { if (!this._dead) this.restoreAll(); });
  }

  // ---- construction ---------------------------------------------------------------------------

  _build() {
    const city = this.city, cfg = this.cfg;
    this._edgeCache = new Map(); this._cells = new Map(); this._twc = new Map(); this._reserve = new Map(); this._topped = new Set();
    const mc = document.createElement('canvas');
    mc.width = mc.height = 8;
    this._mg = mc.getContext('2d');
    this._mg.font = fontOf(20, 700);

    // named places worth a sign, strongest first inside each block so the patch is covered evenly
    const seen = new Set(), cands = [];
    for (const p of city.osm?.pois || []) {
      if (!p || !p.name) continue;
      let name = String(p.name).replace(/\s+/g, ' ').trim();
      if (name.length < 2 || !city.inside(p.x, p.z, 4)) continue;
      if (name.length > 48) name = name.slice(0, 46).trimEnd() + '…';
      const info = classify(p, name);
      if (!info) continue;
      const key = name + '|' + Math.round(p.x / 12) + '|' + Math.round(p.z / 12);
      if (seen.has(key)) continue;
      seen.add(key);
      cands.push({ p, name, info, cls: p.cls || null, sub: p.sub || null, r: nameSeeds(name), pri: (info.important ? 2 : info.cat !== 'shop' ? 1 : 0) + rnd(p.x, p.z, 9) });
    }
    const buckets = new Map();
    for (const c of cands) {
      const k = Math.floor(c.p.x / 120) * 8192 + Math.floor(c.p.z / 120);
      let b = buckets.get(k);
      if (!b) buckets.set(k, b = []);
      b.push(c);
    }
    const bl = [...buckets.values()];
    for (const b of bl) b.sort((u, v) => v.pri - u.pri);
    let placed = 0;
    for (let round = 0, any = true; any && placed < cfg.fascia; round++) {
      any = false;
      for (const b of bl) {
        if (round >= b.length) continue;
        any = true;
        if (placed >= cfg.fascia) break;
        const c = b[round];
        if (c.info.cat === 'bus' ? this._placeStop(c) : city.buildings?.at ? this._placeOnBuilding(c) : false) placed++;
      }
    }

    this._placePlates();
    this._placeBoards();
    this._buildAtlas();

    // keep the signs that got a place in the atlas
    const kept = [];
    for (const s of this.list) {
      const c = s.cell;
      if (!c || c.page < 0) continue;
      s.page = c.page;
      s.color = new THREE.Color(c.col);
      kept.push(s);
      if (s.kind === K_FASCIA || s.kind === K_PLATE) {
        const k = Math.floor(s.x / CELL) * 8192 + Math.floor(s.z / CELL);
        let cell = this.grid.get(k);
        if (!cell) this.grid.set(k, cell = []);
        cell.push(s);
      } else this.far.push(s);
      if (s.building) {
        let l = this.byBuilding.get(s.building);
        if (!l) this.byBuilding.set(s.building, l = []);
        l.push(s);
      }
      if (s.kind === K_PLATE) this.stats.plates++; else if (s.ad) this.stats.billboards++; else this.stats.signs++;
    }
    this.list = kept;
    if (!kept.length) { this.pages.length = 0; return; }
    this.maxQuads = Math.min(16000, cfg.drawn * 6 + this.far.length * 10 + 16);
    for (const pg of this.pages) this._makePage(pg);
  }

  _tw(name) {
    let w = this._twc.get(name);
    if (w === undefined) { w = this._mg.measureText(name).width; this._twc.set(name, w); }
    return w;
  }

  _sign(kind, c, b, x, z, nx, nz, w, h) {
    const q = rnd(x, z, 5), cat = c.info.cat;
    const s = {
      kind, name: c.name, cls: c.cls, sub: c.sub, cat, label: c.info.label, variant: c.info.variant, building: b,
      x, y: 0, z, nx, nz, w, h, depth: 0.12, yRel: 0, px: x, py: 0, pz: z, a0: 0, b0: 0, pole: false, poleH: 0,
      lost: false, tilt: 0, pw: true, thresh: 0.15 + q * 0.5, weak: 0.6 + rnd(x, z, 6) * 0.9, q, r: c.r, ad: false,
      // painted boards are unlit; a few shops are closed at night
      glow: cat === 'school' || cat === 'worship' || cat === 'gov' ? 0.12 : q < 0.8 ? 1 : 0.3,
      cell: null, cell2: null, page: -1, color: null,
    };
    this.list.push(s);
    return s;
  }

  _cell(key, w0, h0, paint, s) {
    let c = this._cells.get(key);
    if (!c) {
      c = { w0, h0, w: 0, h: 0, x: 0, y: 0, page: -1, paint, s, ad: -1, col: '#888888', u0: 0, v0: 0, u1: 0, v1: 0 };
      this._cells.set(key, c);
    }
    return c;
  }

  /** Wall edges of a footprint with their outward normals (same winding rule as the wall builder). */
  _edges(b) {
    let es = this._edgeCache.get(b);
    if (es) return es;
    es = [];
    const rg = b.ring, m = rg.length >> 1;
    let a2 = 0;
    for (let i = 0, j = m - 1; i < m; j = i++) a2 += rg[j * 2] * rg[i * 2 + 1] - rg[i * 2] * rg[j * 2 + 1];
    const flip = !(a2 < 0);
    for (let i = 0; i < m; i++) {
      const j = (i + 1) % m;
      const ax = rg[i * 2], az = rg[i * 2 + 1], ex = rg[j * 2] - ax, ez = rg[j * 2 + 1] - az, len = Math.hypot(ex, ez);
      if (!(len >= 1.8)) continue;
      const dx = ex / len, dz = ez / len;
      es.push({ ax, az, dx, dz, len, nx: flip ? dz : -dz, nz: flip ? -dx : dx, blocked: null, used: [] });
    }
    this._edgeCache.set(b, es);
    return es;
  }

  _nearestBuilding(x, z) {
    const l = this.city.buildings.near?.(x, z, 60);
    if (!l) return null;
    let best = null, bd = 25;
    for (const b of l) {
      const rg = b.ring;
      if (!rg || rg.length < 6 || x < b.minX - bd || x > b.maxX + bd || z < b.minZ - bd || z > b.maxZ + bd) continue;
      for (let i = 0, j = rg.length - 2; i < rg.length; j = i, i += 2) {
        const ax = rg[j], az = rg[j + 1], dx = rg[i] - ax, dz = rg[i + 1] - az, L2 = dx * dx + dz * dz || 1;
        const t = clamp(((x - ax) * dx + (z - az) * dz) / L2, 0, 1);
        const d = Math.hypot(x - ax - dx * t, z - az - dz * t);
        if (d < bd) { bd = d; best = b; }
      }
    }
    return best;
  }

  /** A free stretch of wall for a sign w wide, on the shop floor or stacked on the floors above. */
  _slot(b, e, t0, w, h, gy) {
    const lo = w / 2 + 0.25, hi = e.len - w / 2 - 0.25;
    if (hi < lo || b.top - gy < 2.6) return null;
    const tc = clamp(t0, lo, hi);
    const roof = b.top - (this._reserve.get(b) || 0);
    for (let L = 0; L < 6; L++) {
      let y = gy + 3.5 + L * FLOOR_H;
      if (L === 0) y = Math.min(y, b.top - 0.3);     // on a single storey the board stands a little proud of the roof line
      else if (y + h / 2 > roof - 0.2) break;
      const iv = e.used[L] || (e.used[L] = []);
      let best = NaN, bd = 6;
      if (free(iv, tc, w)) best = tc;
      else for (const v of iv) for (let sg = -1; sg <= 1; sg += 2) {
        const c = v[0] + sg * ((v[1] + w) / 2 + 0.35);
        if (c < lo || c > hi || !free(iv, c, w)) continue;
        const d = Math.abs(c - tc);
        if (d < bd) { bd = d; best = c; }
      }
      if (best === best) { iv.push([best, w]); return { t: best, y }; }
    }
    return null;
  }

  _placeOnBuilding(c) {
    const city = this.city, B = city.buildings, p = c.p, name = c.name, info = c.info;
    let b = B.at(p.x, p.z);
    const inside = !!b;
    if (!b) b = this._nearestBuilding(p.x, p.z);
    if (!b || b.state === 'destroyed' || !b.ring || b.ring.length < 6 || !(b.top > b.base)) return false;
    const edges = this._edges(b);
    const road = city.roads?.nearest?.(p.x, p.z, 60) || null;
    const cand = [];
    for (const e of edges) {
      const t = clamp((p.x - e.ax) * e.dx + (p.z - e.az) * e.dz, 0, e.len);
      const qx = e.ax + e.dx * t, qz = e.az + e.dz * t;
      const dE = Math.hypot(p.x - qx, p.z - qz);
      let facing, dR = 0;
      if (road) { const vx = road.x - qx, vz = road.z - qz; dR = Math.hypot(vx, vz) || 1; facing = (vx * e.nx + vz * e.nz) / dR; }
      else facing = inside ? 0.3 : ((p.x - qx) * e.nx + (p.z - qz) * e.nz) / (dE || 1);
      if (facing < -0.1) continue;
      // a wall shared with the neighbour cannot carry a sign
      if (e.blocked === null) e.blocked = !!B.at(e.ax + e.dx * e.len * 0.5 + e.nx, e.az + e.dz * e.len * 0.5 + e.nz);
      if (e.blocked) continue;
      cand.push({ e, t, score: facing * 12 - dE * 0.5 - dR * 0.15 + Math.min(e.len, 8) * 0.4 });
    }
    if (!cand.length) return false;
    cand.sort((u, v) => v.score - u.score);
    const gy = b.base + 0.4, tw = this._tw(name);

    // landmarks also carry their name large near the top of the wall, or on a frame on a low roof
    if (info.important && this._landmarks < this.cfg.fascia * 0.1 && !this._topped.has(b)) {
      const e = cand[0].e;
      const h = clamp(1.3 + (b.top - gy) * 0.035, 1.5, 2.6);
      const w = Math.min(16, e.len - 1, h * (tw * 0.03 + 0.9));
      if (w >= 4) {
        const tall = b.top - gy >= 9.5, off = tall ? 0.15 : -0.4;
        const wx = e.ax + e.dx * e.len * 0.5, wz = e.az + e.dz * e.len * 0.5;
        const s = this._sign(tall ? K_TOP : K_ROOF, c, b, wx + e.nx * off, wz + e.nz * off, e.nx, e.nz, w, h);
        if (tall) { s.yRel = -(0.5 + h / 2); s.depth = 0.15; s.y = b.top + s.yRel; this._reserve.set(b, h + 0.9); }
        else { s.b0 = 0.9; s.y = b.top + 0.9 + h / 2; }
        s.thresh = 0.1 + s.q * 0.25;
        s.glow = 1;
        const w0 = Math.round(w * 26), h0 = Math.round(h * 26);
        s.cell = this._cell(`T|${info.cat}|${name}|${w0}|${h0}`, w0, h0, 'top', s);
        this._topped.add(b);
        this._landmarks++;
      }
    }

    const icon = ICON.has(info.cat) ? 0.8 : 0;
    for (let k = 0; k < cand.length && k < 3; k++) {
      const e = cand[k].e;
      let h = c.r[2] < 0.3 ? 0.9 : c.r[2] < 0.75 ? 1.1 : 1.3;
      let w = clamp(h * (tw * 0.026 + 0.55 + icon), 3, 8);
      if (w > e.len - 0.5) w = e.len - 0.5;
      if (w < 1.6) continue;
      if (w < 2.6) h = 0.9;
      const slot = this._slot(b, e, cand[k].t, w, h, gy);
      if (!slot) continue;
      const wx = e.ax + e.dx * slot.t, wz = e.az + e.dz * slot.t;
      if (B.at(wx + e.nx * 0.4, wz + e.nz * 0.4) || B.at(wx + e.nx * 0.9, wz + e.nz * 0.9)) continue;
      const s = this._sign(K_FASCIA, c, b, wx + e.nx * 0.12, wz + e.nz * 0.12, e.nx, e.nz, w, h);
      s.y = slot.y;
      const w0 = Math.round(w * 36), h0 = Math.round(h * 36);
      s.cell = this._cell(`F|${info.cat}|${info.variant}|${name}|${info.label}|${w0}|${h0}`, w0, h0, info.cat, s);
      return true;
    }
    return false;
  }

  /** A name plate on a pole: street names at junctions, flags at bus stops. Lies along (dx, dz). */
  _plate(name, cat, px, py, pz, dx, dz, w, h, b0, pole, poleH, tone) {
    const c = { name, cls: cat, sub: null, info: { cat, label: null, variant: '' }, r: [tone, 0, 0] };
    const a0 = 0.1;
    const s = this._sign(K_PLATE, c, null, px + dx * (a0 + w / 2), pz + dz * (a0 + w / 2), -dz, dx, w, h);
    s.px = px; s.py = py; s.pz = pz; s.a0 = a0; s.b0 = b0; s.pole = pole; s.poleH = poleH;
    s.y = py + b0 + h / 2; s.glow = 0;
    const w0 = Math.round(w * 56), h0 = Math.round(h * 56);
    s.cell = this._cell(`P|${cat}|${name}|${w0}|${h0}`, w0, h0, cat, s);
    return s;
  }

  _placeStop(c) {
    const city = this.city, roads = city.roads, p = c.p;
    const nr = roads?.nearest?.(p.x, p.z, 30);
    if (!nr || !roads.pointOnSeg) return false;
    const P = roads.pointOnSeg(nr.seg, nr.s, this._P);
    const sg = nr.side >= 0 ? 1 : -1;
    const ox = -P.dz * sg, oz = P.dx * sg;           // from the road towards the stop
    const off = nr.seg.width / 2 + 1.1;
    const px = nr.x + ox * off, pz = nr.z + oz * off;
    if (!city.inside(px, pz, 4) || city.buildings?.at?.(px, pz)) return false;
    const w = clamp(0.6 * (this._tw(c.name) * 0.03 + 1.3), 1.4, 3.2);
    this._plate(c.name, 'bus', px, city.heightAt(px, pz), pz, ox, oz, w, 0.6, 2.3, true, 3.0, c.r[0]);
    return true;
  }

  _placePlates() {
    const city = this.city, roads = city.roads, B = city.buildings, cap = this.cfg.plates;
    if (!roads?.nodes || !cap) return;
    const tone = rnd(city.lat || 0, city.lon || 0, 3);
    const list = [];
    for (const n of roads.nodes) {
      const segs = n.segs;
      if (!segs || segs.length < 3 || !city.inside(n.x, n.z, 15)) continue;
      let top = null, score = 0;
      for (const sg of segs) { score += sg.rank; if (sg.name && sg.rank >= 2 && (!top || sg.rank > top.rank)) top = sg; }
      if (top) list.push({ n, top, score: top.rank * 10 + score });
    }
    list.sort((u, v) => v.score - u.score);
    const taken = new Set(), d1 = { x: 0, z: 0 }, d2 = { x: 0, z: 0 };
    let count = 0;
    for (const { n, top } of list) {
      if (count >= cap) break;
      const k = Math.floor(n.x / 50) * 8192 + Math.floor(n.z / 50);
      if (taken.has(k)) continue;
      dirFrom(n, top, d1);
      let other = null, bc = 0.4, ox = 0, oz = 0;
      for (const sg of n.segs) {
        if (sg === top) continue;
        dirFrom(n, sg, d2);
        const cr = Math.abs(d1.x * d2.z - d1.z * d2.x);
        if (cr < 0.4) continue;
        const sc = cr + (sg.name && sg.name !== top.name ? 0.3 : 0);
        if (sc > bc) { bc = sc; other = sg; ox = d2.x; oz = d2.z; }
      }
      if (!other) continue;
      // the kerb corner between the two roads (any quadrant that is not inside a building)
      const a = other.width / 2 + 1.3, b = top.width / 2 + 1.3;
      let px = 0, pz = 0, s1 = 1, s2 = 1, ok = false;
      for (let q = 0; q < 4 && !ok; q++) {
        s1 = q & 1 ? -1 : 1; s2 = q & 2 ? -1 : 1;
        px = n.x + d1.x * a * s1 + ox * b * s2; pz = n.z + d1.z * a * s1 + oz * b * s2;
        ok = city.inside(px, pz, 3) && !B?.at?.(px, pz);
      }
      if (!ok) continue;
      taken.add(k);
      const py = city.heightAt(px, pz);
      const wOf = (nm) => clamp(0.5 * (this._tw(nm) * 0.034 + 0.7), 1.5, 4.2);
      this._plate(top.name, 'street', px, py, pz, d1.x * s1, d1.z * s1, wOf(top.name), 0.5, 3.05, true, 3.65, tone);
      count++;
      if (other.name && other.name !== top.name && count < cap) {
        this._plate(other.name, 'street', px, py, pz, ox * s2, oz * s2, wOf(other.name), 0.5, 2.48, false, 0, tone);
        count++;
      }
    }
  }

  _placeBoards() {
    const city = this.city, roads = city.roads, cap = this.cfg.boards;
    if (!roads?.segs || !roads.pointOnSeg || !cap) return;
    let segs = roads.segs.filter((s) => s.car && s.rank >= 4 && s.len > 30);
    let total = 0;
    for (const s of segs) total += s.len;
    let gap0 = 150, gapR = 150;
    if (total < 500) { segs = roads.segs.filter((s) => s.car && s.rank >= 3 && s.len > 30); gap0 = 220; gapR = 180; }   // no main road here: a few along the next best
    const P = this._P, placed = [];
    let next = 50, i = 0;
    for (const sg of segs) {
      let s = next;
      while (s < sg.len) {
        if (placed.length >= cap) return;
        roads.pointOnSeg(sg, s, P);
        const r1 = rnd(P.x, P.z, 11), r2 = rnd(P.x, P.z, 12), r3 = rnd(P.x, P.z, 13);
        s += gap0 + r1 * gapR;
        if (!this._board(sg, P, i % 2 ? 1 : -1, r2, r3, placed)) this._board(sg, P, i % 2 ? -1 : 1, r2, r3, placed);
        i++;
      }
      next = s - sg.len;
    }
  }

  _board(sg, P, side, r2, r3, placed) {
    const city = this.city, B = city.buildings, roads = city.roads;
    const tx = -P.dz * side, tz = P.dx * side;       // from the road towards the site
    const off = sg.width / 2 + 6.5;
    const x = P.x + tx * off, z = P.z + tz * off;
    if (!city.inside(x, z, 20)) return false;
    for (const o of placed) if (Math.abs(o.x - x) + Math.abs(o.z - z) < 120) return false;
    const n = placed.length;
    const c = { name: ADS[n % ADS.length][4], cls: 'billboard', sub: null, info: { cat: 'ad', label: null, variant: '' }, r: [r2, r3, 0] };
    const b = B?.at?.(x, z) || null;
    let s;
    if (b) {
      // a hoarding on the roof edge that looks at the road
      if ((b.state && b.state !== 'intact') || !(b.h >= 6 && b.h <= 45) || !b.ring || this._topped.has(b)) return false;
      let best = null, bf = 0.5;
      for (const e of this._edges(b)) {
        if (e.len < 7.5) continue;
        const mx = e.ax + e.dx * e.len * 0.5, mz = e.az + e.dz * e.len * 0.5;
        const vx = P.x - mx, vz = P.z - mz, f = (vx * e.nx + vz * e.nz) / (Math.hypot(vx, vz) || 1);
        if (f > bf) { bf = f; best = e; }
      }
      if (!best) return false;
      const w = Math.min(11, best.len - 1.5), h = w * 0.5;
      const mx = best.ax + best.dx * best.len * 0.5 - best.nx * 0.6, mz = best.az + best.dz * best.len * 0.5 - best.nz * 0.6;
      s = this._sign(K_ROOF, c, b, mx, mz, best.nx, best.nz, w, h);
      s.b0 = 1.0; s.y = b.top + 1.0 + h / 2;
      s.thresh = 0.12 + s.q * 0.25;
      this._topped.add(b);
    } else {
      const nr = roads.nearest?.(x, z, 8);
      if (nr && nr.dist < nr.seg.width / 2 + 2) return false;
      // turned a little towards the traffic that drives up to it
      const f = r3 < 0.5 ? 1 : -1;
      let nx = P.dx * f * 0.92 - tx * 0.39, nz = P.dz * f * 0.92 - tz * 0.39;
      const l = Math.hypot(nx, nz) || 1;
      nx /= l; nz /= l;
      const w = 10 + r2 * 3, h = w * 0.5, b0 = 6 + r3 * 2.5, py = city.heightAt(x, z);
      for (let e = -1; e <= 1; e += 2) {
        const o = B?.at?.(x + nz * e * w * 0.5, z - nx * e * w * 0.5);
        if (o && o.top > py + b0 - 0.5) return false;
      }
      s = this._sign(K_BOARD, c, null, x, z, nx, nz, w, h);
      s.py = py; s.b0 = b0; s.depth = 0.9; s.y = py + b0 + h / 2;
      s.cell2 = this._cell('A|' + ((n * 7 + 3) % ADS.length), 256, 128, 'ad', null);
      s.cell2.ad = (n * 7 + 3) % ADS.length;
    }
    s.ad = true; s.glow = 0.85;
    s.cell = this._cell('A|' + (n % ADS.length), 256, 128, 'ad', null);
    s.cell.ad = n % ADS.length;
    placed.push(s);
    return true;
  }

  // ---- atlas ----------------------------------------------------------------------------------

  _buildAtlas() {
    const cells = [...this._cells.values()], heights = this.cfg.pages, W = ATLAS_W;
    if (!cells.length) return;
    // one scale for every cell so the lot fits the texture budget of this tier
    let need = 0, budget = 0;
    for (const c of cells) need += (c.w0 + GUT) * (c.h0 + GUT);
    for (const h of heights) budget += (h - RESERVE) * W;
    const S = this.atlasScale = clamp(Math.sqrt((budget * 0.86) / need), 0.5, 1);
    for (const c of cells) { c.w = clamp(Math.round(c.w0 * S), 16, W - 2 * GUT); c.h = Math.max(10, Math.round(c.h0 * S)); }
    cells.sort((u, v) => v.h - u.h || v.w - u.w);

    // shelves, tallest cells first
    const pages = [];
    let pg = { H: heights[0], used: 0, cells: [] }, x = GUT, y = GUT, rowH = 0;
    pages.push(pg);
    for (const c of cells) {
      if (x + c.w + GUT > W) { x = GUT; y += rowH + GUT; rowH = 0; }
      if (y + c.h + GUT > pg.H - RESERVE) {
        pg.used = y;
        if (pages.length >= heights.length) break;   // out of room: the remaining (smallest) cells are dropped
        pg = { H: heights[pages.length], used: 0, cells: [] };
        pages.push(pg);
        x = GUT; y = GUT; rowH = 0;
      }
      c.page = pages.length - 1; c.x = x; c.y = y;
      pg.cells.push(c);
      x += c.w + GUT;
      if (c.h > rowH) rowH = c.h;
    }
    if (!pg.used) pg.used = y + rowH + GUT;

    const grime = grimeCanvas();
    for (const p of pages) {
      const H = Math.min(p.H, Math.ceil((p.used + RESERVE) / 64) * 64);
      const cv = document.createElement('canvas');
      cv.width = W; cv.height = H;
      const g = cv.getContext('2d');
      g.fillStyle = '#55585c'; g.fillRect(0, 0, W, H);
      for (const c of p.cells) {
        g.save();
        g.beginPath(); g.rect(c.x, c.y, c.w, c.h); g.clip();
        c.col = c.paint === 'ad' ? paintAd(g, c.ad, c.x, c.y, c.w, c.h) : (PAINT[c.paint] || PAINT.shop)(g, c.s, c.x, c.y, c.w, c.h);
        // sun-faded paint, grime under the top edge
        const r = rnd(c.x, c.y, 2);
        g.globalAlpha = 1;
        g.fillStyle = `rgba(255,250,240,${(0.03 + r * 0.12).toFixed(3)})`; g.fillRect(c.x, c.y, c.w, c.h);
        const gr = g.createLinearGradient(0, c.y, 0, c.y + c.h);
        gr.addColorStop(0, 'rgba(45,35,25,0.24)'); gr.addColorStop(0.35, 'rgba(45,35,25,0.03)'); gr.addColorStop(1, 'rgba(45,35,25,0.13)');
        g.fillStyle = gr; g.fillRect(c.x, c.y, c.w, c.h);
        g.restore();
        c.u0 = (c.x + 0.5) / W; c.u1 = (c.x + c.w - 0.5) / W;
        c.v1 = 1 - (c.y + 0.5) / H; c.v0 = 1 - (c.y + c.h - 0.5) / H;
      }
      g.globalCompositeOperation = 'multiply';
      g.fillStyle = g.createPattern(grime, 'repeat');
      g.fillRect(0, 0, W, H - RESERVE);
      g.globalCompositeOperation = 'source-over';
      // flat colours for poles, frames and the backs of boards
      const sw = ['#2e3136', '#8b9096', '#5f646a'], y0 = H - 20;
      p.sw = [];
      sw.forEach((col, k) => { g.fillStyle = col; g.fillRect(4 + k * 56, y0, 48, 18); p.sw.push((28 + k * 56) / W, 1 - (y0 + 9) / H); });
      p.canvas = cv; p.n = 0;
      this.pages.push(p);
    }
  }

  _makePage(pg) {
    const city = this.city, Q = this.maxQuads;
    const tex = new THREE.CanvasTexture(pg.canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = this.tier === 'low' ? 2 : this.tier === 'medium' ? 4 : 8;
    pg.tex = tex;
    pg.pos = new Float32Array(Q * 12); pg.nrm = new Float32Array(Q * 12); pg.uv = new Float32Array(Q * 8); pg.lit = new Float32Array(Q * 4);
    pg.attrs = [new THREE.BufferAttribute(pg.pos, 3), new THREE.BufferAttribute(pg.nrm, 3), new THREE.BufferAttribute(pg.uv, 2), new THREE.BufferAttribute(pg.lit, 1)];
    for (const a of pg.attrs) a.setUsage(THREE.DynamicDrawUsage);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', pg.attrs[0]);
    geo.setAttribute('normal', pg.attrs[1]);
    geo.setAttribute('uv', pg.attrs[2]);
    geo.setAttribute('signLit', pg.attrs[3]);
    const idx = new Uint16Array(Q * 6);
    for (let q = 0; q < Q; q++) { const v = q * 4, i = q * 6; idx[i] = v; idx[i + 1] = v + 1; idx[i + 2] = v + 2; idx[i + 3] = v; idx[i + 4] = v + 2; idx[i + 5] = v + 3; }
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.setDrawRange(0, 0);
    // pulled a touch towards the camera: a fascia sits only 12 cm off its wall
    const mat = new THREE.MeshLambertNodeMaterial({ polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
    const tx = texture(tex, uv());
    mat.colorNode = tx.rgb.mul(weatherDim(city, wuvLocal(city), 0.14));
    mat.emissiveNode = tx.rgb.mul(attribute('signLit', 'float')).mul(city.uNight).mul(0.6);
    pg.mesh = new THREE.Mesh(geo, mat);
    pg.mesh.frustumCulled = false;
    pg.mesh.visible = false;
    city.group.add(pg.mesh);
  }

  // ---- geometry -------------------------------------------------------------------------------

  /** One quad in the current basis: corner (a, b, c), edges E and F; its face looks along E x F. */
  _quad(pg, a, b, c, ea, eb, ec, fa, fb, fc, u0, v0, u1, v1, lit) {
    const q = pg.n;
    if (q >= this.maxQuads) return;
    let la = eb * fc - ec * fb, lb = ec * fa - ea * fc, lc = ea * fb - eb * fa;
    const ll = Math.sqrt(la * la + lb * lb + lc * lc) || 1;
    la /= ll; lb /= ll; lc /= ll;
    const wx = _rx * la + _ux * lb + _nx * lc, wy = _uy * lb + _ny * lc, wz = _rz * la + _uz * lb + _nz * lc;
    const P = pg.pos, N = pg.nrm, T = pg.uv, L = pg.lit;
    let i = q * 12, j = q * 8, k = q * 4;
    for (let v = 0; v < 4; v++) {
      const ke = v === 1 || v === 2 ? 1 : 0, kf = v >= 2 ? 1 : 0;
      const A = a + ea * ke + fa * kf, Bq = b + eb * ke + fb * kf, C = c + ec * ke + fc * kf;
      P[i] = _ox + _rx * A + _ux * Bq + _nx * C;
      P[i + 1] = _oy + _uy * Bq + _ny * C;
      P[i + 2] = _oz + _rz * A + _uz * Bq + _nz * C;
      N[i] = wx; N[i + 1] = wy; N[i + 2] = wz;
      i += 3;
      T[j] = ke ? u1 : u0; T[j + 1] = kf ? v1 : v0;
      j += 2;
      L[k++] = lit;
    }
    pg.n = q + 1;
  }

  /** Square post standing on (a, b, c), half-width hs, flat colour at atlas point (u, v). */
  _prism(pg, a, b, c, hs, len, u, v) {
    const d = hs * 2;
    this._quad(pg, a - hs, b, c + hs, d, 0, 0, 0, len, 0, u, v, u, v, 0);
    this._quad(pg, a + hs, b, c - hs, -d, 0, 0, 0, len, 0, u, v, u, v, 0);
    this._quad(pg, a + hs, b, c + hs, 0, 0, -d, 0, len, 0, u, v, u, v, 0);
    this._quad(pg, a - hs, b, c - hs, 0, 0, d, 0, len, 0, u, v, u, v, 0);
  }

  /** Write one sign into its page. Returns false when nothing of it is left to draw. */
  _emit(s) {
    const pg = this.pages[s.page];
    if (!pg) return false;
    const b = s.building, k = s.kind, c = s.cell, sw = pg.sw;
    if (b && b.state === 'destroyed') return false;
    const on = !b || b.power !== false;
    s.pw = on;
    const lit = on ? s.glow : 0;
    if (k === K_FASCIA || k === K_TOP) {
      if (s.lost) return false;
      if (k === K_TOP) s.y = b.top + s.yRel;
      else if (s.y + s.h * 0.5 > b.top + 0.8) return false;        // the building was lowered below this floor
      setBasis(s.x, s.y, s.z, s.nx, s.nz, 0);
      const hw = s.w / 2, hh = s.h / 2;
      this._quad(pg, -hw, -hh, 0, s.w, 0, 0, 0, s.h, 0, c.u0, c.v0, c.u1, c.v1, lit);
      this._quad(pg, -hw, hh, 0, s.w, 0, 0, 0, 0, -s.depth, sw[0], sw[1], sw[0], sw[1], 0);
      return true;
    }
    if (k === K_PLATE) {
      if (s.lost && !s.pole) return false;
      setBasis(s.px, s.py, s.pz, s.nx, s.nz, 0);
      if (s.pole) this._prism(pg, 0, 0, 0, 0.06, s.poleH, sw[2], sw[3]);
      if (s.lost) return true;
      this._quad(pg, s.a0, s.b0, 0.03, s.w, 0, 0, 0, s.h, 0, c.u0, c.v0, c.u1, c.v1, 0);
      this._quad(pg, s.a0 + s.w, s.b0, -0.03, -s.w, 0, 0, 0, s.h, 0, c.u0, c.v0, c.u1, c.v1, 0);
      return true;
    }
    // hoardings and boards on roof frames (these lean in a storm)
    const gy = k === K_ROOF ? b.top : s.py;
    if (k === K_ROOF) s.y = gy + s.b0 + s.h / 2;
    setBasis(s.px, gy, s.pz, s.nx, s.nz, s.tilt);
    const hw = s.w / 2, y0 = s.b0, d = k === K_BOARD ? s.depth : 0.08;
    if (k === K_BOARD) this._prism(pg, 0, 0, -d / 2, 0.4, y0 + s.h * 0.5, sw[2], sw[3]);
    else {
      this._prism(pg, -hw * 0.62, 0, -0.16, 0.07, y0 + s.h * 0.85, sw[2], sw[3]);
      this._prism(pg, hw * 0.62, 0, -0.16, 0.07, y0 + s.h * 0.85, sw[2], sw[3]);
    }
    if (s.lost) return true;                                        // the frame outlives the board
    this._quad(pg, -hw, y0, 0, s.w, 0, 0, 0, s.h, 0, c.u0, c.v0, c.u1, c.v1, lit);
    const c2 = s.cell2, pg2 = c2 ? this.pages[c2.page] : null;
    if (pg2) this._quad(pg2, hw, y0, -d, -s.w, 0, 0, 0, s.h, 0, c2.u0, c2.v0, c2.u1, c2.v1, lit);
    else this._quad(pg, hw, y0, -d, -s.w, 0, 0, 0, s.h, 0, sw[4], sw[5], sw[4], sw[5], 0);
    if (k === K_BOARD) {
      this._quad(pg, -hw, y0 + s.h, 0, s.w, 0, 0, 0, 0, -d, sw[0], sw[1], sw[0], sw[1], 0);
      this._quad(pg, hw, y0, 0, 0, 0, -d, 0, s.h, 0, sw[0], sw[1], sw[0], sw[1], 0);
      this._quad(pg, -hw, y0, -d, 0, 0, d, 0, s.h, 0, sw[0], sw[1], sw[0], sw[1], 0);
    }
    return true;
  }

  _refill(r, rf) {
    const f = this.city.focus, cs = CELL, max = this.cfg.drawn, drawn = this.drawn;
    for (const pg of this.pages) pg.n = 0;
    drawn.length = 0;
    let n = 0;
    if (r > 0) {
      const cx = Math.floor(f.x / cs), cz = Math.floor(f.z / cs), R = Math.ceil(r / cs);
      // ring by ring outwards, so the closest cells win when the budget runs out
      outer: for (let ring = 0; ring <= R; ring++) {
        for (let dz = -ring; dz <= ring; dz++) for (let dx = -ring; dx <= ring; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
          const c = this.grid.get((cx + dx) * 8192 + (cz + dz));
          if (!c) continue;
          for (const s of c) {
            if (n >= max) break outer;
            if (this._emit(s)) drawn[n++] = s;
          }
        }
      }
    }
    if (rf > 0) {
      const r2 = rf * rf;
      for (const s of this.far) {
        const dx = s.x - f.x, dz = s.z - f.z;
        if (dx * dx + dz * dz <= r2 && this._emit(s)) drawn[n++] = s;
      }
    }
    for (const pg of this.pages) {
      const q = pg.n;
      if (q > 0) {
        for (const a of pg.attrs) {
          a.clearUpdateRanges();
          a.addUpdateRange(0, q * 4 * a.itemSize);
          a.needsUpdate = true;
        }
      }
      pg.mesh.geometry.setDrawRange(0, q * 6);
      pg.mesh.visible = q > 0;
    }
    this.stats.drawn = n;
  }

  // ---- behaviour ------------------------------------------------------------------------------

  _lose(s, debris) {
    if (s.lost) return;
    s.lost = true;
    this.stats.lost++;
    this.dirty = true;
    if (!debris) return;
    const city = this.city, f = city.focus;
    if (f && Math.abs(s.x - f.x) + Math.abs(s.z - f.z) > 900) return;      // nobody is looking
    const big = s.kind !== K_FASCIA && s.kind !== K_PLATE;
    city.debris?.spawn?.(s.x, s.y, s.z, big ? 3 : 1, 'roof', big ? s.w * 0.5 : 1, s.color);
    const t = performance.now();
    if (t - this._sfxT > 220) { this._sfxT = t; city.emit?.('sfx', { kind: 'crash', x: s.x, z: s.z, gain: big ? 0.5 : 0.3 }); }
  }

  /** A few times per simulated second: missed power / damage changes and the wind on the drawn signs. */
  _check(step) {
    const wx = this.city.weather, drawn = this.drawn;
    const windy = !!wx?.windAt && (wx.peakWind ?? 99) > 22;
    for (let i = 0; i < drawn.length; i++) {
      const s = drawn[i], b = s.building;
      if (b) {
        if ((b.power !== false) !== s.pw) this.dirty = true;
        if (!s.lost) {
          if (b.state === 'destroyed') { this._lose(s, false); continue; }
          if ((b.damage || 0) >= s.thresh) { this._lose(s, true); continue; }
        }
      }
      if (!windy || s.lost) continue;
      const w = wx.windAt(s.x, s.z), ws = Math.sqrt(w.x * w.x + w.z * w.z);
      if (ws < 24) continue;
      const k = s.kind;
      if (k === K_BOARD || k === K_ROOF) {
        // boards lean with the wind across their face and never spring back
        const across = (w.x * s.nx + w.z * s.nz) / ws;
        const target = Math.min(0.5, ((ws - 24) / 16) * 0.3 * s.weak) * (across >= 0 ? 1 : -1) * Math.min(1, Math.abs(across) + 0.35);
        if (Math.abs(target) > Math.abs(s.tilt) + 0.01) { s.tilt += (target - s.tilt) * 0.4; this.dirty = true; }
        if (ws > 40 && Math.random() < (ws - 40) * 0.06 * s.weak * step) this._lose(s, true);
      } else if (k === K_PLATE) {
        if (ws > 38 && Math.random() < (ws - 38) * 0.012 * step) this._lose(s, true);
      } else if (ws > 32 && Math.random() < (ws - 32) * 0.03 * s.weak * step) this._lose(s, true);
    }
  }

  /** Put back the signs of one building (after a repair). */
  restore(building) {
    const l = this.byBuilding.get(building);
    if (!l) return;
    for (const s of l) {
      if (s.lost) { s.lost = false; this.stats.lost--; }
      s.tilt = 0;
    }
    this.dirty = true;
  }

  restoreAll() {
    for (const s of this.list) { s.lost = false; s.tilt = 0; }
    this.stats.lost = 0;
    this.dirty = true;
  }

  /** Signs within r metres of (x, z): records with { x, y, z, name, cls, building, ... }. */
  near(x, z, r, out = []) {
    const cs = CELL, r2 = r * r;
    for (let gx = Math.floor((x - r) / cs); gx <= Math.floor((x + r) / cs); gx++) for (let gz = Math.floor((z - r) / cs); gz <= Math.floor((z + r) / cs); gz++) {
      const c = this.grid.get(gx * 8192 + gz);
      if (c) for (const s of c) if (!s.lost && (s.x - x) * (s.x - x) + (s.z - z) * (s.z - z) <= r2) out.push(s);
    }
    for (const s of this.far) if (!s.lost && (s.x - x) * (s.x - x) + (s.z - z) * (s.z - z) <= r2) out.push(s);
    return out;
  }

  update(dt, simDt) {
    const city = this.city, f = city.focus;
    if (this._dead || !this.pages.length || !f) return;
    const alt = city.camAlt ?? 0, cfg = this.cfg;
    const r = alt > 700 ? 0 : Math.min(cfg.radius, Math.max(90, (city.viewDist ?? 300) * 1.25 + 60));
    const rf = alt > 1100 ? 0 : cfg.radius * 2.4;
    const kx = Math.floor(f.x / CELL), kz = Math.floor(f.z / CELL), kr = Math.round(r / 24), kf = rf > 0 ? 1 : 0;
    if (this.dirty || kx !== this._kx || kz !== this._kz || kr !== this._kr || kf !== this._kf) {
      this._kx = kx; this._kz = kz; this._kr = kr; this._kf = kf;
      this.dirty = false;
      this._refill(r, rf);
    }
    if (simDt > 0) {
      this._acc += simDt;
      if (this._acc >= 0.3) { this._check(Math.min(this._acc, 2)); this._acc = 0; }
    }
  }

  dispose() {
    this._dead = true;
    for (const pg of this.pages) {
      if (pg.mesh) {
        this.city.group.remove(pg.mesh);
        pg.mesh.geometry.dispose();
        pg.mesh.material.dispose();
      }
      pg.tex?.dispose();
      if (pg.canvas) pg.canvas.width = pg.canvas.height = 0;
    }
    this.pages.length = 0;
    this.drawn.length = 0;
  }
}
