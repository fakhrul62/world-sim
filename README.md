# World Sim — a living model of the Earth

An interactive 3D Earth that runs in the browser (Three.js on WebGPU, with automatic WebGL 2 fallback, plus GSAP for camera flights). Zoom from orbit down to a single street, then run experiments on a real neighbourhood: traffic jams, cloudbursts, floods and cyclones.

## Run it

```
npm install
npm run dev
```

Open http://localhost:5317. Chrome or Edge 121+ recommended (WebGPU).

## What is in it

**Space**
- Earth with satellite imagery at every zoom level, real terrain elevation, clouds, city lights at night, ocean glint, atmosphere glow
- Sun and Moon at their true positions for any date and time (astronomy-engine); the Moon shows the correct phase
- Real star field and Milky Way in true sky coordinates
- 15,000+ active satellites propagated with SGP4 from CelesTrak orbital elements; click one for its orbit and live altitude/speed

**Geography**
- Continents, countries (click to select), first-level regions (loaded on demand), 7,300 cities; search with `/`

**City simulation** (zoom below ~3 km anywhere on land, or use "Enter city simulation" on a city)
- Real building footprints and road network from OpenStreetMap, extruded and textured with the satellite photo
- Trees planted where the photo is actually green
- Traffic: every vehicle is an agent using the Intelligent Driver Model, real signals, lane choice and live re-routing
- Pedestrians, bird flocks, drifting clouds with ground shadows, day/night with lit windows and headlights
- Tools: add traffic, close roads, rainstorm, flood source / surge, cyclone (drag to aim), grab and move vehicles or people, plant/remove trees
- Click anything to edit it: building height / colour / strength, demolish or restore; vehicle speed and colour, break it down; road speed limit; tree size …
- Flood: shallow-water simulation over the real terrain; buildings are obstacles, streets and drains are channels
- Cyclone: rotating wind field with a calm eye; strips roofs, collapses weak buildings, uproots trees (which can block roads), flips vehicles, cuts power
- Impact monitor: live graphs compared against the calm baseline, so the knock-on effects are measurable

## Close-up realism (second pass)

- Buildings: facade styles (plaster apartments with balconies, exposed brick, commercial blocks, glass towers, weathered low-rise, tin sheds), ground-floor shops, rooms with depth behind every window near the camera, 3D balconies, ledges, window frames and AC units, thick parapets, procedural concrete / tin / tile roofs, staged storm damage, flood tide lines
- Dhaka: recessed and caged balconies, parking storeys, washing, sunshades, drainpipes, awnings, Bangla/English shop boards, mosques with onion domes and minarets, rebar and half-built brickwork on the roofs, all modelled in code
- Walking: a rigged character sculpted, skinned, textured and animated in code (src/game/body.js, character.js), no model files
- Rooftops: water tanks, stair heads, laundry, rebar stubs, dishes, AC units, by region
- Real names on real buildings: shop, bank, school and mosque signs from OpenStreetMap, street-name plates, hoardings
- Roads: procedural weathered asphalt, worn markings, kerbs and footpaths, medians, crossings, live traffic signals, lamps, utility poles and wires
- Vehicles by region (cycle rickshaws, auto-rickshaws, motorbikes, buses, trucks …), figures with walk animation, three tree species per climate with local wind sway
- Weather: gusty wind field, layered rain with splashes, lightning bolts, fog, wet ground and puddles that dry over minutes; flood water with flow, foam, silt; cyclone and tornado with debris
- Real world panel: Street View / Google Maps / Google Earth / OpenStreetMap links for any selected thing, real photos nearby (Wikimedia Commons), Wikipedia nearby, mapped building heights via Overpass
- Sound (synthesised), optional bloom and ambient occlusion on stronger GPUs
- Surface materials are computed in code (`src/city/lib/scans.js`), no image files; engine conventions are in `docs/ENGINE.md`

## Controls

| Action | Input |
| --- | --- |
| Move | drag, or W A S D |
| Zoom | scroll, or + / − |
| Rotate / tilt | right-drag or Shift-drag, or Q E / R F |
| Dive in | double-click |
| Pause | Space |
| Search | / |
| Find my location (GPS) | L, or the arrow button next to search |
| Help | ? |

Quality tier (Low → Ultra) is chosen from the GPU and can be changed top-right. Resolution adapts automatically using real GPU timings to hold a smooth frame rate.

## Data sources and credits

- Imagery: Esri World Imagery (Esri, Maxar, Earthstar Geographics, and the GIS User Community)
- Elevation: Mapzen / AWS Terrain Tiles
- Streets, buildings, places: © OpenStreetMap contributors, served by OpenFreeMap
- Borders and cities: Natural Earth; regions: geoBoundaries
- Satellites: CelesTrak
- Earth cloud / night maps and Moon texture: Solar System Scope (CC BY 4.0); ocean mask from the three.js examples

## Honest limits

- Only the area you are looking at is simulated in detail (a 1.6–3 km square, depending on quality tier). The rest of the planet shows live sky, clouds and satellites.
- Vehicles and people are simulated agents on the real streets, not live feeds.
- Building heights are real where OpenStreetMap has them and estimated from the footprint otherwise.
- Flood and wind physics are simplified models meant to behave believably, not engineering-grade forecasts.
