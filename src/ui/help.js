// Welcome / help card with quick-start destinations.
import { h, icon } from './dom.js';

const PLACES = [
  ['Dhaka', 23.7925, 90.4078], ['New York', 40.7549, -73.984], ['Tokyo', 35.6812, 139.7671], ['London', 51.5074, -0.1278],
  ['Paris', 48.8566, 2.3522], ['Mumbai', 19.076, 72.8777], ['Dubai', 25.1972, 55.2744], ['Sydney', -33.8688, 151.2093],
];

export function setupHelp(app) {
  const root = document.getElementById('ui');
  const card = h('div', { class: 'help panel' },
    h('div', { class: 'insp-head' },
      h('div', {}, h('div', { class: 'kicker' }, 'Welcome'), h('div', { class: 'title' }, 'A living model of the Earth')),
      h('button', { class: 'icon-btn', title: 'Close', onclick: () => toggle(false) }, icon('close', 15))),
    h('div', { class: 'help-grid' },
      h('div', {}, h('b', {}, 'Look around'), h('p', {}, 'Drag to move, scroll to zoom, right-drag (or Shift-drag) to rotate and tilt. Double-click dives in. Keys: W A S D, Q E, R F, + −.')),
      h('div', {}, h('b', {}, 'Select places'), h('p', {}, 'Click a continent from far away, a country when closer, then its regions. Satellites and city names are clickable too. Search with “/”, or press L to find where you are.')),
      h('div', {}, h('b', {}, 'Enter a city'), h('p', {}, 'Zoom below about 3 km anywhere on land. The real streets, buildings and trees of that spot are rebuilt in 3D and come alive with traffic, people and birds.')),
      h('div', {}, h('b', {}, 'Run experiments'), h('p', {}, 'Use the tools on the left: add traffic, close roads, pour rain, open flood sources, launch a cyclone, grab vehicles, edit anything. The Impact monitor shows what changed elsewhere.')),
      h('div', {}, h('b', {}, 'Control time'), h('p', {}, 'The bar at the bottom runs the Sun, Moon, stars and 15,000+ real satellites. Speed it up to watch day turn to night, or drag the slider. Space pauses.'))),
    h('div', { class: 'list-title' }, 'Jump straight into a city'),
    h('div', { class: 'help-places' }, PLACES.map(([name, lat, lon]) => h('button', { class: 'btn', onclick: () => { toggle(false); app.enterCity(lat, lon); } }, name))));
  root.appendChild(card);
  const toggle = (on) => { card.style.display = on ? '' : 'none'; localStorage.setItem('ws.help', on ? '1' : '0'); };
  if (localStorage.getItem('ws.help') === '0') card.style.display = 'none';
  app.toggleHelp = () => toggle(card.style.display === 'none');
  app.on('cityEnter', () => toggle(false));
  window.addEventListener('keydown', (e) => { if (e.key === '?' || e.key === 'F1') { e.preventDefault(); app.toggleHelp(); } });
}
