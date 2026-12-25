// Disaster scenario presets + urban planning sandbox tools (Drain Pump & Flood Barrier).
import * as THREE from 'three/webgpu';
import { h, registerIcon } from './dom.js';

registerIcon('pump', '<circle cx="12" cy="12" r="7"/><path d="M12 5v14M8 9l4-4 4 4"/>');
registerIcon('barrier', '<rect x="3" y="9" width="18" height="6" rx="1"/><path d="M7 9v6M12 9v6M17 9v6"/>');

export function setupSandbox(app) {
  const root = document.getElementById('ui');
  let city = null;
  const pumps = [];    // { x, z, mesh }
  const barriers = []; // { x, z, mesh }

  const pumpMat = new THREE.MeshLambertNodeMaterial({ color: 0x06b6d4 });
  const barrierMat = new THREE.MeshLambertNodeMaterial({ color: 0x94a3b8 });
  const pumpGeo = new THREE.CylinderGeometry(2.8, 3.2, 4, 12);
  const barrierGeo = new THREE.BoxGeometry(24, 3.5, 4);

  function clearStructures() {
    for (const p of pumps) city?.group?.remove(p.mesh);
    for (const b of barriers) city?.group?.remove(b.mesh);
    pumps.length = 0;
    barriers.length = 0;
  }

  // ---- Register Sandbox Tools in City Tool Palette --------------------------
  app.extraTools.push(
    {
      id: 'pump',
      icon: 'pump',
      name: 'Drain pump',
      tip: 'Click to place a high-capacity flood drain pump. Click an existing pump to remove it.',
      options: () => [h('div', { class: 'dim tiny' }, `Active pumps: ${pumps.length} — drains floodwater within 55 m`)],
      click(c, g) {
        if (!g) return;
        const idx = pumps.findIndex((p) => Math.hypot(p.x - g.x, p.z - g.z) < 12);
        if (idx >= 0) {
          c.group.remove(pumps[idx].mesh);
          pumps.splice(idx, 1);
          return;
        }
        const mesh = new THREE.Mesh(pumpGeo, pumpMat);
        mesh.position.set(g.x, c.heightAt(g.x, g.z) + 2, g.z);
        c.group.add(mesh);
        pumps.push({ x: g.x, z: g.z, mesh });
      },
    },
    {
      id: 'barrier',
      icon: 'barrier',
      name: 'Flood barrier',
      tip: 'Click to place a 24 m levee / flood barrier aligned to the camera. Click to remove.',
      options: () => [h('div', { class: 'dim tiny' }, `Active barriers: ${barriers.length} — diverts & absorbs surge water`)],
      click(c, g) {
        if (!g) return;
        const idx = barriers.findIndex((b) => Math.hypot(b.x - g.x, b.z - g.z) < 14);
        if (idx >= 0) {
          c.group.remove(barriers[idx].mesh);
          barriers.splice(idx, 1);
          return;
        }
        const mesh = new THREE.Mesh(barrierGeo, barrierMat);
        mesh.position.set(g.x, c.heightAt(g.x, g.z) + 1.75, g.z);
        mesh.rotation.y = app.controls.cur.heading;
        c.group.add(mesh);
        barriers.push({ x: g.x, z: g.z, mesh });
      },
    },
  );

  // ---- Disaster Scenario Presets Bar (visible only in city view) ------------
  const runScenario = (kind) => {
    if (!city) return;
    const fx = city.focus?.x || 0, fz = city.focus?.z || 0;
    if (kind === 'cyclone') {
      city.cyclones?.spawn({ x: fx - 380, z: fz + 240, vx: 14, vz: -9, category: 4, rm: 240 });
      city.weather?.addRain(fx, fz, 520, 180, 300);
    } else if (kind === 'gridlock') {
      city.traffic?.addAround(fx, fz, 450, 220);
      city.weather?.addRain(fx, fz, 420, 210, 240);
    } else if (kind === 'surge') {
      city.water?.addSource(fx, fz, 260);
      city.water?.addSource(fx + 140, fz - 90, 220);
      city.water?.addSource(fx - 130, fz + 110, 220);
    }
  };

  const scenBar = h('div', { class: 'scen-bar panel', style: { display: 'none' } },
    h('span', { class: 'dim tiny' }, 'SCENARIOS'),
    h('button', { class: 'chip', title: 'Spawn a Category 4 cyclone + heavy rain', onclick: () => runScenario('cyclone') }, 'Cat 4 Cyclone'),
    h('button', { class: 'chip', title: 'Pour 220 vehicles + intense cloudburst', onclick: () => runScenario('gridlock') }, 'Gridlock + Storm'),
    h('button', { class: 'chip', title: 'Open 3 major flood surge sources', onclick: () => runScenario('surge') }, 'River Surge'));
  root.appendChild(scenBar);

  app.on('cityEnter', (c) => {
    city = c;
    scenBar.style.display = '';
    c.on('reset', clearStructures);
  });
  app.on('cityLeave', () => {
    clearStructures();
    city = null;
    scenBar.style.display = 'none';
  });

  // Pumps & barriers actively drain floodwater each frame
  app.frameHooks.push((_dt, simDt) => {
    if (!city?.water || !simDt) return;
    for (const p of pumps) city.water.splash(p.x, p.z, -120 * simDt, 55);
    for (const b of barriers) city.water.splash(b.x, b.z, -45 * simDt, 18);
  });
}
