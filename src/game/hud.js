// On-screen display of the street game: heading-up minimap, speedometer, key prompt and controls hint.
import { h } from '../ui/dom.js';
import { solid } from './world.js';

const SIZE = 184;                        // CSS pixels
const HINTS = {
  foot: 'W A S D move · Shift sprint · C walk · Space jump · F take a car · V view · Tab panels · Esc exit',
  car: 'W S throttle / brake · A D steer · Space handbrake · F get out · V view · Tab panels · Esc exit',
};

export function createHud(root) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const canvas = h('canvas', { class: 'game-map', width: SIZE * dpr, height: SIZE * dpr });
  const g = canvas.getContext('2d');
  const num = h('b', {}, '0'), gear = h('span', {}, 'P'), bar = h('i');
  const speedo = h('div', { class: 'game-speed' }, h('div', { class: 'game-kmh' }, num, h('small', {}, 'km/h')), h('div', { class: 'game-rev' }, bar), h('div', { class: 'game-gear' }, gear, h('em', {}, '')));
  const nameEl = speedo.querySelector('em');
  const promptText = h('span', {}, '');
  const prompt = h('div', { class: 'game-prompt panel' }, h('kbd', {}, 'F'), promptText);
  const hint = h('div', { class: 'panel gta-hud' }, '');
  const note = h('div', { class: 'game-note' }, '');
  const box = h('div', { class: 'game-hud', style: { display: 'none' } }, canvas, speedo, prompt, hint, note);
  root.appendChild(box);

  let mapT = 0, hintT = 0, mode = null;
  const near = [];

  function drawMap(s) {
    const { city, x, z, yaw, head, speed } = s, R = SIZE / 2;
    const range = s.car ? 130 + Math.min(130, speed * 5) : 90, k = R / range;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, SIZE, SIZE);
    g.save();
    g.beginPath(); g.arc(R, R, R - 2, 0, 7); g.clip();
    g.fillStyle = 'rgba(24, 30, 38, 0.82)'; g.fillRect(0, 0, SIZE, SIZE);
    g.translate(R, R); g.rotate(yaw); g.scale(k, k); g.translate(-x, -z);

    near.length = 0;
    city.buildings.near(x, z, range + 40, near);
    g.fillStyle = 'rgba(120, 134, 152, 0.55)';
    g.beginPath();
    for (const b of near) {
      if (!solid(b)) continue;
      const r = b.ring;
      g.moveTo(r[0], r[1]);
      for (let i = 2; i < r.length; i += 2) g.lineTo(r[i], r[i + 1]);
      g.closePath();
    }
    g.fill();

    // streets: every stretch filed under the grid cells in range
    const segs = new Set(), cell = city.roads.cell, grid = city.roads.grid;
    for (let gx = Math.floor((x - range) / cell); gx <= Math.floor((x + range) / cell); gx++) {
      for (let gz = Math.floor((z - range) / cell); gz <= Math.floor((z + range) / cell); gz++) for (const c of grid.get(gx * 4096 + gz) || []) segs.add(c.seg);
    }
    g.lineCap = g.lineJoin = 'round';
    for (const seg of [...segs].sort((a, b) => a.rank - b.rank)) {
      g.strokeStyle = seg.blocked ? '#e0564f' : seg.rank >= 4 ? '#ffd58a' : seg.car ? '#e9eef5' : 'rgba(233, 238, 245, 0.35)';
      g.lineWidth = Math.max(seg.car ? 2.2 / k : 1 / k, seg.width);
      g.beginPath(); g.moveTo(seg.pts[0], seg.pts[1]);
      for (let i = 2; i < seg.pts.length; i += 2) g.lineTo(seg.pts[i], seg.pts[i + 1]);
      g.stroke();
    }
    // cars the player left behind
    for (const c of s.parked) {
      g.fillStyle = '#4db8ff'; g.strokeStyle = '#04121c'; g.lineWidth = 1.5 / k;
      g.beginPath(); g.arc(c.x, c.z, 5 / k, 0, 7); g.fill(); g.stroke();
    }
    // the player
    g.translate(x, z); g.rotate(Math.PI - head); g.scale(1 / k, 1 / k);
    g.fillStyle = '#ffffff'; g.strokeStyle = '#04121c'; g.lineWidth = 2;
    g.beginPath(); g.moveTo(0, -10); g.lineTo(7, 8); g.lineTo(0, 4); g.lineTo(-7, 8); g.closePath(); g.stroke(); g.fill();
    g.restore();

    g.lineWidth = 2.5; g.strokeStyle = 'rgba(255, 255, 255, 0.55)';
    g.beginPath(); g.arc(R, R, R - 2, 0, 7); g.stroke();
    // north mark rides round the rim
    const nx = R + Math.sin(yaw) * (R - 12), ny = R - Math.cos(yaw) * (R - 12);
    g.fillStyle = 'rgba(8, 12, 18, 0.9)'; g.beginPath(); g.arc(nx, ny, 9, 0, 7); g.fill();
    g.fillStyle = '#fff'; g.font = '600 11px Inter, Segoe UI, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('N', nx, ny + 0.5);
  }

  return {
    show(on) { box.style.display = on ? '' : 'none'; mode = null; mapT = 0; document.body.classList.toggle('playing', on); if (!on) document.body.classList.remove('playing-panels'); },
    togglePanels() { document.body.classList.toggle('playing-panels'); },
    /** s: { city, x, z, yaw (camera), head, speed, car, parked, prompt, note } */
    update(dt, s) {
      const m = s.car ? 'car' : 'foot';
      if (m !== mode) { mode = m; hint.textContent = HINTS[m]; hintT = 12; speedo.style.display = s.car ? '' : 'none'; if (s.car) nameEl.textContent = s.car.name; }
      hintT -= dt;
      hint.style.opacity = hintT > 0 ? 1 : 0;
      prompt.style.display = s.prompt ? '' : 'none';
      if (s.prompt && promptText.textContent !== s.prompt) promptText.textContent = s.prompt;
      if (note.textContent !== (s.note || '')) note.textContent = s.note || '';
      if (s.car) {
        const kmh = Math.round(Math.abs(s.car.vf) * 3.6);
        num.textContent = kmh;
        gear.textContent = s.car.vf < -0.5 ? 'R' : kmh < 1 ? 'N' : 'D';
        bar.style.width = Math.min(100, (Math.abs(s.car.vf) / s.car.top) * 100) + '%';
      }
      mapT -= dt;
      if (mapT <= 0) { mapT = 1 / 24; drawMap(s); }
    },
  };
}
