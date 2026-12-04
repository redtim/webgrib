# SF Bay Inundation Above Ground Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show forecast flooding of land around SF Bay (depth of water above ground) on the Water Level and Water Depth layers, using 3 m CUDEM ground heights read in the browser, with MHHW separating bay from flooded land, and fix the NAVD88 datum bug.

**Architecture:** A Web Worker reads the visible window of the NCEI CUDEM 1/9″ COGs with geotiff.js at an overview matched to zoom and returns a lat/lon Float32 mosaic (m NAVD88). A station-datum JSON (built by a script from NOAA CO-OPS) is IDW-interpolated into a coarse texture of NAVD88→MLLW offset and MHHW. `ScalarFieldLayer`'s lat/lon shader gains a composite mode that classifies each pixel as bay / inundated / dry from water level, ground, MHHW and the shoreline mask.

**Tech Stack:** TypeScript, Vite, MapLibre GL custom layer, WebGL2, geotiff.js (new dependency), node:test via tsx.

**Spec:** `docs/superpowers/specs/2026-12-03-sfbay-inundation-design.md`

## Global Constraints

- CUDEM source: `https://noaa-nos-coastal-lidar-pds.s3.amazonaws.com/dem/NCEI_ninth_Topobathy_2014_8483/CA/ncei19_{n}_{w}_{ver}.tif`, the 20 tiles currently listed in `scripts/build-shoreline.py`. Float32, nodata −9999, m NAVD88, 0.25° tiles, overviews 0–4 (base pixel = 0.25/8100 ° ≈ 3 m, each level ×2).
- Both layers compare against SFBOFS `zetatomllw` (m MLLW). Water Depth stops fetching MSL `zeta`. `NAVD88_TO_MSL_M` is deleted.
- Classification (spec "Rendering and classification"), with `wl` water level, `g` ground, both m MLLW:
  inside shoreline polygon → bay; else DEM present and `g < mhhw` and `wl > g` → bay; else DEM present and `g ≥ mhhw` and `wl > g` → inundated; else dry. No DEM → today's behaviour (Water Level) / blank (Water Depth).
- Inundation depth is shown in **ft** on both layers, colormap `inundation`, range 0–6 ft, step 0.25 ft.
- DEM and datum textures persist across forecast hours; a timeline change re-fetches only zeta.
- `geotiff` pinned to an exact version (`2.1.3`, verified working against these tiles).
- No new hosting; nothing large committed (station JSON only, a few KB).
- UI copy for the caveat: "Flooding shown wherever the forecast water level is above the ground. It does not yet check whether water can actually reach that ground (levees, berms)."

## Review Focus

1. **DEM fetch fails or the bucket is unreachable** → Water Level renders exactly as before this change, Water Depth shows a status message, no console error spam. (Task 4 test: client rejects cleanly; Task 6 manual check with request blocked.)
2. **Rapid pan/zoom** → stale DEM responses are dropped; only the latest request's mosaic is shown. (Task 4 test on request-id handling.)
3. **Zoomed out to the whole domain** → coarsest overview chosen and mosaic ≤ 4096 px per side. (Task 3 test.)
4. **Area with no CUDEM tile (Delta east of 121.75 W, open ocean)** → no flooded paint there; Water Level keeps today's look. (Task 2 classify test with `ground = NaN`; Task 3 mosaic leaves NaN.)
5. **Ground exactly at MHHW, and water exactly at ground** → `g == mhhw` with `wl > g` is inundated; `wl == g` is dry. (Task 2 test.)

---

### Task 1: Station datum field

**Files:**
- Create: `scripts/build-datums.mjs`
- Create: `public/datums/sfbay-datums.json` (generated, committed)
- Create: `src/tides/datumField.ts`
- Test: `test/datumField.test.ts`

**Interfaces:**
- Produces:
  - `interface DatumStation { id: string; name: string; lat: number; lon: number; navd88: number; mhhw: number; }` — values in m relative to MLLW.
  - `interface DatumGrid { data: Float32Array /* RG interleaved: [navd88, mhhw] */; nx: number; ny: number; bounds: LatLonBounds }`
  - `interpolateDatums(stations: DatumStation[], bounds: LatLonBounds, nx: number, ny: number, power?: number /* default 2 */): DatumGrid`
  - `sampleDatumGrid(grid: DatumGrid, lon: number, lat: number): { navd88: number; mhhw: number }` (bilinear)
  - `loadSfBayDatums(url: string): Promise<DatumStation[]>`

- [ ] **Step 1: Write `scripts/build-datums.mjs`.** Node ≥18 `fetch`. List stations from `https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=waterlevels` plus `?type=tidepredictions`, keep those inside the SFBOFS domain (lon −123.04…−121.66, lat 37.41…38.23), fetch `/stations/{id}/datums.json?units=metric` for each, keep stations that publish MLLW, MHHW and NAVD88, write `{ generated, stations: DatumStation[] }` with each value = datum − MLLW, rounded to 3 decimals. Use a generic User-Agent.
- [ ] **Step 2: Run it.** `node scripts/build-datums.mjs` → `public/datums/sfbay-datums.json`. Expected: ≥ 8 stations; San Francisco 9414290 has `navd88 ≈ -0.018`, `mhhw ≈ 1.780`.
- [ ] **Step 3: Write failing tests** in `test/datumField.test.ts`:

```ts
test('IDW returns station value exactly at a station cell', ...)
  // two stations at grid corners (bounds lon 0..1, lat 0..1, nx=ny=3):
  // A (0,0) navd88 0, mhhw 1.8; B (1,1) navd88 0.36, mhhw 2.5
  // grid cell (0,0) == A, cell (2,2) == B within 1e-6
test('IDW midpoint between two equal-distance stations is their mean', ...)
  // cell (1,1) navd88 == 0.18, mhhw == 2.15
test('sampleDatumGrid at SF from real JSON matches station within 0.01 m', ...)
  // loads public/datums/sfbay-datums.json via fs, grid over domain 200x120
```

- [ ] **Step 4: Run** `npm test` → new tests FAIL (module missing).
- [ ] **Step 5: Implement** `src/tides/datumField.ts` (plain IDW over all stations; distance in degrees with lon scaled by cos(lat); a cell within 1e-9 of a station takes its value).
- [ ] **Step 6: Run** `npm test` → PASS; `npm run typecheck` → clean.
- [ ] **Step 7: Commit** `git add scripts/build-datums.mjs public/datums src/tides/datumField.ts test/datumField.test.ts && git commit -m "Add SF Bay station datum field for NAVD88/MLLW/MHHW"`

### Task 2: Classification rule and full water-level fill

**Files:**
- Create: `src/bathymetry/inundation.ts`
- Modify: `src/ofs/extrapolate.ts` (add function)
- Test: `test/inundation.test.ts`, `test/extrapolate.test.ts`

**Interfaces:**
- Produces:
  - `type CellClass = 'bay' | 'inundated' | 'dry'`
  - `classifyCell(p: { wl: number; ground: number; mhhw: number; inPolygon: boolean }): CellClass` — all heights m MLLW; `ground` NaN = no DEM → `inPolygon ? 'bay' : 'dry'`.
  - `M_TO_FT = 3.28084` exported from `inundation.ts` (main.ts's local constant switches to this import).
  - `fillAllNearest(values: Float32Array, nx: number, ny: number): Float32Array` — every NaN cell takes the value of its nearest finite cell (multi-source BFS, 8-connected); input not mutated; all-NaN input returns all-NaN copy.

- [ ] **Step 1: Write failing tests:**

```ts
// inundation.test.ts
classifyCell({ wl: 2, ground: 1, mhhw: 1.8, inPolygon: true })   === 'bay'
classifyCell({ wl: 0, ground: 1, mhhw: 1.8, inPolygon: true })   === 'bay'
classifyCell({ wl: 1.5, ground: 1, mhhw: 1.8, inPolygon: false }) === 'bay'       // wet tidal flat
classifyCell({ wl: 0.5, ground: 1, mhhw: 1.8, inPolygon: false }) === 'dry'       // exposed flat
classifyCell({ wl: 2.5, ground: 1.8, mhhw: 1.8, inPolygon: false }) === 'inundated' // g == mhhw
classifyCell({ wl: 2.0, ground: 2.0, mhhw: 1.8, inPolygon: false }) === 'dry'     // wl == g
classifyCell({ wl: 3, ground: NaN, mhhw: 1.8, inPolygon: false }) === 'dry'       // no DEM
classifyCell({ wl: 3, ground: NaN, mhhw: 1.8, inPolygon: true })  === 'bay'
// extrapolate.test.ts
fillAllNearest([1, N, N, N, N, 5], 6, 1) → [1, 1, 1, 5, 5, 5]
fillAllNearest(all NaN 2x2) → all NaN; input unchanged
```

- [ ] **Step 2: Run** `npm test` → FAIL.
- [ ] **Step 3: Implement** both functions (ties in BFS: first-reached wins).
- [ ] **Step 4: Run** `npm test` → PASS.
- [ ] **Step 5: Commit** `"Add inundation classification rule and full nearest fill"`

### Task 3: CUDEM tile index and mosaic math

**Files:**
- Create: `scripts/cudem-tiles.json` — `[{ "n": "n37x50", "w": "w122x00", "ver": "2022v1" }, …]` (the 20 tiles)
- Modify: `scripts/build-shoreline.py` — load `TILES` from `cudem-tiles.json`; fix the `WATER_THRESHOLD_M` comment to: 0 m NAVD88 ≈ MLLW around the bay (NAVD88 ≈ MSL − 0.97 m per CO-OPS datums), so the polygon is roughly the low-tide line.
- Create: `src/bathymetry/cudem.ts`
- Test: `test/cudem.test.ts`

**Interfaces:**
- Produces:
  - `interface CudemTile { url: string; bounds: LatLonBounds /* nominal 0.25° square */ }`
  - `CUDEM_TILES: CudemTile[]` (built from the JSON)
  - `CUDEM_BASE_DEG = 0.25 / 8100`; `CUDEM_LEVELS = 5`
  - `chooseOverview(degPerScreenPx: number): number` — largest level `i` in 0..4 with `CUDEM_BASE_DEG * 2**i <= degPerScreenPx`, else 0.
  - `interface DemRequest { id: number; bounds: LatLonBounds; degPerScreenPx: number }`
  - `planMosaic(req: DemRequest): { level: number; bounds: LatLonBounds; nx: number; ny: number; tiles: CudemTile[] }` — bounds = request bounds clipped to union of tile bounds; pixel size = level resolution, coarsened by ×2 steps until nx, ny ≤ 4096; tiles = those intersecting.
  - `pasteWindow(out: Float32Array, outBounds: LatLonBounds, outNx: number, outNy: number, src: Float32Array, srcBounds: LatLonBounds, srcNx: number, srcNy: number, clip: LatLonBounds): void` — nearest-neighbour; only writes output pixels whose centre is inside `clip` (the tile's nominal square, so overlaps don't double-write); src −9999 → NaN. Output row 0 = southern edge (matches `latlonToGrid` v=0 at latMin); src row 0 = northern edge (GeoTIFF).

- [ ] **Step 1: Write failing tests:**

```ts
chooseOverview(CUDEM_BASE_DEG * 0.5) === 0
chooseOverview(CUDEM_BASE_DEG * 5)   === 2
chooseOverview(1)                    === 4
planMosaic whole domain (lon -123.04..-121.66, lat 37.41..38.23, degPerScreenPx 0.001): level 4, nx<=4096, ny<=4096
planMosaic for a 0.01° box at 37.6,-122.2 with degPerScreenPx 1e-5: level 0, tiles.length === 1
planMosaic for a box east of -121.75 only: tiles.length === 0
pasteWindow: 2x2 src (north row [1,2], south row [3,-9999]) into 2x2 out, same bounds → out row0 (south) = [3, NaN], row1 = [1, 2]
pasteWindow with clip covering only west half leaves east column untouched (pre-filled NaN)
```

- [ ] **Step 2: Run** `npm test` → FAIL.
- [ ] **Step 3: Implement** `src/bathymetry/cudem.ts`; edit `build-shoreline.py` to read the JSON (path relative to the script file).
- [ ] **Step 4: Run** `npm test` → PASS; `python3 -c "import ast,sys; ast.parse(open('scripts/build-shoreline.py').read())"` → no error.
- [ ] **Step 5: Commit** `"Share CUDEM tile index and add DEM mosaic planning"`

### Task 4: DEM worker and client

**Files:**
- Modify: `package.json` (`npm i -E geotiff@2.1.3`, a `dependencies` entry)
- Create: `src/bathymetry/demWorker.ts`
- Create: `src/bathymetry/demClient.ts`
- Test: `test/demClient.test.ts`

**Interfaces:**
- Consumes: `planMosaic`, `pasteWindow`, `CudemTile`, `DemRequest` (Task 3).
- Produces:
  - `interface DemMosaic { id: number; values: Float32Array /* m NAVD88, NaN = none */; nx: number; ny: number; bounds: LatLonBounds; level: number }`
  - `class DemClient { constructor(makeWorker?: () => Worker); request(bounds: LatLonBounds, degPerScreenPx: number): Promise<DemMosaic | null> /* null if superseded by a later request */; latest(): DemMosaic | null; sampleGround(lon: number, lat: number): number /* m NAVD88, NaN */; dispose(): void }`
  - Worker message in: `DemRequest`; out: `DemMosaic` (values transferred) or `{ id, error: string }`.

- [ ] **Step 1: Write failing tests** using a fake worker (object with `postMessage`/`onmessage`):

```ts
test('a later request supersedes an earlier one: earlier resolves null, latest() is the later mosaic')
test('worker error rejects the request and leaves latest() unchanged')
test('sampleGround returns NaN outside the mosaic and the nearest value inside')
```

- [ ] **Step 2: Run** `npm test` → FAIL.
- [ ] **Step 3: Implement the worker.** One `GeoTIFF` per tile URL via `fromUrl`, cached for the worker's life (geotiff.js keeps its own block cache). For each planned tile: `getImage(level)`, compute the pixel window from the image's `getBoundingBox()` and size, `readRasters({ window, samples: [0], interleave: true })`, then `pasteWindow` with clip = the tile's nominal bounds. Tile failures are logged and skipped (stay NaN). If every tile fails, post `{ id, error }`.
- [ ] **Step 4: Implement the client.** `new Worker(new URL('./demWorker.ts', import.meta.url), { type: 'module' })` as in `src/worker/client.ts`. Track the newest id; resolve older ids with `null`.
- [ ] **Step 5: Run** `npm test` → PASS; `npm run typecheck` → clean.
- [ ] **Step 6: Commit** `"Read CUDEM DEM windows in a worker with geotiff.js"`

### Task 5: Composite inundation mode in ScalarFieldLayer

**Files:**
- Modify: `src/renderer/layers/scalarField.ts`
- Modify: `src/renderer/colormaps.ts` (add `'inundation'`: transparent-free ramp light cyan → deep violet over 0–6 ft; distinct from `water-level` and `bathymetry`)
- Test: `test/colormaps.test.ts` (new, small)

**Interfaces:**
- Consumes: `DemMosaic` (Task 4), `DatumGrid` (Task 1), `M_TO_FT` (Task 2).
- Produces on `ScalarFieldLayer`:
  - `setInundation(opts: { mode: 'level' | 'depth'; wlLand: { values: Float32Array /* m MLLW, fully filled */; nx: number; ny: number; bounds: LatLonBounds }; datum: DatumGrid; valueScale: number /* m→display units for bay value: M_TO_FT for level, 1 for depth */ } | null): void` — null turns the composite off (exact existing behaviour).
  - `setDem(dem: DemMosaic | null): void` — upload R32F; keeps previous texture until replaced.
  - `setInundationRange(range: [number, number], step: number): void` (ft)
- Shader (`FS_LATLON`, new uniforms `uComposite` (0 off, 1 level, 2 depth), `uWlLand`, `uWlBounds`, `uDem`, `uDemBounds`, `uHasDem`, `uDatum`, `uDatumBounds`, `uInunLut`, `uInunRange`, `uInunStep`, `uValueScale`): when `uComposite == 0` the shader path is unchanged. Otherwise compute ground `g = dem + datum.r` (m MLLW: `datum.r` is the height of NAVD88 zero above MLLW, so `g_mllw = g_navd88 + navd88`), `mhhw = datum.g`, `wl` from `uWlLand`, `inPoly = waterMaskAlpha() > 0.5`, apply the Global Constraints rule:
  - bay, level mode → existing colour from `uField` (ft, banded) with mask alpha;
  - bay, depth mode → `wl − g` (m) via `uLut`; no DEM → discard;
  - inundated → `(wl − g) * 3.28084` ft via `uInunLut`, banded by `uInunStep`;
  - dry → discard. Level mode with no DEM → existing path.
- Texture units: 0 field, 1 lut, 2 mask (existing), 3 wlLand, 4 dem, 5 datum (RG32F via `createVectorTexture`), 6 inundation LUT. Reset units 3–6 in the state-restore block.

- [ ] **Step 1: Write failing test** `colormap('inundation')` returns 1024 bytes and every alpha byte is 255.
- [ ] **Step 2: Run** `npm test` → FAIL. Implement the colormap → PASS.
- [ ] **Step 3: Implement** the methods and shader branch. Keep `classifyCell` and the GLSL in the same order of checks; add a comment in each pointing at the other.
- [ ] **Step 4: Run** `npm run typecheck && npm test` → clean/PASS. (Shader correctness is checked in Task 6 in the browser.)
- [ ] **Step 5: Commit** `"Add inundation composite mode to the lat/lon scalar shader"`

### Task 6: Wire up the layers, popup, legend; retire the 250 m DEM

**Files:**
- Modify: `src/demo/main.ts` (`loadSfbofsWaterLevel` ~1040, `loadSfBayWaterDepth` ~1099, legend ~368, `sampleFill`/readouts ~1669–1760, `M_TO_FT`)
- Delete: `src/bathymetry/sfbay.ts`, `src/bathymetry/waterDepth.ts`
- Modify: `README.md` (OFS data-flow section: DEM, datums, caveat copy)

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Shared setup in main.ts.** Lazily create one `DemClient` and load datums once (`loadSfBayDatums(`${BASE_URL}datums/sfbay-datums.json`)` → `interpolateDatums` over the SFBOFS bounds at 276×164). On map `moveend` (debounced 250 ms), while the current variable is `sfbofs-water-level` or `sfbay-water-depth`, call `demClient.request(viewBounds padded 25%, degPerScreenPx)` and pass a non-null result to `scalarLayer.setDem`. Status line shows "loading ground elevation…" while pending; on error, `setDem(null)` and status "ground elevation unavailable — showing water level only".
- [ ] **Step 2: Water Level loader.** Keep today's `uField` (ft, 4-pass fill). Additionally `wlLand = fillAllNearest(rawField.values /* m MLLW */)`; call `scalarLayer.setInundation({ mode: 'level', wlLand, datum, valueScale: M_TO_FT })` and `setInundationRange([0, 6], 0.25)`. Timeline changes call the loader again: only `setInundation`'s `wlLand` changes, DEM/datum untouched.
- [ ] **Step 3: Water Depth loader.** Fetch `zetatomllw` (`'mllw'`), build `wlLand`, `setInundation({ mode: 'depth', … valueScale: 1 })`; `setDataLatLon` gets the same wlLand grid (used only for bounds/sampling). Remove `computeWaterDepth` import and the CPU grid.
- [ ] **Step 4: Turn off elsewhere.** Every other loader path calls `scalarLayer.setInundation(null)`.
- [ ] **Step 5: Second legend.** `const inundationLegend = new Legend(panelRoot)` placed under the main legend, `update('inundation', 0, 6, 'ft above ground', undefined, 0.25)` for the two layers, `hide()` otherwise. Add the caveat copy as a small note under it.
- [ ] **Step 6: Popup.** For the two layers, sample `wl` (wlLand), ground (`demClient.sampleGround` + datum), mhhw, inPolygon (`windLayer.isWaterAt`), run `classifyCell`. Inundated → row "Flooding" = `"≈ X.X ft of water above ground (ground Y.Y ft MLLW)"`; dry with DEM → row "Ground" = `"Y.Y ft MLLW (dry)"`; bay → existing rows. Don't let `isWaterAt` hide inundated points.
- [ ] **Step 7: Delete** `sfbay.ts`, `waterDepth.ts`; grep for `NAVD88_TO_MSL_M`, `fetchSfBayBathymetry`, `computeWaterDepth` → no hits. README update.
- [ ] **Step 8: Run** `npm run typecheck && npm test && npm run build` → all clean.
- [ ] **Step 9: Browser verification** (preview_start `{name}` from `.claude/launch.json`):
  - Water Level, a king-tide/high forecast hour, zoom to Alviso / Foster City / Embarcadero: flooded land drawn in the inundation colours, bay unchanged, mudflats not painted at mean tide.
  - Pan/zoom quickly: network shows Range requests to the CUDEM bucket; no stale mosaics; no console errors.
  - Zoomed out to whole bay: one coarse request per tile, mosaic ≤ 4096.
  - Scrub timeline: no new CUDEM requests.
  - Delta east of 121.75 W: no flood paint, Water Level looks as before.
  - Water Depth: bay depths ~3 ft deeper than before at the same spot (datum fix), crisp shoreline at zoom 15.
  - Block the bucket host in the network tool: Water Level still renders, status shows the fallback message.
  - Click inundated, dry, and bay points: popup rows as Step 6.
  - Screenshot for the user.
- [ ] **Step 10: Commit** `"Show forecast flooding above ground on SF Bay water layers"`
