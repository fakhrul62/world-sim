// Quality tiers. Chosen automatically from the GPU, overridable with ?q=low|medium|high|ultra
// (and ?aa=0/1, ?pr=<max pixel ratio>) or from the settings panel (stored in localStorage).
const TIERS = {
  low:    { aa: false, maxPixelRatio: 1,    tex: '4k', tileDetail: 0.8,  shadows: false, shadowSize: 1024, density: 0.5 },
  medium: { aa: false, maxPixelRatio: 1.25, tex: '4k', tileDetail: 1.0,  shadows: true,  shadowSize: 2048, density: 0.75 },
  high:   { aa: true,  maxPixelRatio: 1.5,  tex: '8k', tileDetail: 1.15, shadows: true,  shadowSize: 2048, density: 1 },
  ultra:  { aa: true,  maxPixelRatio: 2,    tex: '8k', tileDetail: 1.35, shadows: true,  shadowSize: 4096, density: 1.5 },
};

export async function detectQuality() {
  const qs = new URLSearchParams(location.search);
  let tier = qs.get('q') || localStorage.getItem('ws.quality');
  let gpu = 'unknown';
  try {
    const ad = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    const info = ad?.info;
    if (info) gpu = [info.vendor, info.architecture, info.description].filter(Boolean).join(' ');
    if (!tier) {
      const v = (info?.vendor || '').toLowerCase(), a = (info?.architecture || '').toLowerCase();
      const oldIntel = v === 'intel' && /gen-?([4-9]|1[01])\b/.test(a);
      const integrated = v === 'intel' && !/arc|xe-hpg|alchemist|battlemage/.test(a);
      tier = oldIntel ? 'medium' : integrated ? 'medium' : 'high';
    }
  } catch { /* WebGPU missing: the renderer falls back to WebGL2 */ }
  if (!TIERS[tier]) tier = 'medium';
  const q = { tier, gpu, ...TIERS[tier] };
  if (qs.has('aa')) q.aa = qs.get('aa') !== '0';
  if (qs.has('pr')) q.maxPixelRatio = parseFloat(qs.get('pr')) || q.maxPixelRatio;
  return q;
}

export const QUALITY_TIERS = Object.keys(TIERS);
