# World Sim engine notes (read before changing city code)

World Sim is a browser app (Vite, plain ES modules, **three.js r188** `three/webgpu` + `three/tsl`, GSAP).
You zoom from orbit to a street; below ~3 km the area under the camera becomes a simulated **city patch**
built from OpenStreetMap + a satellite photo. This document is the contract between the city modules.

## The goal of the current work

The user looks at the city from **80–400 m** above the ground, tilted, and wants it to read as the real place:
real materials, real-looking buildings / trees / vehicles / people, real place names, and weather that
everything reacts to. Target hardware is **Intel integrated graphics (gen 9)**: the app must hold ~60 fps at
1080p on the `medium` tier. Realism has to come from good textures, good shapes close to the camera and
believable behaviour, not from brute force. Everything far from the camera must stay cheap.

## Running and checking your work

- `npm run dev` is ALREADY RUNNING on port 5317. Do not start, stop or restart servers. Do not use any
  browser / preview / screenshot tools (a single shared browser is being driven by the lead).
- Syntax check: `node --check path/to/file.js`
- Import / export check (catches missing exports): `npx vite build --outDir "<scratch>/build-<yourname>" --emptyOutDir`
  where `<scratch>` = `C:/Users/Default.DESKTOP-HLFN2TC/AppData/Local/Temp/claude/s/979597032651/scratchpad`.
  Other agents are editing other files at the same time; if the build fails in a file you do not own,
  wait a little and retry, or just report it. Never "fix" a file you do not own.
- Edit only the files listed as yours. Never edit `src/main.js`, `src/city/city.js`, `src/city/plugins.js`,
  `src/city/manager.js`, `src/ui/tools.js`, `src/ui/ui.js`, `src/ui/dom.js`, `src/core/*` (except where your
  brief says so), `src/city/lib/*`, `package.json`, `index.html`. Need something there? Say so in your report.
- No new npm dependencies. No git commits. Keep code comments short and about *why*.
- Downloads: only from polyhaven.com / ambientcg.com (CC0) if you truly need another texture, saved under
  `public/textures/`. Prefer what is already there and procedural canvas textures.

## Frame of reference

- City-local coordinates are **metres**: `+x` east, `+y` up, `+z` south (so north is `-z`). Everything lives in
  `city.group` (a THREE.Group whose matrix maps metres to the planet; its scale is 0.001, world units are km).
  Just add meshes to `city.group` with positions in metres.
- Heading: a thing moving along direction `(dx, dz)` has `rotation.y = Math.atan2(dx, dz)`; models face `+z`.
- `city.half` = half the patch size in metres (800 low, 1000 medium, 1200 high, 1500 ultra). Valid area is
  `|x|, |z| <= city.half`. `city.inside(x, z, margin)`.
- `city.heightAt(x, z)` = terrain height (local y). The ground mesh matches it exactly.
- `city.lat`, `city.lon`, `city.name`, `city.app` (the app), `city.app.quality.tier` in `low|medium|high|ultra`.

## Per-frame facts (set before systems update)

| Field | Meaning |
| --- | --- |
| `city.time` | simulated seconds since load (stops when paused) |
| `city.cam` | camera position, local metres (THREE.Vector3) |
| `city.focus` | point on the ground the camera looks at, local metres |
| `city.viewDist` | camera to focus distance, metres. `city.camAlt` = camera height above the focus |
| `city.day` | 1 day .. 0 night. `city.hour` = local solar hour 0..24 |
| `city.sunLocal` | unit vector to the Sun, local frame |
| `city.skyColor` | THREE.Color of the sky right now (also the fog colour) |
| `city.overcast` | 0..1 storm cloud over the view centre. `city.fogDensity` per km |
| `city.shadowDirty = true` | request a re-render of the (static) sun shadow map |

Uniform nodes for shaders (TSL): `city.uCam` (vec3 local m), `city.uSky` (color), `city.uSunDir` (vec3),
`city.uDay`, `city.uNight` (= 1 - day), `city.uLitFrac` (share of windows lit), `city.uWind` (vec3: x, speed, z of
the wind at the focus), `city.uTime` (sim seconds).

A system is any object with `update(dt, simDt)` and `dispose()`. `dt` = real seconds, `simDt` = simulated
seconds this frame (0 when paused, up to ~0.4 at 8x speed). Do simulation with `simDt`, cosmetics with `dt`.

## Events (`city.on(name, fn)`, `city.emit(name, data)`)

Emit these when you own the cause; listen (defensively) when you care:

| Event | Data | Emitted by |
| --- | --- | --- |
| `damage` | `{ building, added, state }` | buildings (inside `setDamage` when damage grows) |
| `collapse` | `{ building }` | buildings (state became `destroyed`) |
| `repair` | `{ building }` | buildings |
| `height` | `{ building }` | buildings (`setHeight`) |
| `power` | `{ building, on }` | buildings (`setPower`) |
| `realdata` | `{ buildings, heights, names, trees, roads, ... }` | realdata (mapped facts applied; `city.realdata.lamps / signals / crossings / busStops / pois` are filled) |
| `treeFell` | `{ tree, dx, dz }` | trees |
| `roadBlocked` | `{ seg, on, by }` | roads (`setBlocked`) |
| `carWreck` | `{ car }` | traffic / cyclone |
| `lightning` | `{ x, z, power }` | weather |
| `poleDown` | `{ x, z }` | props |
| `sfx` | `{ kind, x, z, gain }` | anyone (audio listens). kinds: `crash`, `collapse`, `splash`, `horn`, `thunder`, `glass`, `tree` |
| `reset` | `{}` | tools (Reset city). Restore your system to pristine state. |

## Shared libraries (`src/city/lib/`, read them, they are short)

- `textures.js`: `pbr(name, { normal, arm })` -> `{ map, normalMap, armMap }` surfaces computed in code by the recipes in
  `scans.js` (in workers, no image files; 1 uv unit = one tile, about 2 m). Names in `PBR_NAMES`:
  painted_plaster_wall, grey_plaster_02, damaged_plaster, plaster_brick_01, brick_wall_001,
  concrete_tile_facade, brushed_concrete, dirty_concrete, concrete_floor_01, gravel_concrete,
  corrugated_iron_02, clay_roof_tiles_02, rubble, bark_brown_02, concrete_pavers, asphalt_02,
  asphalt_04, park_dirt, dirt_floor, sparse_grass, leafy_grass.
  Also `smoothNoise()`, `whiteNoise()` (tileable noise textures), `canvasTexture(size, draw)`.
  Each 512px map costs ~1.4 MB of GPU memory (5.5 MB at 1k on high/ultra): load only what you use.
- `shopboards.js`: Bangla/English shop signs drawn on one canvas atlas (Dhaka facades).
- `surface.js`: `weatherSurface(city, albedo, { wuv, xz, puddles, wetDark, gloss })` -> `{ color, specular, shininess, wet, rain, puddle }`
  for a `MeshPhongNodeMaterial` (cloud shadow, wet darkening, flood silt, puddles that mirror the sky, rain dimples).
  `weatherDim(city, wuv)` (cheap brightness factor), `wuvLocal(city)`, `wuvAt(city, xzNode)`, `weatherAt`,
  `windAt(city, xzNode)` (local wind vector in a vertex shader), `nearFactor(city, near, far)`.
- `chunked.js`: `ChunkedInstances` near-field instancing for small things. `add(x, y, z, rotY, sx, sy, sz, color, data)`
  returns an item (`hidden`, `quat`, fields are editable, then `markDirty()`); `update()` each frame; `near(x, z, r)`.
  USE THIS for anything small and numerous (thousands across the patch, only the nearest drawn).

- `bodywork.js` + `clearcoat.js`: vehicle geometry kit (lofted shells, patches that follow the skin, wheels) and the paint / glass /
  chrome material. `vehicleGeometry(kind, { lod, wheels, driver })` in `vehicles.js` builds a kind at detail 0 (close up), 1 or 2 (far).
- `figure.js`: the pedestrian body (three levels of detail), its garments (`WEAR` flags) and the material that dresses and walks it in the vertex shader.
- `foliage.js`: tree and shrub models (three levels of detail) and the leaf material, using the atlas in `public/textures/foliage`.

Weather textures (64x64 over the patch, u east, v south): `city.weatherTex` RGBA = rain (0..1 = 0..300 mm/h),
cloud shadow, wetness, flood silt. `city.windTex` RG = local wind (x, z) encoded `v / 160 + 0.5`.

## Module APIs that others rely on (keep these working; extend, do not rename)

- **buildings** (`city.buildings`): `list` of `b = { id, ring (flat [x,z,...]), holes, cx, cz, area, h, h0, base, top,
  floors, estimated, wall (Color), roofTint, custom, strength (m/s), damage 0..1, state 'intact'|'damaged'|'collapsing'|'destroyed',
  flood, power, poi, seed, minX, maxX, minZ, maxZ }`; `at(x, z)`, `near(x, z, r)`, `pick(ray) -> { building, point, t }`,
  `setHeight(b, h)`, `setColor(b, wall, roof?, roofSolid?)`, `setPower(b, on)`, `setDamage(b, d) -> added`, `repair(b)`,
  `repairAll()`, `flush()`, `setNight(bool)`, `stats { total, damaged, destroyed }`, static `Buildings.pip(x, z, ring)`.
- **roads** (`city.roads`): `nodes`, `segs` (`{ a, b, pts, cum, len, cls, rank, car, oneway, lanes, width, speed, name, fwd, rev, blocked }`),
  `edges`, `signals`, `nearest(x, z, maxDist, carOnly)`, `pointOnSeg(seg, s, out)`, static `Roads.pointOn`, `route(from, to, avoid)`,
  `setBlocked(seg, on, s, by)`, `tint(seg, r, g, b, k)`, `flush()`, static `Roads.greenPhase(node, t)`, `leftHand`, `side`, `noise`.
- **traffic** (`city.traffic`): `cars` (`{ kind, len, w, x, y, z, head, v, state 'drive'|'frozen'|'stalled'|'wreck'|'held'|'gone', edge, lane, s, route, ri, color, v0f, roll }`),
  `pick(ray)`, `setColor`, `hold / moveHeld / drop`, `setFrozen`, `remove`, `addAround(x, z, r, n)`, `reset()`, `stats`, `density`, `overlay`, `t`.
- **people** (`city.people`): `list` (`{ x, y, z, seg, s, state 'walk'|'shelter'|'stranded', speed, nerve, color, held }`), `pick`, `setColor`, `hold / moveHeld / drop`, `stats { out, sheltering, stranded }`.
- **trees** (`city.trees`): `list` (`{ x, y, z, s, sx, color, fallen, removed, strength }`), `add(x, z, photo)`, `remove(t)`, `fell(t, dx, dz)`, `near`, `pick(ray)`, `setScale`, `setColor`, `restoreAll()`, `stats { total, fallen }`.
- **weather** (`city.weather`): `windAt(x, z, out?) -> { x, z }` m/s, `windSpeedAt`, `rainAt(x, z)` mm/h, `addRain(x, z, radius, mmh, seconds)`,
  `clear()`, `cells`, `cyclones` (storm objects, see below), `peakWind`, `maxRain`, `flash` (0..1 lightning), `cloudiness`,
  `makeDeck(tex, size, y, shade)`, `dropDeck(mesh)`, `decks`, arrays `rain`, `wet`, `_cell(x, z)`; new: `overcastAt(x, z)`, `fog` (0..1),
  `addMud(x, z, r, amount)`, `gust`.
- **storm objects** in `weather.cyclones`: `{ x, z, vx, vz, rm, spin, strength, windInto(x, z, out) (adds to out.x, out.z),
  stampRain(rain, N, half, cell), stampShadow(shadow, N, half, cell, ox, oz), emitPuffs(put), overcastAt(x, z), deck }`.
- **water** (`city.water`): `depthAt(x, z)` (flood depth, 0 in lakes), `flowAt(x, z, out) -> { vx, vz, depth }`, `addSource`, `removeSource`,
  `sourceNear`, `splash(x, z, volume, radius)`, `clear()`, `sources`, `stats`, `timeScale`, `drain`.
- **cyclones** (`city.cyclones`): `spawn({ x, z, vx, vz, category, rm, type? })`, `dissipate()`, `list`, `stats`.
- **debris** (`city.debris`): `spawn(x, y, z, n, kind, spread, color)`, `clear()`, `flying`.
- **props** (`city.props`): `topple(x, z, radius, dirX, dirZ, chance)`, `setPower(x, z, radius, on)`.
- **app**: `app.on / app.emit` (`selection`, `cityEnter`, `cityLeave`, `cityReset`), `app.setSelection(sel)`, `app.city`,
  `app.controls` (`flyTo`, `cur`, `target`), `app.clock`, `app.extraTools`, `app.toolExtras`, `app.inspectorExtras`
  (see the comment at the top of `setupTools` in `src/ui/tools.js`), `registerIcon(name, svg)` and `topStack()` (append every top-centre panel to it, so none overlap) from `src/ui/dom.js`.

## Rendering rules (these are verified to work here; stay inside them)

- Node materials only: `MeshLambertNodeMaterial`, `MeshPhongNodeMaterial` (when you need highlights / wet look),
  `MeshBasicNodeMaterial` (unlit, effects), `SpriteNodeMaterial` (camera-facing sprites). No `ShaderMaterial`,
  no `onBeforeCompile`, no `MeshStandard/Physical` (too slow on the target GPU).
- TSL that is known to work in this codebase (copy the patterns from existing files): `texture(tex, uvNode)`,
  `uv()`, `attribute('name', 'vec3')`, `instancedBufferAttribute(attr, 'vec3')`, `uniform(value)`, `positionLocal`,
  `positionGeometry`, `positionWorld`, `cameraPosition`,
  `normalView`, `positionViewDirection`, `instanceIndex`, `hash(node)`, `time`, `sin/cos/abs/fract/floor/step/smoothstep/mix/clamp/pow/dot/length/normalize/cross/max/min/select`,
  `vec2/vec3/vec4/float`, `Fn`, `Discard(cond)`, `material.positionNode / colorNode / opacityNode / emissiveNode /
  specularNode / shininessNode`, `material.normalMap = tex`. `atan2` does NOT exist (use `atan(y, x)`).
  Textures sampled in the **vertex** stage must use `.level(0)`.
- **Instanced meshes and `material.positionNode` (verified in three r188 `NodeMaterial.setupPosition`)**: the instance
  matrix is applied BEFORE `positionNode` runs. Inside `positionNode`, `positionLocal` is therefore already the
  instance-transformed position (city metres), NOT the model-space vertex. For model-space coordinates (height above the
  model's base, distance from a pivot, limb pivots …) use `positionGeometry` (the raw vertex attribute). Offsets you add
  in `positionNode` are in city metres and are not rotated or scaled by the instance, so to animate in model space
  either pass the instance's rotation/scale/origin as instanced attributes and rebuild the position yourself
  (`origin + rotateY(modelPos * scale)`), or keep the deformation direction world-aligned (e.g. wind sway).
- Vertex colours: `new MeshLambertNodeMaterial({ vertexColors: true })` with a `color` attribute; instance colour
  multiplies it. Emissive at night: multiply by `city.uNight`.
- Scene fog is automatic for city materials (leave `fog` at its default). Give additive / glow materials `fog: false`.
- Shadows: one static sun shadow map. Only the ground and roads receive it. Big static things may `castShadow`
  (set `city.shadowDirty = true` when they change). Moving or tiny things must not cast.
- Transparent things: `transparent: true, depthWrite: false`, and keep them small on screen. Big soft sprites near
  the camera are the most expensive thing you can draw on this GPU.
- Partial buffer updates: `attr.clearUpdateRanges(); attr.addUpdateRange(start, count); attr.needsUpdate = true`.
  Never re-upload a big buffer every frame. No allocations in per-frame loops.
- Budgets on `medium` (whole frame is ~16 ms; you get a slice): CPU <= 0.5 ms per system per frame on average,
  <= ~120k triangles near the camera per module, <= 6 draw calls per module, <= 25 MB new GPU texture memory.
  Scale counts with the tier (`low` about half, `high` x1.5, `ultra` x2).
- Level of detail: full detail within ~150–250 m of `city.focus`, simplified to ~600 m, nothing small beyond.
  When `city.camAlt > ~1200` almost all small detail should be off.

## What to hand back

End with a short report: files you changed/created, the public API you added or changed (exact names),
anything the lead must wire in shared files, which checks you ran and their result, and known weak spots.
