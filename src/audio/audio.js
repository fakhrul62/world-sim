// Procedural soundscape (WebAudio only, no samples). Continuous layers follow the simulation
// state around the view centre ten times a second; one-shot events are panned and attenuated
// by distance. Nothing here may throw: sound is optional.
import { h, icon, registerIcon } from '../ui/dom.js';

const TICK_MS = 100;
const MAX_SAMPLE = 200;          // vehicles / people looked at per tick
const SHOTS_PER_SEC = 8;

const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const rnd = (a, b) => a + Math.random() * (b - a);
const sstep = (a, b, x) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };

// full below 150 m, half at 500 m, ~5% at 2.5 km, nothing above 4.5 km
function altGain(alt) {
  if (alt <= 150) return 1;
  return (1 / (1 + Math.pow((alt - 150) / 350, 1.6))) * (1 - sstep(2500, 4500, alt));
}

// how much drivers lean on the horn here (1 = South Asia)
function honkiness(lat, lon) {
  if (lat > 5 && lat < 37 && lon > 60 && lon < 98) return 1;
  if (lat > -11 && lat < 30 && lon >= 98 && lon < 127) return 0.5;
  if (lat > -35 && lat < 38 && lon > -20 && lon <= 60) return 0.4;
  if (lat > -56 && lat < 30 && lon > -118 && lon < -34) return 0.3;
  return 0.1;
}

// distance (m) at which each one-shot has lost about 40% of its level
const REF = { thunder: 2500, collapse: 500, crash: 260, glass: 160, tree: 220, clang: 240, splash: 180, horn: 220 };
const ALIAS = { pole: 'clang', wreck: 'crash', bell: 'horn' };

export function setupAudio(app) {
  const AC = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null;
  if (!AC) {
    app.audio = { ctx: null, muted: true, volume: 0, setMuted() {}, setVolume() {}, play() { return false; } };
    return;
  }

  let muted = false;
  try { muted = localStorage.getItem('ws.sound') === 'off'; } catch { /* private mode */ }
  let volume = 0.7;
  const vol = () => Math.pow(volume, 1.5);

  let ctx = null, failed = false, timer = 0, master = null;
  const B = {};                          // shared noise buffers
  const bus = {};                        // cityNode / wxNode / fxNode + smoothed handles
  const L = {};                          // layers: { name: { handle... } }
  let cur = null;                        // the city whose events we accept
  const hooked = new WeakSet();
  const lis = { ok: false, x: 0, z: 0, alt: 0, h: 0 };
  const sp = { d: 0, pan: 0, att: 1, cut: 18000 };
  const queue = [], recent = [];
  let tokens = SHOTS_PER_SEC, voices = 0, lastTick = 0, tickNo = 0, warned = false;
  let carPhase = 0, pplPhase = 0, lastThunderAt = -1e9, lastHornSfx = -1e9, lastFlash = 0, lakeK = 0;
  const ema = { mov: 0, stop: 0, spd: 0, ppl: 0 };
  const flowTmp = { vx: 0, vz: 0, depth: 0 };
  let honker = null, honk = 0.1;

  // ---- small graph helpers ---------------------------------------------------------------
  const G = (v = 0) => { const g = ctx.createGain(); g.gain.value = v; return g; };
  const bq = (type, f, q = 0.707) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; return b; };
  const noise = (buf, rate = 1) => {
    const s = ctx.createBufferSource(); s.buffer = buf; s.loop = true; s.playbackRate.value = rate;
    s.start(0, Math.random() * Math.max(0.01, buf.duration - 0.1));
    return s;
  };
  const osc = (type, f) => { const o = ctx.createOscillator(); o.type = type; o.frequency.value = f; o.start(); return o; };
  const chain = (...n) => { for (let i = 0; i < n.length - 1; i++) n[i].connect(n[i + 1]); return n[n.length - 1]; };
  const lfo = (type, f, depth, param) => { const o = osc(type, f), d = G(depth); o.connect(d); d.connect(param); return o; };
  const H = (param) => ({ p: param, v: NaN });
  // smoothed parameter move; skips calls that would not change anything audible
  function aim(hd, v, tc = 0.25) {
    if (!hd || !Number.isFinite(v)) return;
    if (Math.abs(v - hd.v) < 1e-4 + Math.abs(hd.v) * 0.01) return;
    hd.v = v;
    try { hd.p.setTargetAtTime(v, ctx.currentTime, tc); } catch { /* ignore */ }
  }
  const safe = (name, fn) => { try { return fn(); } catch (e) { console.warn('audio: layer "' + name + '" unavailable', e); return null; } };

  // ---- buffers -----------------------------------------------------------------------------
  function makeBuffers() {
    const sr = ctx.sampleRate;
    // noise loop with a short constant-power seam so the loop point does not click
    const mk = (seconds, fill) => {
      const n = Math.floor(sr * seconds), fade = Math.floor(sr * 0.05);
      const raw = new Float32Array(n + fade);
      fill(raw);
      const buf = ctx.createBuffer(1, n, sr), d = buf.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < n; i++) {
        let v = raw[i];
        if (i < fade) { const k = i / fade; v = v * Math.sqrt(k) + raw[n + i] * Math.sqrt(1 - k); }
        d[i] = v; sum += v * v;
      }
      const s = 0.25 / (Math.sqrt(sum / n) || 1);       // every noise buffer has RMS 0.25
      for (let i = 0; i < n; i++) d[i] *= s;
      return buf;
    };
    B.white = mk(2, (a) => { for (let i = 0; i < a.length; i++) a[i] = Math.random() * 2 - 1; });
    B.pink = mk(4, (a) => {
      let b0 = 0, b1 = 0, b2 = 0;
      for (let i = 0; i < a.length; i++) {
        const w = Math.random() * 2 - 1;
        b0 = 0.99765 * b0 + w * 0.0990460; b1 = 0.96300 * b1 + w * 0.2965164; b2 = 0.57000 * b2 + w * 1.0526913;
        a[i] = b0 + b1 + b2 + w * 0.1848;
      }
    });
    B.brown = mk(4, (a) => { let b = 0; for (let i = 0; i < a.length; i++) { b = (b + 0.02 * (Math.random() * 2 - 1)) / 1.02; a[i] = b; } });
    // sparse ticks: single rain drops, debris clatter, glass tinkle
    const n = Math.floor(sr * 3), buf = ctx.createBuffer(1, n, sr), d = buf.getChannelData(0), k = sr / 48000;
    for (let c = 0; c < 110; c++) {
      const len = Math.floor(rnd(40, 260) * k), pos = Math.floor(Math.random() * (n - len - 2)), amp = Math.pow(rnd(0.2, 1), 2);
      for (let j = 0; j < len; j++) d[pos + j] += (Math.random() * 2 - 1) * amp * Math.exp((-5 * j) / len);
    }
    let peak = 0;
    for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(d[i]));
    for (let i = 0; i < n; i++) d[i] *= 0.9 / (peak || 1);
    B.clicks = buf;
  }

  // ---- graph -------------------------------------------------------------------------------
  function buildGraph() {
    master = G(muted ? 0 : vol());
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16; comp.knee.value = 12; comp.ratio.value = 6; comp.attack.value = 0.004; comp.release.value = 0.3;
    chain(master, comp, G(0.8), ctx.destination);       // 0.8: the compressor adds make-up gain

    bus.cityNode = G(0); bus.cityNode.connect(master); bus.city = H(bus.cityNode.gain);
    bus.wxNode = G(0); bus.wxNode.connect(master); bus.wx = H(bus.wxNode.gain);
    bus.fxNode = G(1); bus.fxNode.connect(master);
    makeBuffers();

    L.traffic = safe('traffic', () => {
      const rough = G(1);                                 // congested idling engines chug
      rough.connect(bus.cityNode);
      const rlp = bq('lowpass', 140), rg = G(0);
      chain(noise(B.brown, 0.8), rlp, rg, rough);
      const olp = bq('lowpass', 120), og = G(0);
      osc('sawtooth', 46).connect(olp); osc('sawtooth', 61.5).connect(olp);
      chain(olp, og, rough);
      const depth = G(0), lf = osc('sine', 9);
      lf.connect(depth); depth.connect(rough.gain);
      const hbp = bq('bandpass', 1500, 0.5), hg = G(0);
      chain(noise(B.pink, 1.1), hbp, hg, bus.cityNode);
      return { rum: H(rg.gain), rlp: H(rlp.frequency), eng: H(og.gain), chug: H(depth.gain), chugF: H(lf.frequency), hiss: H(hg.gain), hbp: H(hbp.frequency) };
    });

    L.crowd = safe('crowd', () => {
      const src = noise(B.pink, 0.9), am = G(0.7), out = G(0);
      const f1 = bq('bandpass', 520, 1.1), f2 = bq('bandpass', 1350, 1.4), f3 = bq('bandpass', 2400, 1.6), g3 = G(0.4);
      src.connect(f1); src.connect(f2); src.connect(f3);
      f1.connect(am); f2.connect(am); chain(f3, g3, am);
      lfo('sine', 2.7, 0.2, am.gain); lfo('sine', 4.3, 0.12, am.gain);    // syllable-rate babble
      chain(am, out, bus.cityNode);
      return { out: H(out.gain) };
    });

    L.insects = safe('insects', () => {
      const out = G(0);
      out.connect(bus.cityNode);
      for (const [f, trill, phrase] of [[4300, 31, 2.1], [4720, 27, 1.6]]) {
        const a1 = G(0.5), a2 = G(0.5);
        chain(osc('sine', f), a1, a2, out);
        lfo('triangle', trill, 0.5, a1.gain); lfo('sine', phrase, 0.5, a2.gain);
      }
      chain(noise(B.white, 1), bq('bandpass', 6800, 5), G(0.5), out);
      return { out: H(out.gain) };
    });

    L.wind = safe('wind', () => {
      const bp = bq('bandpass', 400, 0.8), wg = G(0);
      chain(noise(B.pink, 0.9), bp, wg, bus.wxNode);
      const bg = G(0);
      chain(noise(B.brown, 1.1), bq('lowpass', 220), bg, bus.wxNode);
      const src = noise(B.white, 0.8), hg = G(0);
      const h1 = bq('bandpass', 480, 14), h2 = bq('bandpass', 760, 14);
      src.connect(h1); src.connect(h2); h1.connect(hg); h2.connect(hg); hg.connect(bus.wxNode);
      return { gain: H(wg.gain), freq: H(bp.frequency), q: H(bp.Q), body: H(bg.gain), howl: H(hg.gain), h1: H(h1.frequency), h2: H(h2.frequency) };
    });

    L.rain = safe('rain', () => {
      const hp = bq('highpass', 4000, 0.6), lp = bq('lowpass', 9000, 0.6), rg = G(0);
      chain(noise(B.white, 1), hp, lp, rg, bus.wxNode);
      const drops = noise(B.clicks, 1), dg = G(0);
      chain(drops, bq('bandpass', 3200, 0.7), dg, bus.wxNode);
      const src = noise(B.white, 1.2), fg = G(0);
      const r1 = bq('bandpass', 2300, 4), r2 = bq('bandpass', 880, 3);    // tin roofs ring
      src.connect(r1); src.connect(r2); r1.connect(fg); r2.connect(fg); fg.connect(bus.wxNode);
      return { gain: H(rg.gain), hp: H(hp.frequency), lp: H(lp.frequency), drops: H(dg.gain), rate: H(drops.playbackRate), roof: H(fg.gain) };
    });

    L.water = safe('water', () => {
      const bp = bq('bandpass', 800, 0.6), fg = G(0);
      chain(noise(B.pink, 1.2), bq('highpass', 250), bp, fg, bus.cityNode);
      const am = G(0.5), lg = G(0);
      chain(noise(B.brown, 1.4), bq('lowpass', 450), am, lg, bus.cityNode);
      lfo('sine', 0.31, 0.3, am.gain); lfo('sine', 0.53, 0.2, am.gain);
      return { flood: H(fg.gain), freq: H(bp.frequency), lap: H(lg.gain) };
    });

    L.storm = safe('storm', () => {
      const sg = G(0);
      chain(noise(B.brown, 0.5), bq('lowpass', 85), sg, bus.wxNode);
      const am = G(0.75), tg = G(0);
      chain(noise(B.brown, 0.9), bq('lowpass', 320), am);
      chain(noise(B.pink, 0.7), bq('bandpass', 170, 1), am);
      lfo('sine', 13, 0.25, am.gain);                     // the freight-train chug of a tornado
      let last = chain(am, tg), pan = null;
      if (ctx.createStereoPanner) { const p = ctx.createStereoPanner(); last.connect(p); last = p; pan = H(p.pan); }
      last.connect(bus.wxNode);
      return { rumble: H(sg.gain), tornado: H(tg.gain), pan };
    });

    L.space = safe('space', () => {
      const out = G(0);
      out.connect(master);
      const parts = [];
      for (const f of [55, 55.4, 82.6, 164.9, 247.6]) { const g = G(0.2); chain(osc('sine', f), g, out); parts.push(H(g.gain)); }
      chain(noise(B.brown, 0.4), bq('lowpass', 110), G(0.6), out);
      return { out: H(out.gain), parts };
    });
  }

  // ---- one-shot building blocks ------------------------------------------------------------
  function env(param, t, peak, attack, dur) {
    param.setValueAtTime(0.0001, t);
    param.linearRampToValueAtTime(Math.max(0.0002, peak), t + attack);
    param.exponentialRampToValueAtTime(0.0001, t + Math.max(attack + 0.02, dur));
  }
  // filtered noise burst with an attack / decay envelope
  function burst(out, buf, t, dur, o) {
    const s = ctx.createBufferSource(); s.buffer = buf; s.loop = true;
    if (o.rate) s.playbackRate.value = o.rate;
    const gn = G(0);
    let n = s;
    if (o.type) {
      const f = bq(o.type, o.f, o.q ?? 0.7);
      if (o.f1) { f.frequency.setValueAtTime(o.f, t); f.frequency.exponentialRampToValueAtTime(o.f1, t + dur); }
      n.connect(f); n = f;
    }
    n.connect(gn); gn.connect(out);
    env(gn.gain, t, o.gain, o.attack ?? 0.004, dur);
    s.start(t, Math.random() * Math.max(0.01, buf.duration - 0.1)); s.stop(t + dur + 0.05);
  }
  // a few oscillators sharing one envelope (struck: decays; sustain: held like a horn)
  function tones(out, t, freqs, o) {
    const gn = G(0);
    let dst = gn;
    if (o.lp) { dst = bq('lowpass', o.lp, 0.6); dst.connect(gn); }
    gn.connect(out);
    const dur = o.dur, att = o.attack ?? (o.sustain ? 0.012 : 0.003);
    if (o.sustain) {
      gn.gain.setValueAtTime(0.0001, t);
      gn.gain.linearRampToValueAtTime(o.gain, t + att);
      gn.gain.setValueAtTime(o.gain, t + Math.max(att + 0.005, dur - 0.04));
      gn.gain.linearRampToValueAtTime(0.0001, t + Math.max(att + 0.03, dur));
    } else env(gn.gain, t, o.gain, att, dur);
    for (let i = 0; i < freqs.length; i++) {
      const os = ctx.createOscillator(); os.type = o.type || 'sine';
      os.frequency.setValueAtTime(freqs[i], t);
      if (o.bend) os.frequency.exponentialRampToValueAtTime(freqs[i] * o.bend, t + dur);
      os.connect(dst); os.start(t); os.stop(t + dur + 0.08);
    }
  }

  // gain -> (dulling low-pass) -> (pan) -> bus; released by a timer once the sound is over
  function voice(gain, pan, cut, dest) {
    const input = G(gain);
    let node = input;
    if (cut < 15000) { const lp = bq('lowpass', cut, 0.5); node.connect(lp); node = lp; }
    if (pan && ctx.createStereoPanner) { const p = ctx.createStereoPanner(); p.pan.value = clamp(pan, -1, 1); node.connect(p); node = p; }
    node.connect(dest);
    voices++;
    return { input, tail: node };
  }
  function release(v, seconds) {
    setTimeout(() => { voices = Math.max(0, voices - 1); try { v.tail.disconnect(); } catch { /* gone */ } }, Math.max(0.1, seconds) * 1000);
  }

  // where a sound at (x, z) sits relative to the listener -> sp { d, pan, att, cut }
  function spatial(x, z, ref, useAlt) {
    let d = 0, pan = 0;
    if (lis.ok && Number.isFinite(x) && Number.isFinite(z)) {
      const dx = x - lis.x, dz = z - lis.z, hd = Math.hypot(dx, dz);
      // heading h looks along (sin h, -cos h); screen-right is (cos h, sin h) in (x east, z south)
      pan = clamp((dx * Math.cos(lis.h) + dz * Math.sin(lis.h)) / (hd + 60), -1, 1) * 0.85;
      d = useAlt ? Math.hypot(hd, lis.alt) : hd;
    }
    sp.d = d; sp.pan = pan;
    sp.att = Math.pow(1 + (d / ref) * (d / ref), -0.75);
    sp.cut = clamp(18000 / (1 + d / (ref * 0.6)), 400, 18000);
  }

  // ---- one-shot synths: (out, t, q) -> duration in seconds ----------------------------------
  const SYNTH = {
    thunder(out, t, q) {
      const near = 1 / (1 + (q.d / 500) * (q.d / 500));
      if (near > 0.05) {                                  // the crack only carries a few hundred metres
        burst(out, B.white, t, 0.35, { type: 'highpass', f: 900, gain: 0.9 * near, attack: 0.003 });
        burst(out, B.white, t + rnd(0.04, 0.09), 0.25, { type: 'bandpass', f: 2200, q: 0.8, gain: 0.5 * near, attack: 0.002 });
      }
      const dur = rnd(3.5, 6.5) + Math.min(3, q.d / 800);
      const s = ctx.createBufferSource(); s.buffer = B.brown; s.loop = true; s.playbackRate.value = rnd(0.7, 1.2);
      const lp = bq('lowpass', 90 + 500 * near), gn = G(0), e = gn.gain;
      lp.frequency.setValueAtTime(90 + 500 * near, t); lp.frequency.exponentialRampToValueAtTime(60, t + dur);
      chain(s, lp, gn, out);
      let lvl = 1.3;
      e.setValueAtTime(0.0001, t);
      e.linearRampToValueAtTime(lvl, t + 0.06 + 0.3 * (1 - near));
      for (let tt = t + 0.45; tt < t + dur - 0.8; tt += rnd(0.25, 0.85)) {   // rolling: uneven swells that die away
        lvl *= rnd(0.6, 0.95);
        e.linearRampToValueAtTime(Math.max(0.002, lvl * rnd(0.45, 1.25)), tt);
      }
      e.linearRampToValueAtTime(0.0001, t + dur);
      s.start(t, Math.random() * 3); s.stop(t + dur + 0.1);
      return dur;
    },
    collapse(out, t) {
      const dur = rnd(2.4, 3.6);
      burst(out, B.brown, t, dur, { type: 'lowpass', f: 300, f1: 80, gain: 1.5, attack: 0.3 });
      burst(out, B.pink, t + 0.1, dur * 0.7, { type: 'bandpass', f: 700, q: 0.6, gain: 0.5, attack: 0.25 });
      burst(out, B.clicks, t + 0.15, dur * 0.8, { type: 'bandpass', f: rnd(1400, 2600), q: 0.7, gain: 0.9, attack: 0.3, rate: 1.3 });
      burst(out, B.clicks, t + 0.6, dur * 0.6, { type: 'lowpass', f: 900, gain: 0.9, attack: 0.2, rate: 0.5 });
      return dur + 0.7;
    },
    crash(out, t) {
      const f0 = rnd(380, 620);
      burst(out, B.white, t, 0.35, { type: 'bandpass', f: rnd(1800, 3200), q: 0.8, gain: 0.8, attack: 0.002 });
      burst(out, B.brown, t, 0.3, { type: 'lowpass', f: 180, gain: 1.2, attack: 0.004 });
      tones(out, t, [f0, f0 * 2.27, f0 * 3.58, f0 * 5.19], { type: 'triangle', dur: rnd(0.35, 0.7), gain: 0.12, attack: 0.002 });
      burst(out, B.clicks, t + 0.08, 0.6, { type: 'highpass', f: 2500, gain: 0.5, rate: 1.6 });
      return 0.9;
    },
    glass(out, t) {
      const f0 = rnd(2800, 4200);
      burst(out, B.white, t, 0.12, { type: 'highpass', f: 3500, gain: 0.7, attack: 0.002 });
      tones(out, t, [f0, f0 * 1.47, f0 * 2.09, f0 * 2.71], { dur: 0.35, gain: 0.05, attack: 0.002 });
      burst(out, B.clicks, t + 0.05, 0.7, { type: 'highpass', f: 5000, gain: 0.6, rate: 2.2 });
      return 0.9;
    },
    tree(out, t) {
      let tc = t;
      for (let i = 0; i < 3; i++) {
        burst(out, B.white, tc, 0.07, { type: 'bandpass', f: rnd(1200, 2400), q: 1.2, gain: 0.8, attack: 0.002 });
        tc += rnd(0.07, 0.2);
      }
      burst(out, B.pink, t + 0.15, 0.9, { type: 'bandpass', f: 3200, q: 0.5, gain: 0.35, attack: 0.3 });   // leaves
      tones(out, t + 0.75, [70], { dur: 0.3, gain: 0.9, bend: 0.55, attack: 0.005 });
      burst(out, B.brown, t + 0.75, 0.3, { type: 'lowpass', f: 160, gain: 1.0, attack: 0.005 });
      return 1.4;
    },
    clang(out, t) {
      const f0 = rnd(260, 380), dur = rnd(0.9, 1.5);
      tones(out, t, [f0, f0 * 2.76, f0 * 5.4, f0 * 8.93], { dur, gain: 0.14, attack: 0.002 });
      burst(out, B.white, t, 0.05, { type: 'bandpass', f: 3000, q: 0.8, gain: 0.6, attack: 0.001 });
      burst(out, B.brown, t, 0.2, { type: 'lowpass', f: 200, gain: 0.6, attack: 0.004 });
      return dur + 0.1;
    },
    splash(out, t) {
      burst(out, B.white, t, 0.6, { type: 'bandpass', f: 2200, f1: 600, q: 0.7, gain: 0.7, attack: 0.015 });
      burst(out, B.brown, t, 0.25, { type: 'lowpass', f: 250, gain: 0.8, attack: 0.005 });
      burst(out, B.clicks, t + 0.1, 0.5, { type: 'highpass', f: 3000, gain: 0.3, rate: 1.5 });
      return 0.8;
    },
    horn(out, t, q) {
      const v = q.variant || 'car';
      if (v === 'bell') {                                 // cycle-rickshaw bell
        const f = rnd(2100, 2700), n = 2 + ((Math.random() * 3) | 0);
        for (let i = 0; i < n; i++) tones(out, t + i * 0.13, [f, f * 1.505, f * 2.76], { dur: 0.3, gain: 0.1, attack: 0.002 });
        return n * 0.13 + 0.4;
      }
      if (v === 'bus') {
        const f = rnd(270, 320), d = rnd(0.45, 0.9);
        tones(out, t, [f, f * 1.26, f * 2.01], { type: 'sawtooth', dur: d, gain: 0.11, sustain: true, lp: 1700 });
        return d + 0.1;
      }
      if (v === 'bike') {
        const f = rnd(560, 700), n = 1 + ((Math.random() * 3) | 0);
        for (let i = 0; i < n; i++) tones(out, t + i * 0.14, [f, f * 1.2], { type: 'square', dur: 0.09, gain: 0.07, sustain: true, lp: 2600 });
        return n * 0.14 + 0.1;
      }
      if (v === 'cng') {                                  // auto-rickshaw: thin, nasal, impatient
        const f = rnd(470, 540), n = 1 + ((Math.random() * 3) | 0);
        for (let i = 0; i < n; i++) tones(out, t + i * 0.22, [f, f * 1.035, f * 2], { type: 'sawtooth', dur: 0.16, gain: 0.08, sustain: true, lp: 2200 });
        return n * 0.22 + 0.1;
      }
      const f = rnd(390, 480), d = Math.random() < 0.3 ? rnd(0.5, 1.0) : rnd(0.12, 0.3), n = Math.random() < 0.35 ? 2 : 1;
      for (let i = 0; i < n; i++) tones(out, t + i * (d + 0.09), [f, f * 1.19], { type: 'square', dur: d, gain: 0.09, sustain: true, lp: 2400 });
      return n * (d + 0.09) + 0.1;
    },
  };

  // ---- one-shot queue (rate-limited, loudest first) -----------------------------------------
  function enqueue(kind, o = {}) {
    if (!ctx || muted || ctx.state !== 'running') return false;
    kind = ALIAS[kind] || kind;
    if (!SYNTH[kind]) return false;
    if (app.clock?.paused && !o.force) return false;
    const nowMs = performance.now();
    const x = num(o.x, NaN), z = num(o.z, NaN), gain = clamp(num(o.gain, 0.7), 0, 1.5);
    if (kind === 'thunder') { if (nowMs - lastThunderAt < 300) return false; lastThunderAt = nowMs; }
    // the same thing is often announced twice (its own event plus an 'sfx'): keep one
    for (const q of queue) {
      if (q.kind === kind && Math.abs(q.x - x) + Math.abs(q.z - z) < 50) { q.gain = Math.max(q.gain, gain); return true; }
    }
    for (let i = recent.length - 1; i >= 0; i--) {
      const r = recent[i];
      if (nowMs - r.t > 400) { recent.splice(i, 1); continue; }
      if (r.kind === kind && Math.abs(r.x - x) + Math.abs(r.z - z) < 50) return false;
    }
    if (queue.length >= 64) return false;
    queue.push({ kind, x, z, gain, variant: o.variant, delay: Math.max(0, num(o.delay)), force: !!o.force, eff: 0, d: 0, pan: 0, cut: 18000 });
    return true;
  }

  function flush(dt, paused) {
    tokens = Math.min(SHOTS_PER_SEC, tokens + SHOTS_PER_SEC * dt);
    if (!queue.length) return;
    const nowMs = performance.now();
    for (const q of queue) {
      if (paused && !q.force) { q.eff = 0; continue; }      // a paused world makes no noise
      spatial(q.x, q.z, REF[q.kind] || 220, true);
      q.d = sp.d; q.pan = sp.pan; q.cut = sp.cut; q.eff = q.gain * sp.att;
    }
    queue.sort((a, b) => b.eff - a.eff);
    for (const q of queue) {
      if (tokens < 1 || q.eff < 0.004 || voices >= 36) break;   // over budget: the quietest are dropped
      tokens -= 1;
      if (recent.length < 32) recent.push({ kind: q.kind, x: q.x, z: q.z, t: nowMs });
      try {
        const delay = Math.min(q.kind === 'thunder' ? 9 : 5, q.d / 340) + q.delay;   // sound takes its time
        const v = voice(q.eff, q.pan, q.cut, bus.fxNode);
        let dur = 1;
        try { dur = SYNTH[q.kind](v.input, ctx.currentTime + 0.03 + delay, q) || 1; } finally { release(v, delay + dur + 0.4); }
      } catch { /* a failed one-shot is not worth a log line */ }
    }
    queue.length = 0;
  }

  // per-city event wiring; city.on has no off(), so old cities are ignored through `cur`
  function hook(city) {
    if (!city || typeof city.on !== 'function') return;
    cur = city;
    honk = honkiness(num(city.lat), num(city.lon));
    ema.mov = ema.stop = ema.spd = ema.ppl = 0; lakeK = 0; lastFlash = 0;
    if (hooked.has(city)) return;
    hooked.add(city);
    const on = (ev, fn) => { try { city.on(ev, (d) => { if (city !== cur) return; try { fn(d || {}); } catch { /* ignore */ } }); } catch { /* ignore */ } };
    on('lightning', (d) => enqueue('thunder', { x: d.x, z: d.z, gain: clamp(num(d.power, 1), 0.3, 1.4) }));
    on('collapse', (d) => { const b = d.building; enqueue('collapse', { x: b?.cx, z: b?.cz, gain: clamp(0.55 + (num(b?.area) * num(b?.h)) / 40000, 0.55, 1.1) }); });
    on('carWreck', (d) => enqueue('crash', { x: d.car?.x, z: d.car?.z, gain: 0.8 }));
    on('treeFell', (d) => enqueue('tree', { x: d.tree?.x, z: d.tree?.z, gain: 0.6 }));
    on('poleDown', (d) => enqueue('clang', { x: d.x, z: d.z, gain: 0.6 }));
    on('sfx', (d) => {
      if (d.kind === 'horn') { const n = performance.now(); if (n - lastHornSfx < 180) return; lastHornSfx = n; }
      enqueue(d.kind, { x: d.x, z: d.z, gain: num(d.gain, 0.7), variant: d.variant });
    });
  }

  // ---- ambient scheduled bits ---------------------------------------------------------------
  function hornVariant(carKind) {
    if (carKind === 'bus' || carKind === 'truck') return 'bus';
    if (carKind === 'cng' || carKind === 'auto' || carKind === 'tuktuk') return 'cng';
    if (carKind === 'rickshaw' || carKind === 'bicycle') return 'bell';
    if (carKind === 'motorbike' || carKind === 'motorcycle' || carKind === 'bike' || carKind === 'scooter') return 'bike';
    if (carKind === 'car' || carKind === 'suv') return 'car';
    const r = Math.random();                              // no particular vehicle: a local mix
    if (honk >= 1) return r < 0.35 ? 'car' : r < 0.5 ? 'bus' : r < 0.7 ? 'bell' : r < 0.85 ? 'bike' : 'cng';
    return r < 0.72 ? 'car' : r < 0.86 ? 'bus' : 'bike';
  }
  function chatterHorn(x, z, variant) {
    if (voices >= 24) return;
    spatial(x, z, 160, false);                            // the city bus already handles camera height
    const g = rnd(0.35, 1) * sp.att;
    if (g < 0.01) return;
    const v = voice(g, sp.pan, sp.cut, bus.cityNode);
    let dur = 1;
    try { dur = SYNTH.horn(v.input, ctx.currentTime + 0.02 + Math.random() * 0.1, { variant }); } finally { release(v, dur + 0.4); }
  }
  function chirp(busy) {
    if (voices >= 26) return;
    const v = voice(rnd(0.3, 1), rnd(-0.8, 0.8), 18000, bus.cityNode);
    let len = 1;
    try {
      const t0 = ctx.currentTime + 0.02;
      const o = ctx.createOscillator(), gn = G(0);
      o.type = 'sine'; o.connect(gn); gn.connect(v.input);
      const n = 1 + ((Math.random() * (busy ? 7 : 4)) | 0), base = rnd(2300, 5200), style = Math.random();
      let t = t0;
      for (let i = 0; i < n; i++) {
        const d = rnd(0.04, 0.12), f = base * rnd(0.85, 1.2);
        const f1 = f * (style < 0.4 ? rnd(1.15, 1.6) : style < 0.8 ? rnd(0.6, 0.85) : 1.01);
        o.frequency.setValueAtTime(f, t); o.frequency.exponentialRampToValueAtTime(f1, t + d);
        gn.gain.setValueAtTime(0.0001, t); gn.gain.linearRampToValueAtTime(0.05, t + d * 0.3); gn.gain.linearRampToValueAtTime(0.0001, t + d);
        t += d + rnd(0.03, 0.12);
      }
      o.start(t0); o.stop(t + 0.05);
      len = t - t0;
    } finally { release(v, len + 0.3); }
  }

  // ---- the 10 Hz parameter update -----------------------------------------------------------
  const S = { city: null, fx: 0, fz: 0, alt: 0, day: 1, hour: 12, ws: 0, rain: 0, T: 0, dt: 0.1, calm: true };

  function upTraffic() {
    const { city, fx, fz } = S;
    const cars = city.traffic?.cars;
    let mov = 0, stop = 0, spd = 0, seen = 0;
    honker = null;
    if (Array.isArray(cars) && cars.length) {
      const n = cars.length, step = Math.max(1, Math.ceil(n / MAX_SAMPLE));
      carPhase = (carPhase + 1) % step;
      for (let i = carPhase; i < n; i += step) {
        const c = cars[i];
        if (!c) continue;
        const st = c.state;
        if (st === 'gone' || st === 'wreck' || st === 'held') continue;
        const dx = c.x - fx, dz = c.z - fz, d2 = dx * dx + dz * dz;
        if (!(d2 < 360000)) continue;                     // 600 m
        const w = 1 / (1 + d2 / 14400), v = Math.abs(c.v) || 0;
        if (v > 0.8) { mov += w; spd += w * v; }
        else if (st === 'drive' || st === undefined) { stop += w; if (d2 < 90000 && Math.random() * ++seen < 1) honker = c; }
      }
      mov *= step; stop *= step; spd *= step;
    }
    ema.mov += (mov - ema.mov) * 0.3; ema.stop += (stop - ema.stop) * 0.3; ema.spd += (spd - ema.spd) * 0.3;
    const avg = ema.mov > 0.05 ? ema.spd / ema.mov : 0;   // m/s
    const jam = ema.stop / (ema.stop + ema.mov + 1);
    const wet = clamp(S.rain / 20);                       // tyres hiss on wet asphalt
    const t = L.traffic;
    if (t) {
      const load = 1 - Math.exp(-(ema.mov + 0.6 * ema.stop) / 10);
      aim(t.rum, 0.55 * load);
      aim(t.rlp, 110 + avg * 6 + jam * 40);
      aim(t.eng, 0.05 * (1 - Math.exp(-(ema.stop + 0.4 * ema.mov) / 8)));
      aim(t.chug, 0.45 * jam);
      aim(t.chugF, 7 + jam * 6);
      aim(t.hiss, 0.3 * (1 - Math.exp(-ema.mov / 12)) * clamp(avg / 14) * (1 + 0.8 * wet));
      aim(t.hbp, 1300 + avg * 35 + wet * 900);
    }
    // horn chatter: impatience grows with the queue
    let rate = (0.02 + 0.23 * honk) * ema.stop + (0.002 + 0.028 * honk) * ema.mov;
    rate = Math.min(rate, 0.5 + 1.7 * honk) * (0.4 + 0.6 * S.day);
    if (rate > 0 && Math.random() < rate * S.dt) {
      if (honker && Math.random() < 0.75) chatterHorn(honker.x, honker.z, hornVariant(honker.kind));
      else chatterHorn(fx + rnd(-260, 260), fz + rnd(-260, 260), hornVariant(null));
    }
  }

  function upCrowd() {
    const { city, fx, fz } = S;
    const pp = city.people, list = pp?.list;
    let ppl = 0;
    if (Array.isArray(list) && list.length && pp.stats?.out !== 0) {
      const n = list.length, step = Math.max(1, Math.ceil(n / MAX_SAMPLE));
      pplPhase = (pplPhase + 1) % step;
      for (let i = pplPhase; i < n; i += step) {
        const p = list[i];
        if (!p || (p.state && p.state !== 'walk')) continue;
        const dx = p.x - fx, dz = p.z - fz, d2 = dx * dx + dz * dz;
        if (d2 < 160000) ppl += 1 / (1 + d2 / 8100);
      }
      ppl *= step;
    }
    ema.ppl += (ppl - ema.ppl) * 0.3;
    aim(L.crowd?.out, 0.32 * (1 - Math.exp(-ema.ppl / 14)) * (0.25 + 0.75 * S.day), 0.4);
  }

  function upNature() {
    const { city, day, hour } = S;
    const calm = S.calm;
    const flying = num(city.birds?.stats?.flying);
    // dawn chorus: the hour or so around first light
    const dawn = calm && day > 0.02 && day < 0.9 ? Math.exp(-Math.pow((hour - 5.9) / 0.9, 2)) : 0;
    let rate = 0;
    if (calm && day > 0.25 && flying > 0) rate = 0.25 + Math.min(1.2, flying / 40);
    rate += 3 * dawn;
    if (rate > 0 && Math.random() < rate * S.dt) chirp(dawn > 0.3);
    // crickets want a warm, quiet night
    const warm = 1 - sstep(34, 46, Math.abs(num(city.lat)));
    const night = clamp((0.25 - day) / 0.25);
    aim(L.insects?.out, 0.045 * night * warm * (S.rain < 8 && S.ws < 12 ? 1 : 0), 0.8);
  }

  function upWind() {
    const { ws, T } = S, w = L.wind;
    if (!w) return;
    const gust = 1 + 0.25 * Math.sin(T * 0.37 + 1.3) + 0.18 * Math.sin(T * 0.83) + 0.1 * Math.sin(T * 2.1);
    const k = Math.pow(clamp(ws / 35, 0, 1.5), 1.3);
    aim(w.gain, 0.9 * k * gust, 0.3);
    aim(w.body, 0.45 * k * (2 - gust), 0.4);
    aim(w.freq, clamp((180 + ws * 22) * (0.75 + 0.25 * gust), 80, 3000), 0.3);
    aim(w.q, 0.7 + clamp(ws / 45) * 0.9);
    const howl = clamp((ws - 25) / 25);
    aim(w.howl, 3 * howl * gust, 0.3);
    aim(w.h1, (420 + ws * 4) * (1 + 0.12 * Math.sin(T * 0.5)), 0.3);
    aim(w.h2, (690 + ws * 5) * (1 + 0.1 * Math.sin(T * 0.31 + 2)), 0.3);
  }

  function upRain() {
    const r = L.rain;
    if (!r) return;
    const k = S.rain > 0.2 ? Math.sqrt(clamp(S.rain / 150, 0, 1.5)) : 0;     // 2 mm/h -> 0.12, 50 -> 0.58, 150 -> 1
    aim(r.gain, 0.5 * Math.pow(k, 1.5), 0.35);
    aim(r.hp, 250 + 5000 * (1 - Math.min(1, k)) * (1 - Math.min(1, k)), 0.35);
    aim(r.lp, 7000 + 9000 * Math.min(1, k), 0.35);
    aim(r.drops, k > 0 ? 0.35 * Math.min(1, k * 4) * (1 - 0.6 * Math.min(1, k)) : 0, 0.35);
    aim(r.rate, 0.7 + 1.3 * Math.min(1, k), 0.5);
    aim(r.roof, 0.9 * k, 0.35);
  }

  function upWater() {
    const { city, fx, fz } = S, w = city.water, wl = L.water;
    if (!wl) return;
    let dep = 0, flow = 0;
    if (w && typeof w.depthAt === 'function') {
      for (let i = 0; i < 5; i++) {
        const x = fx + (i === 1 ? 50 : i === 2 ? -50 : 0), z = fz + (i === 3 ? 50 : i === 4 ? -50 : 0);
        const d = num(w.depthAt(x, z));
        if (d < 0.02) continue;
        dep += d;
        if (typeof w.flowAt === 'function') { const f = w.flowAt(x, z, flowTmp) || flowTmp; flow += Math.hypot(num(f.vx), num(f.vz)); }
      }
      dep /= 5; flow /= 5;
    }
    let level = Math.pow(clamp(dep / 0.5), 0.6) * (0.3 + 0.7 * clamp(flow / 1.2));
    level = Math.max(level, 0.15 * clamp((S.rain - 30) / 120));           // gutters run in a downpour
    aim(wl.flood, 0.55 * level, 0.4);
    aim(wl.freq, 500 + 900 * clamp(flow / 2), 0.4);
    if (tickNo % 10 === 0) {                              // open water nearby? (cheap, once a second)
      let n = 0;
      if (w?.perm && typeof w.cellOf === 'function') {
        const half = num(w.half, num(city.half));
        for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
          const x = fx + i * 90, z = fz + j * 90;
          if (Math.abs(x) < half && Math.abs(z) < half && w.perm[w.cellOf(x, z)]) n++;
        }
      }
      lakeK = n / 9;
    }
    aim(wl.lap, 0.3 * Math.min(1, lakeK * 2) * Math.min(1, 0.35 + S.ws / 10), 0.8);
  }

  function upStorm() {
    const { city, fx, fz, T } = S, st = L.storm;
    if (!st) return;
    const peak = num(city.weather?.peakWind);
    aim(st.rumble, 0.8 * clamp((peak - 30) / 35) * (0.8 + 0.2 * Math.sin(T * 0.6)), 0.5);
    const list = city.cyclones?.list || city.weather?.cyclones;
    let best = 0, pan = 0;
    if (Array.isArray(list)) {
      for (const s of list) {
        if (!s || !(s.type === 'tornado' || s.kind === 'tornado' || s.tornado === true)) continue;
        const dx = num(s.x) - fx, dz = num(s.z) - fz, d = Math.hypot(dx, dz);
        const p = Math.pow(clamp(1 - d / 1400), 2) * clamp(num(s.strength, 1));
        if (p > best) { best = p; pan = clamp((dx * Math.cos(lis.h) + dz * Math.sin(lis.h)) / (d + 80), -1, 1) * 0.8; }
      }
    }
    aim(st.tornado, 1.2 * best, 0.3);
    if (st.pan) aim(st.pan, pan, 0.3);
  }

  const SECTIONS = [upTraffic, upCrowd, upNature, upWind, upRain, upWater, upStorm];

  function update() {
    if (!ctx || muted || ctx.state !== 'running') return;
    const nowMs = performance.now();
    const dt = clamp((nowMs - lastTick) / 1000, 0.02, 0.5);
    lastTick = nowMs; tickNo++;
    const T = nowMs / 1000;
    const city = app.city;
    if (city && city.ready && city !== cur) hook(city);
    const active = !!(city && city.ready && city === cur && city.group?.visible);
    const paused = !!app.clock?.paused;

    if (!active) {
      lis.ok = false;
      for (let i = queue.length - 1; i >= 0; i--) if (Number.isFinite(queue[i].x)) queue.splice(i, 1);   // no listener: only un-placed sounds (app.audio.play) survive
      flush(dt, paused);
      aim(bus.city, 0, 0.5); aim(bus.wx, 0, 0.5);
      const sp0 = L.space;
      if (sp0) {                                          // orbit: a barely-there drone that never sits still
        aim(sp0.out, 0.05 * sstep(40, 600, num(app.state?.altKm)), 1.5);
        for (let i = 0; i < sp0.parts.length; i++) aim(sp0.parts[i], 0.12 + 0.1 * Math.sin(T * (0.05 + i * 0.023) + i * 1.7), 2);
      }
      return;
    }
    aim(L.space?.out, 0, 1);

    const fx = num(city.focus?.x), fz = num(city.focus?.z), alt = Math.max(0, num(city.camAlt, 500));
    lis.ok = true; lis.x = fx; lis.z = fz; lis.alt = alt; lis.h = num(app.controls?.cur?.heading);
    const ag = altGain(alt);
    aim(bus.city, paused ? 0 : ag, 0.35);
    aim(bus.wx, Math.pow(ag, 0.7) * (paused ? 0.3 : 1), 0.35);       // weather keeps breathing while paused
    flush(dt, paused);
    if (ag < 0.002) return;                               // too high to hear the ground: skip the sampling

    S.city = city; S.fx = fx; S.fz = fz; S.alt = alt; S.T = T; S.dt = dt;
    S.day = clamp(num(city.day, 1)); S.hour = num(city.hour, 12);
    S.ws = 0; S.rain = 0;
    try {
      const wx = city.weather;
      if (wx) {
        if (typeof wx.windSpeedAt === 'function') S.ws = Math.max(0, num(wx.windSpeedAt(fx, fz)));
        if (typeof wx.rainAt === 'function') S.rain = Math.max(0, num(wx.rainAt(fx, fz)));
      }
    } catch { /* weather not ready */ }
    S.calm = S.ws < 10 && S.rain < 4;
    for (const fn of SECTIONS) {
      try { fn(); } catch (e) { if (!warned) { warned = true; console.warn('audio: update failed', e); } }
    }
  }
  function tick() { try { update(); } catch (e) { if (!warned) { warned = true; console.warn('audio: tick failed', e); } } }

  // ---- context life cycle -------------------------------------------------------------------
  function ensureCtx() {
    if (ctx || failed) return ctx;
    try {
      try { ctx = new AC({ latencyHint: 'playback' }); } catch { ctx = new AC(); }
      buildGraph();
      lastTick = performance.now();
      timer = setInterval(tick, TICK_MS);
    } catch (e) {
      console.warn('audio: could not start', e);
      failed = true;
      try { clearInterval(timer); ctx?.close?.(); } catch { /* ignore */ }
      ctx = null; master = null;
    }
    return ctx;
  }
  function applyRun() {
    if (!ctx) return;
    try {
      const want = !muted && !document.hidden;
      if (want && ctx.state !== 'running') Promise.resolve(ctx.resume()).catch(() => {});
      else if (!want && ctx.state === 'running') Promise.resolve(ctx.suspend()).catch(() => {});
    } catch { /* ignore */ }
  }

  // browsers only let sound start from a user gesture
  const GESTURES = ['pointerdown', 'pointerup', 'keydown', 'touchend', 'click'];
  function onGesture() {
    try {
      if (failed) { dropGestures(); return; }
      if (muted) return;
      ensureCtx(); applyRun();
      if (ctx && ctx.state === 'running') dropGestures();
    } catch { /* ignore */ }
  }
  function dropGestures() { for (const g of GESTURES) window.removeEventListener(g, onGesture, true); }
  for (const g of GESTURES) window.addEventListener(g, onGesture, { capture: true, passive: true });
  document.addEventListener('visibilitychange', applyRun);

  // ---- public API + button ------------------------------------------------------------------
  let btn = null;
  function paintBtn() {
    if (!btn) return;
    try {
      btn.classList.toggle('on', !muted);
      btn.setAttribute('aria-pressed', String(!muted));
      btn.replaceChildren(icon(muted ? 'soundOff' : 'sound', 17));
    } catch { /* ignore */ }
  }
  function setMuted(m) {
    muted = !!m;
    try { localStorage.setItem('ws.sound', muted ? 'off' : 'on'); } catch { /* private mode */ }
    paintBtn();
    if (!muted) ensureCtx();
    if (ctx && master) { try { master.gain.setTargetAtTime(muted ? 0 : vol(), ctx.currentTime, 0.06); } catch { /* ignore */ } }
    if (muted) { queue.length = 0; setTimeout(applyRun, 350); } else applyRun();   // let the fade finish before suspending
  }
  function setVolume(v) {
    volume = clamp(num(v, volume));
    if (ctx && master && !muted) { try { master.gain.setTargetAtTime(vol(), ctx.currentTime, 0.08); } catch { /* ignore */ } }
  }

  app.audio = {
    get ctx() { return ctx; },
    get muted() { return muted; },
    get volume() { return volume; },
    setMuted, setVolume,
    /** One-shot: 'thunder' | 'crash' | 'collapse' | 'splash' | 'horn' | 'glass' | 'tree' | 'clang'.
     *  opts { x, z (city metres; omit = at the listener), gain 0..1, delay s, variant (horn: car|bus|bike|cng|bell), force (play while paused) } */
    play(kind, opts) { try { return enqueue(kind, opts || {}); } catch { return false; } },
  };

  try {
    registerIcon('sound', '<path d="M4 9.5v5h3.5l4.5 4v-13l-4.5 4z"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11"/>');
    registerIcon('soundOff', '<path d="M4 9.5v5h3.5l4.5 4v-13l-4.5 4z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>');
    btn = h('button', { class: 'icon-btn', title: 'Sound on/off', onclick: () => setMuted(!muted) });
    paintBtn();
    const mount = (tries) => {
      const host = document.querySelector('.top-right');
      if (host) host.appendChild(btn);
      else if (tries < 20) setTimeout(() => mount(tries + 1), 500);
    };
    mount(0);
  } catch (e) { console.warn('audio: no mute button', e); }

  // ---- hooks into the app -------------------------------------------------------------------
  try {
    app.on?.('cityEnter', (city) => { try { hook(city); } catch { /* ignore */ } });
    app.on?.('cityLeave', (city) => { if (city === cur) { cur = null; lis.ok = false; queue.length = 0; } });
    if (app.city?.ready) hook(app.city);
    // a lightning flash nobody announced with an event still deserves thunder
    app.frameHooks?.push(() => {
      try {
        const w = cur?.weather;
        if (!w) return;
        const f = +w.flash || 0;
        if (f > 0.6 && lastFlash <= 0.6 && ctx && performance.now() - lastThunderAt > 400) {
          enqueue('thunder', { x: lis.x + rnd(-1, 1) * 900, z: lis.z + rnd(-1, 1) * 900, gain: rnd(0.6, 1) });
        }
        lastFlash = f;
      } catch { /* never break the frame loop */ }
    });
  } catch (e) { console.warn('audio: app hooks failed', e); }
}
