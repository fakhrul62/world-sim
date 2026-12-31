// Interactive compass, camera presets, street-walk, follow-cam, and canvas video recorder.
import * as THREE from 'three/webgpu';
import { h, topStack } from './dom.js';
import { DEG, vec3ToLL } from '../core/geo.js';

export function setupCameraUI(app) {
  const root = document.getElementById('ui');
  const { controls } = app;
  const _w = new THREE.Vector3();

  // ---- Interactive Compass + Presets Bar (bottom-right) ---------------------
  const needle = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  needle.setAttribute('viewBox', '0 0 24 24');
  needle.setAttribute('width', '20');
  needle.setAttribute('height', '20');
  needle.innerHTML = '<polygon points="12,3 15,12 12,10.5 9,12" fill="#ef4444"/><polygon points="12,21 15,12 12,13.5 9,12" fill="rgba(255,255,255,0.55)"/>';

  const compassBtn = h('button', {
    class: 'icon-btn compass-btn',
    title: 'Compass — click to face North, double-click for top-down',
    onclick: () => { controls.goal.heading = 0; controls.spinMode = false; syncBtns(); },
    ondblclick: () => { controls.goal.heading = 0; controls.goal.tilt = 0; controls.setWalkMode(false); controls.spinMode = false; syncBtns(); },
  }, needle);

  const setPreset = (tiltDeg, distKm = null) => {
    if (app.gtaWalk?.active) app.gtaWalk.setActive(false);
    controls.setWalkMode(false);
    controls.goal.tilt = tiltDeg * DEG;
    if (distKm !== null) controls.goal.dist = distKm;
    syncBtns();
  };

  const walkBtn = h('button', {
    class: 'chip',
    title: 'GTA-style street walk mode (WASD, Shift sprint, Space jump, V 1st/3rd person)',
    onclick: () => {
      if (app.gtaWalk && app.city?.ready) app.gtaWalk.toggle();
      else controls.setWalkMode(!controls.walkMode);
      syncBtns();
    },
  }, 'Walk');
  app.on?.('walkChange', () => syncBtns());

  const spinBtn = h('button', {
    class: 'chip',
    title: 'Turntable orbit spin around current target',
    onclick: () => { controls.spinMode = !controls.spinMode; syncBtns(); },
  }, 'Spin');

  // ---- Canvas Video Recorder (MediaRecorder -> WebM) ------------------------
  let recorder = null, chunks = [], recStart = 0;
  const recBtn = h('button', {
    class: 'chip rec-btn',
    title: 'Record a WebM video clip of the simulation',
    onclick: () => toggleRec(),
  }, '● Rec');

  function toggleRec() {
    if (recorder && recorder.state === 'recording') {
      recorder.stop();
      return;
    }
    const canvas = app.renderer.domElement;
    if (!canvas.captureStream || typeof MediaRecorder === 'undefined') {
      recBtn.textContent = 'No Rec';
      return;
    }
    try {
      const stream = canvas.captureStream(30);
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
      recorder = new MediaRecorder(stream, { mimeType: mime });
      chunks = [];
      recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      recorder.onstop = () => {
        recBtn.classList.remove('recording');
        recBtn.textContent = '● Rec';
        const blob = new Blob(chunks, { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `world-sim-${new Date().toISOString().replace(/[:.]/g, '-')}.webm`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      };
      recorder.start();
      recStart = performance.now();
      recBtn.classList.add('recording');
    } catch (e) {
      console.warn('Recording failed', e);
    }
  }

  // ---- Follow-Cam Banner + Inspector Action ---------------------------------
  const followPill = h('button', {
    class: 'panel follow-pill',
    style: { display: 'none' },
    title: 'Click to stop following',
    onclick: () => { controls.setFollow(null); syncFollow(); },
  }, 'Following — click to release');
  topStack().appendChild(followPill);

  function syncFollow() {
    followPill.style.display = controls.followFn ? '' : 'none';
  }

  app.inspectorExtras.push((sel) => {
    if (!sel) return null;
    let fn = null, label = 'Follow camera';
    if (sel.type === 'car' && sel.car && app.city) {
      const city = app.city, car = sel.car;
      fn = () => {
        if (!app.city || car.state === 'gone') return null;
        const ll = vec3ToLL(city.toWorld(_w.set(car.x, car.y, car.z)));
        return { lat: ll.lat, lon: ll.lon };
      };
      label = 'Follow vehicle';
    } else if (sel.type === 'person' && sel.person && app.city) {
      const city = app.city, p = sel.person;
      fn = () => {
        if (!app.city) return null;
        const ll = vec3ToLL(city.toWorld(_w.set(p.x, p.y, p.z)));
        return { lat: ll.lat, lon: ll.lon };
      };
      label = 'Follow person';
    } else if (sel.type === 'satellite' && sel.index != null) {
      const idx = sel.index;
      fn = () => {
        if (!app.satellites?.ready) return null;
        const ll = vec3ToLL(app.satellites.worldPos(idx));
        return { lat: ll.lat, lon: ll.lon };
      };
      label = 'Track satellite';
    }
    if (!fn) return null;
    return h('div', { class: 'actions', style: { marginBottom: '8px' } },
      h('button', {
        class: 'btn primary',
        onclick: () => {
          controls.setFollow(fn);
          if (sel.type === 'car' || sel.type === 'person') {
            controls.goal.dist = Math.min(controls.goal.dist, 0.08);
            controls.goal.tilt = Math.max(controls.goal.tilt, 62 * DEG);
          }
          syncFollow();
        },
      }, label));
  });

  const bar = h('div', { class: 'cam-bar panel' },
    compassBtn,
    h('span', { class: 'sep' }),
    h('button', { class: 'chip', title: 'Top-down view (0°)', onclick: () => setPreset(0) }, 'Top'),
    h('button', { class: 'chip', title: 'Isometric 45° view', onclick: () => setPreset(45) }, '45°'),
    h('button', { class: 'chip', title: 'Low street horizon (80°)', onclick: () => setPreset(80, Math.min(controls.cur.dist, 0.12)) }, 'Street'),
    walkBtn,
    spinBtn,
    h('span', { class: 'sep' }),
    recBtn);
  root.appendChild(bar);

  function syncBtns() {
    walkBtn.classList.toggle('on', controls.walkMode);
    spinBtn.classList.toggle('on', controls.spinMode);
  }

  app.frameHooks.push(() => {
    needle.style.transform = `rotate(${(-controls.cur.heading / DEG).toFixed(1)}deg)`;
    if (followPill.style.display !== 'none' && !controls.followFn) syncFollow();
    if (recorder && recorder.state === 'recording') {
      const sec = Math.floor((performance.now() - recStart) / 1000);
      recBtn.textContent = `■ ${sec}s`;
    }
  });
}
