// Cinematic post-processing: soft bloom on real highlights, ambient occlusion in the city view, FXAA when
// MSAA is off and a restrained colour grade. Everything is optional and tier-gated; on any problem the
// plain `renderer.render(scene, camera)` path takes over again for the rest of the session.
//
// Graph (three r188 RenderPipeline): scene pass -> x AO -> + bloom -> renderOutput (tone mapping + sRGB,
// exactly once) -> grade (display space) -> FXAA -> canvas.
//
// Only public three API is used: RenderPipeline, pass(), renderOutput(), the bloom / GTAO / FXAA add-on
// nodes, RendererUtils, renderer.info.frame / updateFrame() and the GPUDevice error scopes.
import * as THREE from 'three/webgpu';
import { pass, renderOutput, uniform, uv, vec2, vec3, vec4, float, mix, dot, smoothstep, max, Fn, luminance, safeHalfFloat } from 'three/tsl';
import { h, icon, registerIcon } from '../ui/dom.js';

const STORE = 'ws.post';
const TRYING = 'ws.post.trying';      // set while a new shader variant is on probation; survives only a crash
const FLAGS = ['enabled', 'bloom', 'ao', 'aa', 'grade'];
const BLOOM = 1, AO = 2, GRADE = 4, FXAA = 8;
const WATCH_FRAMES = 90;              // frames a new variant is watched for GPU / shader errors
const TITLE = 'Cinematic rendering (bloom, ambient occlusion)';
// three logs (does not throw) when a material fails to compile; these are the materials of the post passes
const POST_PIPELINE = /pipeline creation failed \(renderPipeline_(RenderPipeline|Bloom_\w+|GTAO|RTT)_\d+\)/i;

function tierDefaults(tier, msaa) {
  const d = { enabled: false, bloom: false, ao: false, aa: false, grade: false };
  if (tier === 'medium') { d.bloom = true; d.grade = true; }                       // armed, but off until asked for
  else if (tier === 'high') { d.enabled = true; d.bloom = true; d.grade = true; d.aa = !msaa; }
  else if (tier === 'ultra') { d.enabled = true; d.bloom = true; d.ao = true; d.grade = true; d.aa = !msaa; }
  return d;
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth01 = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};

export async function setupPost(app) {
  const { renderer, scene, camera } = app;
  const tier = app.quality?.tier || 'medium';
  const msaa = (renderer.samples || 0) > 0;
  const webgpu = !!renderer.backend?.isWebGPUBackend;

  // ---- settings -----------------------------------------------------------------------------
  const post = app.post = {
    ...tierDefaults(tier, msaa),
    available: false,
    active: '',                       // what is being drawn right now, e.g. 'bloom+grade' ('' = plain renderer)
    // live tuning values (read every frame, not persisted)
    params: {
      bloomDay: 0.16, bloomNight: 0.3,          // strength (the five blur levels add up to ~3x this over a wide bright area)
      thresholdDay: 1.5, thresholdNight: 0.8,   // scene-linear luminance that starts to glow (sunlit white is ~1.0)
      bloomRadius: 0.55, bloomSoftness: 0.25,
      bloomMax: 3,                              // brightest a single pixel may feed into the glow
      aoStrength: 0.72, aoRadiusPerKm: 0.018, aoRadiusMin: 0.003, aoRadiusMax: 0.018,   // radius in km (world units)
      contrast: 0.18, saturation: 1.11, vignette: 0.13,
    },
    set(partial = {}) {
      for (const k of FLAGS) if (k in partial) post[k] = !!partial[k];
      if (partial.params) Object.assign(post.params, partial.params);
      save();
      syncButton();
      return post;
    },
  };
  if (!webgpu) post.enabled = false;            // WebGL2 fallback: never on by default

  function save() {
    const o = { tier };
    for (const k of FLAGS) o[k] = post[k];
    ls.set(STORE, JSON.stringify(o));
  }
  try {
    const s = JSON.parse(ls.get(STORE) || 'null');
    if (s && s.tier === tier) for (const k of FLAGS) if (typeof s[k] === 'boolean') post[k] = s[k];
  } catch { /* corrupt entry: keep the defaults */ }
  if (ls.get(TRYING)) {
    // the previous session died while a post shader was on probation: do not walk into it again
    ls.del(TRYING);
    post.enabled = false;
    save();
    console.warn('[post] cinematic rendering was switched off: the last session ended while it was starting up');
  }
  let forced = null;                             // ?post=0|1 for this session only
  try { forced = new URLSearchParams(location.search).get('post'); } catch { /* no location */ }
  if (forced === '0') post.enabled = false;
  else if (forced === '1') { post.enabled = true; if (!(post.bloom || post.ao || post.grade || post.aa)) { post.bloom = true; post.grade = true; } }

  // ---- button -------------------------------------------------------------------------------
  let btn = null;
  try {
    registerIcon('cinema', '<path d="M11 3.5l1.7 4.8 4.8 1.7-4.8 1.7L11 16.5l-1.7-4.8L4.5 10l4.8-1.7z"/><path d="M18 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>');
    btn = h('button', { class: 'icon-btn', title: TITLE, onclick: () => toggle() }, icon('cinema', 17));
    const mount = (tries) => {
      const panel = document.querySelector('.top-right');
      if (panel) panel.insertBefore(btn, panel.querySelector('.sep'));       // after the layer buttons
      else if (tries < 20) setTimeout(() => mount(tries + 1), 500);
    };
    mount(0);
  } catch (e) { btn = null; console.warn('[post] could not add the toggle button', e); }
  function syncButton() {
    if (!btn) return;
    btn.classList.toggle('on', post.available && post.enabled);
    btn.disabled = !post.available;
    btn.style.opacity = post.available ? '' : '0.35';
    btn.title = post.available ? TITLE : TITLE + ': not available on this device';
  }
  function toggle() {
    if (!post.available) return;
    const patch = { enabled: !post.enabled };
    if (patch.enabled && !(post.bloom || post.ao || post.grade || post.aa)) { patch.bloom = true; patch.grade = true; }
    post.set(patch);
  }

  // ---- pipeline -----------------------------------------------------------------------------
  let pipeline, scenePass, sceneColor, bloomNode = null, aoNode = null, fxaaFn = null;
  const uContrast = uniform(post.params.contrast), uSaturation = uniform(post.params.saturation), uVignette = uniform(post.params.vignette);
  const uAO = uniform(post.params.aoStrength), uAOTexel = uniform(new THREE.Vector2(0.001, 0.001));
  const uBloomMax = uniform(post.params.bloomMax);
  let inPost = false, inScene = 0, scoped = false;
  let sceneErrs = 0, sceneErr = '', probe = 0;    // probe: 0 idle, 1 wanted, 2 done
  const device = webgpu && typeof renderer.backend.device?.pushErrorScope === 'function' ? renderer.backend.device : null;

  try {
    // the effect nodes ship with three as add-ons; one that fails to load only disables its own effect
    const [bm, am, fm] = await Promise.all([
      import('three/addons/tsl/display/BloomNode.js').catch((e) => (console.warn('[post] bloom unavailable', e), null)),
      import('three/addons/tsl/display/GTAONode.js').catch((e) => (console.warn('[post] ambient occlusion unavailable', e), null)),
      import('three/addons/tsl/display/FXAANode.js').catch((e) => (console.warn('[post] FXAA unavailable', e), null)),
    ]);

    pipeline = new THREE.RenderPipeline(renderer);
    pipeline.outputColorTransform = false;          // renderOutput() below does it, once, before grade / FXAA

    // default options: the pass takes the renderer's MSAA sample count and half-float colour by itself,
    // and follows the drawing buffer size every frame (so do the bloom / AO / FXAA targets)
    scenePass = pass(scene, camera);
    sceneColor = scenePass.getTextureNode('output');

    // Tell scene draws apart from post draws when something goes wrong. A scene error that keeps coming
    // is checked against one plainly drawn frame (see the probe in the frame function): the scene's own
    // bug must not switch post off, an error that only happens through the pass must.
    const sceneUpdate = scenePass.updateBefore;
    scenePass.updateBefore = function (frame) {
      inScene++;
      const guard = scoped && device;
      if (guard) device.pushErrorScope('validation');
      try { return sceneUpdate.call(this, frame); } finally {
        inScene--;
        if (guard) device.popErrorScope().then((err) => {
          if (!err) { sceneErrs = 0; return; }
          if (!sceneErr) console.warn('[post] GPU validation error while drawing the scene:', err.message);
          sceneErr = err.message;
          if (++sceneErrs >= 3 && probe === 0) probe = 1;
        }).catch(() => {});
      }
    };

    if (bm?.bloom) {
      bloomNode = bm.bloom(sceneColor, post.params.bloomDay, post.params.bloomRadius, post.params.thresholdDay);
      bloomNode.smoothWidth.value = post.params.bloomSoftness;
      // three's high pass plus a ceiling: one sun glint worth 50 must not turn into a flickering white blob
      bloomNode.highPassFn = Fn(({ input, threshold, smoothWidth }) => {
        const c = safeHalfFloat(input).toConst();
        const l = luminance(c.rgb).toConst();
        const k = smoothstep(threshold, threshold.add(smoothWidth), l).mul(uBloomMax.div(max(l, uBloomMax)));
        return vec4(c.rgb.mul(k), 1);
      });
      bloomNode.setResolutionScale(tier === 'high' || tier === 'ultra' ? 0.5 : 0.375);
    }
    if (am?.ao) {
      // normals are rebuilt from depth: an MRT normal target would touch every material in the scene
      aoNode = am.ao(scenePass.getTextureNode('depth'), null, camera);
      aoNode.resolutionScale = 0.5;
      aoNode.samples.value = tier === 'ultra' ? 16 : 8;
      aoNode.radius.value = post.params.aoRadiusMin;
    }
    fxaaFn = fm?.fxaa || null;
    post.available = true;
  } catch (e) {
    console.warn('[post] cinematic rendering is not available:', e);
    post.available = false;
    syncButton();
    return;
  }

  // display-referred grade: gentle S-curve, a little saturation, faint vignette
  function grade(c) {
    let rgb = c.rgb.clamp(0, 1);
    rgb = mix(rgb, rgb.mul(rgb).mul(rgb.mul(-2).add(3)), uContrast);
    const luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    rgb = mix(vec3(luma), rgb, uSaturation);
    const vig = smoothstep(0.38, 0.9, uv().sub(0.5).length()).mul(uVignette).oneMinus();
    return vec4(rgb.mul(vig).clamp(0, 1), 1);
  }

  const variants = new Map();
  function graph(key) {
    let out = variants.get(key);
    if (out) return out;
    let col = sceneColor.rgb;
    if (key & AO) {
      // 5 taps over the half-resolution AO soften its sampling grain without a denoise pass
      const t = aoNode.getTextureNode(), u = uv(), o = uAOTexel;
      const a = t.sample(u).r
        .add(t.sample(u.add(o)).r).add(t.sample(u.sub(o)).r)
        .add(t.sample(u.add(o.mul(vec2(1, -1)))).r).add(t.sample(u.add(o.mul(vec2(-1, 1)))).r)
        .mul(0.2);
      col = col.mul(mix(float(1), a, uAO));
    }
    if (key & BLOOM) col = col.add(bloomNode.rgb);
    // alpha forced to 1 (the canvas is opaque); dithering hides banding in the soft glow
    out = renderOutput(vec4(col, 1), null, null, (key & BLOOM) ? true : null);
    if (key & GRADE) out = grade(out);
    if (key & FXAA) out = fxaaFn(out);
    variants.set(key, out);
    return out;
  }
  const describe = (key) => [key & BLOOM && 'bloom', key & AO && 'ao', key & GRADE && 'grade', key & FXAA && 'fxaa'].filter(Boolean).join('+');

  // ---- which effects apply right now ----------------------------------------------------------
  let bloomZone = false, aoZone = false;
  function wantedKey() {
    const alt = app.state.altKm;
    const city = app.city;
    const inCity = !!(city && city.ready && city.group && city.group.visible);
    // hysteresis: hovering at a limit must not rebuild the output shader every frame
    bloomZone = alt < (bloomZone ? 55 : 50);          // from orbit the planet, its halo and the stars stay untouched
    aoZone = inCity && alt < (aoZone ? 3.3 : 3);
    let k = 0;
    if (post.bloom && bloomNode && bloomZone) k |= BLOOM;
    if (post.ao && aoNode && aoZone) k |= AO;
    if (post.grade) k |= GRADE;
    if (post.aa && fxaaFn && !msaa) k |= FXAA;
    return k;
  }

  const size = new THREE.Vector2();
  function tune(key) {
    const alt = app.state.altKm, P = post.params, city = app.city;
    const inCity = !!(city && city.ready && city.group && city.group.visible);
    const day = clamp((inCity ? city.day : app.state.dayAtCamera) ?? 1, 0, 1);
    if (key & BLOOM) {
      const fade = 1 - smooth01((alt - 25) / 25);     // gone by 50 km
      bloomNode.strength.value = (P.bloomNight + (P.bloomDay - P.bloomNight) * day) * fade;
      // by day only glints, lightning and the Sun are brighter than lit walls; at night lamps and windows are
      bloomNode.threshold.value = P.thresholdNight + (P.thresholdDay - P.thresholdNight) * day;
      bloomNode.radius.value = P.bloomRadius;
      bloomNode.smoothWidth.value = P.bloomSoftness;
      uBloomMax.value = Math.max(0.01, P.bloomMax);
    }
    if (key & AO) {
      aoNode.radius.value = clamp(alt * P.aoRadiusPerKm, P.aoRadiusMin, P.aoRadiusMax);
      uAO.value = P.aoStrength * (1 - smooth01((alt - 2.2) / 0.8));   // fades out before it is switched off
      uAOTexel.value.set(1 / Math.max(1, Math.round(size.x * aoNode.resolutionScale)), 1 / Math.max(1, Math.round(size.y * aoNode.resolutionScale)));
    }
    uContrast.value = P.contrast; uSaturation.value = P.saturation; uVignette.value = P.vignette;
  }

  // ---- failure handling -----------------------------------------------------------------------
  let failed = false, activeKey = -1, watch = 0, usedPost = false;
  let prevConsole = null, hooked = false;
  function consoleTap(type, message, ...params) {
    if (prevConsole) prevConsole(type, message, ...params);
    else {
      // what three does itself when no console function is set
      const fn = console[type] || console.log, st = params[0];
      if (st && st.isStackTrace) fn.call(console, st.getError(message)); else fn.call(console, message, ...params);
    }
    if (type !== 'error' || failed) return;
    // a shader of a post pass failed to build (three draws nothing for it instead of throwing)
    if ((inPost && inScene === 0) || POST_PIPELINE.test(String(message))) fail(String(message));
  }
  function startWatch() {
    watch = WATCH_FRAMES;
    ls.set(TRYING, '1');
    if (!hooked) { prevConsole = THREE.getConsoleFunction(); THREE.setConsoleFunction(consoleTap); hooked = true; }
  }
  function endWatch() {
    watch = 0;
    ls.del(TRYING);
    if (hooked) { if (THREE.getConsoleFunction() === consoleTap) THREE.setConsoleFunction(prevConsole); hooked = false; }
  }
  function fail(why) {
    if (failed) return;
    failed = true;
    post.available = false;
    post.active = '';
    post.enabled = false; save();                    // start plain next time; the button tries again
    console.error('[post] cinematic rendering disabled for this session, back to the plain renderer:', why);
    endWatch();
    syncButton();
  }
  window.addEventListener('pagehide', () => ls.del(TRYING));
  device?.lost?.then((info) => {
    if (info?.reason === 'destroyed' || !usedPost) return;
    post.enabled = false; save();                    // be careful next time; the button turns it back on
  }).catch(() => {});

  // ---- the frame ------------------------------------------------------------------------------
  const baseRender = app.render;
  const saved = {};
  let lastFrame = -1;

  app.render = function renderWithPost() {
    if (failed || !post.enabled) { post.active = ''; return baseRender(); }
    const key = wantedKey();
    renderer.getDrawingBufferSize(size);
    if (key === 0 || size.x < 160 || size.y < 160) { post.active = ''; return baseRender(); }

    if (probe === 1) {
      // the scene pass keeps raising GPU errors: does the plain renderer raise them too?
      probe = 2;
      post.active = '';
      device.pushErrorScope('validation');
      try { return baseRender(); } finally {
        device.popErrorScope().then((err) => {
          if (err) console.warn('[post] the scene itself raises GPU validation errors (not a post effect):', sceneErr);
          else fail('GPU validation error in the scene pass only: ' + sceneErr);
        }).catch(() => {});
      }
    }

    // the pass nodes draw once per renderer frame; a frame run by hand (app.pump) has to start one itself
    if (renderer.info.frame === lastFrame) {
      try { renderer.updateFrame(); } catch { post.active = ''; return baseRender(); }
    }
    lastFrame = renderer.info.frame;

    let snap = false, xr = false;
    scoped = false;
    try {
      if (key !== activeKey) {
        pipeline.outputNode = graph(key);
        pipeline.needsUpdate = true;
        activeKey = key;
        startWatch();
      }
      post.active = describe(key);
      tune(key);

      THREE.RendererUtils.saveRendererState(renderer, saved);
      saved.override = scene.overrideMaterial; saved.mask = camera.layers.mask;
      xr = renderer.xr.enabled;
      snap = true;

      if (watch > 0 && device) { device.pushErrorScope('validation'); scoped = true; }
      inPost = true;
      pipeline.render();
      usedPost = true;
    } catch (e) {
      fail(e);
    } finally {
      inPost = false; inScene = 0;
      if (scoped) {
        scoped = false;
        device.popErrorScope().then((err) => { if (err) fail('GPU validation error: ' + err.message); }).catch(() => {});
      }
    }

    if (failed) {
      // put back whatever an aborted pipeline left behind, then draw this frame the plain way
      activeKey = -1;
      if (snap) {
        try {
          THREE.RendererUtils.restoreRendererState(renderer, saved);
          scene.overrideMaterial = saved.override; camera.layers.mask = saved.mask;
          renderer.xr.enabled = xr;
        } catch { /* nothing more to do */ }
      }
      return baseRender();
    }
    if (watch > 0 && --watch === 0) endWatch();
  };

  syncButton();
}
