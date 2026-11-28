# EW Tactical Prototype

A browser prototype of an electronic-warfare tactical game. You place receivers
("sensors") on a procedurally generated 15 x 15 km terrain and see physically
grounded radio propagation: line of sight, terrain diffraction, foliage loss and a
live link budget against hidden enemy emitters.

Every enemy system in it is fictional; the names and parameters were made up for the
game.

It is a prototype: correct physics, a clean architecture and a working vertical
slice come before polish.

## Run it

Needs Node 22.12 or newer (developed on Node 25, where Vitest prints an engine
warning but runs).

```
npm install
npm run dev        # http://localhost:5173
npm test           # unit and acceptance tests (Vitest)
npm run build      # typecheck, then production build into dist/
npm run preview    # serve the production build
```

There is no backend and no network call at run time: the app only fetches its own
JSON from `public/data/`.

## Using it

**Map.** Drag to pan, mouse wheel to zoom about the cursor. The status bar shows
the position, cell, elevation and land cover under the pointer. Contour lines
(50 m, heavier every 250 m) can be switched off in the Map section.

**Terrain.** The map is generated from the seed in the Terrain section. Type a
number or any text and press Enter or Regenerate. Sensors stay where they are;
emitters are re-placed by the scenario's rules.

**Sensors.** Pick a type in the Sensors section, then click the map to place it
(at most four). `SENTRY-O` is an omni receiver; `SENTRY-D` is a 10 dBi directional
receiver with a 30 degree beam.

- Click a marker or its list row to select it.
- Drag a marker to move it.
- Drag the round handle of a selected directional sensor to turn its antenna.
- Right-click a marker, press Delete, or use the x in its list row to remove it.
- Escape steps back one level per press: it cancels a placement, then closes the
  link inspector, then clears the sensor selection.

**Overlays** apply to the selected sensor.

- *Viewshed* darkens the terrain that has no geometric line of sight to a target of
  the given height above ground (default 2 m).
- *Coverage* colours every cell by the SNR that an emitter of the chosen threat
  profile would produce at the sensor if it stood there, clamped to -10 .. +30 dB.
  The white line is the Pd = 0.5 contour. The picture appears coarse first and
  refines within about a second.

**Threat profile.** Chooses which emitter type the coverage map is drawn for. The
*Shadowing* checkbox adds the log-normal shadowing term to every link (coverage and
detection). It is off by default because it looks like speckle on the heatmap.

**Emitters and detection.** The scenario's emitters are hidden. A sensor detects an
emitter when its probability of detection is above 0.5; the emitter then appears
with its name, the best sensor and the SNR, and a line joins it to every sensor
that hears it. The Detections section lists them. *Reveal all emitters* is a debug
toggle that shows the ground truth, with undetected emitters dimmed and their
shortfall in dB.

**Link inspector.** Click an emitter (its marker, its Detections row, or a link
line) to open the inspector for that emitter and the selected sensor (or its best
sensor when none is selected). It shows the
verdict, every term of the link budget, a plain-language explanation of what
dominates, and the path profile: terrain, earth bulge, direct ray, first Fresnel
zone, the diffraction edges and the vegetated stretches. It follows the sensor live
while you drag or turn it.

A good first experiment: put a `SENTRY-O` on the highest ridge and another on the
valley floor by the lake, select each in turn with the Coverage overlay on, then
open the inspector on an emitter only one of them hears.

## Physics

All of it lives in `src/rf/` as pure functions with no DOM, rendering or worker
dependencies, so the same code runs on the main thread, in the worker and in the
tests. Units are dBm, dBi, dB, MHz and metres, and every numeric name carries its
unit.

| Term | Model | Source | File |
|---|---|---|---|
| Free-space loss | `20 log10(d_km) + 20 log10(f_MHz) + 32.44` | ITU-R P.525 | `fspl.ts` |
| Path profile | Terrain sampled bilinearly at no more than one cell spacing, antenna heights added at both ends | | `profile.ts` |
| Earth curvature | `bulge = d1 * d2 / (2 k R)`, k = 4/3, R = 6371 km | Effective Earth radius, ITU-R P.834 | `profile.ts` |
| Fresnel clearance | `r1 = 17.32 sqrt(d1_km d2_km / (f_GHz d_km))`; minimum of clearance / r1 along the path; below 0.6 is obstructed | First Fresnel zone, as used in ITU-R P.526 | `fresnel.ts` |
| Knife-edge loss | `v = h sqrt(2 (d1 + d2) / (lambda d1 d2))`, `J(v) = 6.9 + 20 log10(sqrt((v - 0.1)^2 + 1) + v - 0.1)` for v > -0.78, else 0 | ITU-R P.526 | `diffraction.ts` |
| Multiple edges | Deygout: the edge with the largest v is the main edge, then one edge on each sub-path, at most three, losses summed | Deygout (1966), IEEE Trans. Antennas Propag. AP-14 | `diffraction.ts` |
| Foliage | `A = A_max (1 - exp(-d_veg gamma / A_max))` | Exponential form of ITU-R P.833 | `vegetation.ts` |
| Shadowing | Log-normal, sigma 6 dB, deterministic per link | | `shadowing.ts` |
| Antennas | Omni (constant gain); directional cosine-power azimuth pattern | | `antenna.ts` |
| Noise floor | `-174 + 10 log10(BW_Hz) + NF` | Thermal noise kTB at 290 K | `linkBudget.ts` |
| Link budget | `Pr = Pt + Gt + Gr - FSPL - L_diff - L_veg - L_shadow - L_misc`, `SNR = Pr - N` | | `linkBudget.ts` |
| Detection | `Pd = 1 / (1 + exp(-(SNR - SNR_req) / 1.5))` | Game model | `linkBudget.ts` |

`computeLink(tx, rx, freqMhz, terrain, opts)` returns every term separately
(`LinkResult` in `src/data/types.ts`), which is what the link inspector displays.

The vegetation table in `public/data/vegetation.json` is **game-tuned, not
authoritative**: only the shape of the model follows P.833.

### Where the spec left room

| Question | What this prototype does |
|---|---|
| Coordinates | Local metres, origin at the north-west corner, +x east, +y south, raster samples at cell centres. Bearings are degrees clockwise from north. |
| Threat frequency | Each threat type has a nominal frequency for links and coverage: 59, 350 and 1300 MHz. |
| Distances | Free-space loss uses the 3-D distance between the antenna tips (at least 1 m); Fresnel and diffraction geometry use ground distance. |
| `losClear` | True when the minimum Fresnel ratio is at least 0.6. `geometricLos` (ratio above 0) is reported as well. The viewshed uses geometric line of sight, with the same k = 4/3 bulge. |
| Deygout | Main edge plus one edge per side. Secondary edges count only when the main edge does and their own v exceeds -0.78. Plain sum, no correction terms. |
| Vegetation distance | Path length over light woodland or dense forest where the ray is less than the 15 m canopy height above ground. Stretches where the ray is below ground count too, as a crude stand-in for trees on the obstructing crest. |
| Both vegetation classes on one path | A two-stage cascade of the same exponential law, the class with the smaller A_max first. It reduces to the single-class formula, never decreases when vegetation is added and never exceeds the larger A_max. |
| Vegetation table lookup | The table value inside a band, linear in log f between bands, clamped outside. |
| Shadowing | A hash of the transmitter cell, the receiver cell and the octave band gives a standard normal deviate; it is the same in both directions. A signed loss. Off by default. |
| Directional pattern | Power pattern `cos^n` with n set by the half-power beamwidth (about 20 for 30 degrees), floored 20 dB below the peak for side and back lobes. |
| Noise bandwidth | The emitter's signal bandwidth. `L_misc` is 0 dB, set per scenario. |

## Known simplifications

- **No ground reflection.** There is no two-ray or surface-wave model, no ducting,
  no multipath fading. Low antennas over open ground get free-space loss plus
  whatever the knife edges add, which is optimistic at long range.
- **Thermal noise only.** External (man-made, galactic) noise is not modelled, so
  VHF detection ranges are generous. With the spec's numbers `KESTREL-7` has about
  57 dB of margin at 15 km in free space and is detectable from almost anywhere;
  the placement puzzle lives in `MAGPIE-3` and `HERON-12`.
- **Diffraction is knife edges only**, three at most, summed. On smooth or rounded
  ground the samples next to the main edge are usually picked as the secondary
  edges and add about 6 dB each, so the method tends to overestimate there.
- **A step at the onset of diffraction.** The secondary edges switch on only when
  the main edge's v passes -0.78, where its own loss is still near zero. Their
  combined loss (about 9 dB on flat ground) therefore appears at once, and shows as
  a hard contour on coverage maps. ITU-R P.526 smooths this with a weighting factor
  on the secondary edges; that is a natural next step.
- **Radial streaks on the heatmap** come from the choice of edges changing between
  neighbouring rays.
- **Vegetation** has one canopy height, does not raise the diffraction edges, and
  uses game-tuned numbers. Built-up areas and water propagate as open ground.
- **Shadowing is uncorrelated between neighbouring cells.** Real shadowing varies
  over tens to hundreds of metres. With it on, the Pd = 0.5 contour is drawn for
  the median (shadowing-free) SNR so that it stays a readable line.
- **Antennas** have an azimuth pattern only: no elevation pattern, no polarisation.
- **Detection** is a logistic curve in SNR. There is no dwell or scan model,
  frequency hopping is carried as metadata only, and emitters transmit continuously
  from fixed positions.
- **Geometry** is a flat local grid with earth curvature applied to path profiles
  only. Terrain is 30 m cells, interpolated bilinearly. The airborne emitter is a
  120 m antenna above a fixed ground position.
- **Coarse coverage passes** paint each 4 x 4 or 2 x 2 block with the value of its
  top-left cell, so the preview is shifted by up to a cell and a half until it
  refines.
- **The scenario is tuned for seed 1337.** On other seeds the emitters are placed
  by the same rules (on land, inside dense forest, in a terrain-masked hollow) but
  the puzzle is not balanced.

## Scenario

`public/data/scenario.json` holds "Ridgeline Watch": six emitters of three
fictional types (`KESTREL-7` VHF manpack radio, `MAGPIE-3` UHF datalink,
`HERON-12` airborne L-band control link). One sits inside dense forest and two are
tucked behind ridges. A single sensor on the highest point of the default map
detects three of the six. `tests/acceptance.test.ts` records a three-sensor
placement that detects all of them, if you want the answer.

Terrain is generated at start-up from the seed: fractal simplex noise for the
hills, two ridgelines, and a river valley with lakes, scaled to 50 .. 600 m. Land
cover (open, light woodland, dense forest, water, built-up) is derived from
elevation, slope and noise.

## Architecture

```
src/
  rf/        pure physics: fspl, profile, fresnel, diffraction, vegetation,
             shadowing, antenna, linkBudget (computeLink)
  terrain/   generate, landcover, sample (bilinear), hillshade, noise, rng
  sim/       worker, messages (typed protocol), handler, progressive (scheduler),
             coverage, viewshed, client (main-thread side), detection, scenario
  render/    PixiJS: mapLayer, contours, overlays, colormap, isolines, sprites
             (sensor markers), emitterMarkers, camera, scene
  ui/        plain DOM: sidebar, statusBar, gameState (store), sensorPanel,
             threatPanel, overlayPanel, detectionPanel, linkInspector,
             profileChart, appContext
  data/      types (the shared contract), loaders (validated JSON), stations
  main.ts    composition root
public/data/ threats.json, sensors.json, vegetation.json, scenario.json
tests/       Vitest
```

- **Rasters are typed arrays** (`Float32Array`, `Uint8Array`), never per-cell
  objects.
- **The worker** computes the viewshed and the coverage map. The terrain is sent
  once at init as transferred copies, and results come back as transferred typed
  arrays. Work is time-sliced over three passes (every 4th, every 2nd, every cell),
  and a generation counter abandons a job as soon as a newer one exists. The coarse
  pass of a job that has started always completes, so dragging a sensor gives a
  steady stream of coarse pictures.
- **Coverage sits behind `CoverageBackend`** (`src/sim/coverage.ts`). The CPU
  backend calls `computeLink` per cell; a WebGL or WebGPU backend can replace it
  without touching the scheduler or the UI.
- **Detection and the link inspector run on the main thread** with the same pure
  functions. A scenario is a couple of dozen links, each a few microseconds.
- **UI state** is one store (`GameState`) with typed change events. Features are
  modules that take the app context and subscribe to what they need.
- `window.__ew` is a read-only debug handle (state, terrain, camera, probes).

## Tests

`npm test` runs the suite in a few seconds. It covers the physics formulas (the ten
tests the spec requires have titles starting with `[spec]`), the terrain generator,
the worker protocol and scheduler through a fake worker, the viewshed and coverage
against `computeLink`, detection and scenario placement, and the pure parts of the
rendering and UI. `tests/acceptance.test.ts` checks the default scenario and that a
ridgetop sensor covers more than a valley sensor.

## Performance

Measured in Chrome on an Apple M4 Pro, 512 x 512 map: the coarse coverage pass
takes about 57 ms, the full coverage map about 0.9 s and a full viewshed about
0.2 s. One `computeLink` call costs a few microseconds.

## Next steps

- **Frequency hopping and scanning.** Simulate hop sets and receiver scan
  strategies in time, with a waterfall display. The hop parameters are already in
  `threats.json`.
- **Direction finding.** Bearings from directional sensors, triangulation, and
  geolocation error ellipses.
- **Jamming.** Jammer placement and J/S at the victim receiver, reusing the link
  budget in the other direction.
- **WebGPU coverage.** A GPU backend behind `CoverageBackend` for instant full
  resolution maps and several sensors at once.
- **Better propagation.** The P.526 correction for the three-edge method or a
  Bullington construction, rounded obstacles, a two-ray ground reflection, external
  noise from ITU-R P.372, spatially correlated shadowing, clutter heights added to
  the terrain, antenna elevation patterns.
- **Game layer.** Threat cards, scoring, a turn structure, moving emitters.
- **Real terrain.** Import of real-world elevation and land-cover data.
