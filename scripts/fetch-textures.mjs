// Downloads CC0 surface materials from Poly Haven (https://polyhaven.com) into public/textures/pbr.
// Each material gets <name>_diff.jpg (colour), <name>_nor.jpg (OpenGL normal map), <name>_arm.jpg (AO/rough/metal).
import fs from 'node:fs';
const NAMES = [
  'asphalt_02', 'asphalt_04', 'aerial_asphalt_01', 'concrete_floor_01', 'dirty_concrete', 'brushed_concrete', 'concrete_pavers',
  'brick_pavement_02', 'painted_plaster_wall', 'grey_plaster_02', 'damaged_plaster', 'plaster_brick_01', 'beige_wall_001',
  'blue_plaster_weathered', 'brick_wall_001', 'concrete_block_wall', 'corrugated_iron_02', 'rusty_corrugated_iron',
  'painted_metal_shutter', 'leafy_grass', 'sparse_grass', 'park_dirt', 'dirt_floor', 'brown_mud_02', 'mud_cracked_dry_03',
  'bark_brown_02', 'rubble', 'concrete_debris', 'gravel_concrete', 'rusty_metal_02', 'metal_plate', 'clay_roof_tiles_02',
  'coast_sand_01', 'forest_leaves_02', 'concrete_tile_facade',
];
const dir = 'public/textures/pbr';
const get = async (url) => { const r = await fetch(url, { headers: { 'User-Agent': 'world-sim-dev/1.0' } }); if (!r.ok) throw new Error(r.status + ' ' + url); return r; };
let ok = 0;
await Promise.all(NAMES.map(async (name) => {
  try {
    const f = await (await get(`https://api.polyhaven.com/files/${name}`)).json();
    const maps = { diff: f.Diffuse, nor: f.nor_gl, arm: f.arm };
    for (const [k, m] of Object.entries(maps)) {
      const out = `${dir}/${name}_${k}.jpg`;
      if (fs.existsSync(out)) continue;
      const url = m?.['1k']?.jpg?.url;
      if (!url) { console.log('missing', name, k); continue; }
      fs.writeFileSync(out, Buffer.from(await (await get(url)).arrayBuffer()));
    }
    ok++;
  } catch (e) { console.log('FAIL', name, String(e).slice(0, 80)); }
}));
console.log('materials ok:', ok, '/', NAMES.length);
