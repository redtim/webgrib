# SF Bay inundation above ground — design (first cut)

Date: 2026-12-03
Status: draft for approval

## Intent

The SF Bay water-level forecast (SFBOFS `zetatomllw`, shown in ft MLLW) stops
at the shoreline polygon today. We want the forecast to also show **land that
would be under water** — wherever the forecast water surface is above the
ground — and how deep that water is on the ground. This turns a tide-height
map into a coastal-flooding map for king tides and surge.

First cut is a pure "bathtub" comparison: every land cell whose ground is below
the forecast water surface counts as inundated, whether or not water can
actually flow there. **Future work:** a connectivity / flow-path check so that
diked or levee-protected low ground (Foster City, Alviso, salt ponds, Delta
islands) is not shown flooded unless water has a path to it.

## Goals

- Pull in a high-resolution DEM for the Bay Area: NCEI CUDEM 1/9 arc-second
  (~3 m) topobathy, the same source as the shoreline mask.
- On the water-level layer, render land cells where water surface > ground,
  coloured by **depth of water above ground** (ft) in their own colour scale,
  distinct from the water-level colours (user choice A).
- Use **MHHW** as the line between "bay" and "inundated land": ground below
  local MHHW is the tidal bay (shows the layer's normal value — water level or
  water depth); ground at or above MHHW that is under the water surface is
  inundation (shows depth above ground).
- Water Depth layer uses the same 3 m DEM instead of the ~250 m strided 1/3″ DEM.
- Fix the datum bug: the code assumes NAVD88 ≈ MSL − 0.035 m; NOAA station
  datums show NAVD88 ≈ MSL − 0.97 m around the bay (SF 0.97, Alameda 0.98,
  Redwood City 0.98, Pt Reyes 0.94). Water Depth currently reads ~0.93 m too
  shallow. Fix `NAVD88_TO_MSL_M` usage and correct the comment in
  `scripts/build-shoreline.py` (0 m NAVD88 ≈ MLLW, not MSL; the mask itself
  stays as built).

## Non-goals

- Flow-path / hydraulic connectivity (future work, above).
- Coverage east of 121.75 W (no 1/9″ CUDEM there); the Delta keeps today's
  behaviour with no inundation.
- Rebuilding the shoreline polygon, or changing currents / particle layers.
- Waves, runup, rainfall/river flooding — water surface is SFBOFS only.

## Anti-goals

- Showing ordinary intertidal mudflats as "flooding" on every high tide (that's
  why MHHW is the boundary).
- Getting the datum wrong — under-forecasting flooding by ~3 ft would make the
  layer actively misleading.
- Shipping or hosting gigabytes of DEM, or making the default (zoomed-out) map
  load noticeably slower.

## Constraints and facts found

- CUDEM tiles: `noaa-nos-coastal-lidar-pds` S3 bucket, 20 tiles of 0.25° (list
  in `scripts/build-shoreline.py`), ~214 MB each. They are COGs: float32,
  deflate, 512×512 blocks, overviews at 3/6/12/24/49 m, nodata −9999, elevation
  in m NAVD88. The bucket returns `Access-Control-Allow-Origin: *` and honours
  `Range` GETs, so the browser can read byte ranges directly.
- SFBOFS regular grid (~0.0025°, ~275 m) has NaN over land; today
  `fillMissingNearest` grows it 4 passes (~1.1 km) before the polygon clips.
- `ScalarFieldLayer` (WebGL2) already renders lat/lon fields with a
  screen-space water-mask texture (`WaterMaskGL`).
- NOAA CO-OPS datums API (`/mdapi/prod/webapi/stations/{id}/datums.json`)
  gives MLLW, MSL, MHHW, NAVD88 per station.

## Approaches considered

1. **Read CUDEM COGs in the browser (chosen).** A worker uses geotiff.js to
   read only the visible window at an overview matched to zoom; the shader
   compares water level to ground per pixel. No build step or hosting, full 3 m
   when zoomed in. Costs: a new dependency, a few hundred KB–few MB per
   pan/zoom (cached), reliance on NOAA's bucket/CORS.
2. **Prebuilt elevation tile pyramid** (Python → z10–16 PNG tiles of low land).
   Fastest runtime, but ~50–150 MB of tiles needs hosting (R2) and rebuilds.
3. **Single ~10 m raster in `public/`.** Simplest, but too coarse for
   street-level flooding — defeats the point of a high-res DEM.

User picked 1; switch to 2 later if load times hurt.

## Design

### Datum field
- New build script `scripts/build-datums.py` (or `.mjs`) queries CO-OPS for
  stations inside the SFBOFS domain that publish NAVD88 and MHHW, and writes
  `public/datums/sfbay-datums.json`: `[{id, name, lat, lon, navd88_mllw_m,
  mhhw_mllw_m, msl_mllw_m}]`, values relative to MLLW.
- Client interpolates (inverse-distance weighting) onto a coarse lat/lon grid
  covering the domain (e.g. the SFBOFS grid) giving, per location:
  `navd88→mllw` offset and MHHW (ft MLLW). Uploaded as a small RG32F texture.
- Water Depth also uses this field (see decision 1 below); the constant
  `NAVD88_TO_MSL_M` goes away.

### DEM source (`src/bathymetry/cudem.ts` + worker)
- Tile index: the 20 tiles from `build-shoreline.py`, moved to a shared JSON
  the script and client both read.
- Request: viewport bounds (+ margin) and target resolution (≈ screen px size
  in degrees). Pick the coarsest overview at least that fine (cap at 3 m),
  read the window from each intersecting tile with geotiff.js `readRasters`,
  mosaic into one Float32 lat/lon grid (NaN for nodata / no tile).
- Runs in a Web Worker; re-requested on `moveend` (debounced); previous grid
  stays on screen until the new one arrives. geotiff.js block cache keeps
  repeat views cheap.
- Zoomed out (whole bay), the 49 m overview is ~1 block per tile, so first
  load is small.

### Water-level field over land
- For the inundation comparison the water level must exist inland: fill the
  zeta grid by nearest neighbour across **all** NaN cells (not just 4 passes)
  for the comparison; the water-colour region stays as today.

### Rendering and classification (per pixel, in the shader)
Inputs: water level `wl` (ft MLLW), ground `g` (DEM NAVD88 → ft MLLW via datum
field), `mhhw` (ft MLLW), shoreline mask, layer value.

- Inside shoreline polygon → bay: layer's normal colour (today's behaviour).
- Else if DEM present and `g < mhhw` and `wl > g` → bay (tidal flat currently
  wet): layer's normal colour.
- Else if DEM present and `g ≥ mhhw` and `wl > g` → **inundated**: colour by
  `wl − g` (ft) with a new `inundation` colormap (e.g. 0–6 ft).
- Else transparent (dry land, or exposed flat at low tide).
- No DEM (Delta, outside tiles) → today's polygon/model-mask behaviour.

This applies to both the Water Level and Water Depth layers (same calculation,
water surface minus ground; only the bay-side value differs).

### UI
- Second legend bar "Flooding above ground (ft)" shown with these layers.
- Inspect popup: on inundated land show "≈ X.X ft of water above ground
  (ground Y.Y ft MLLW)"; in bay unchanged.
- Status line notes DEM loading.
- A short on-screen/README note that the first cut does not check whether
  water can reach low ground.

## Decisions settled after builder review (Claude's calls — check these)

1. **One water surface for both layers.** Both Water Level and Water Depth
   fetch `zetatomllw` (ft MLLW) for the comparison, so they flag the same land
   as flooded. Ground converts NAVD88 → MLLW via the station-IDW field. Water
   Depth no longer fetches MSL `zeta`, so its datum fix comes down to this
   conversion. `NAVD88_TO_MSL_M` is deleted, not retuned. The leftover mismatch
   between the model's MLLW surface and the station-interpolated one is
   accepted for the first cut (expected to be a few hundredths of a metre near
   stations).
2. **Water Depth is computed per pixel in the shader** as `wl − g` from the
   3 m DEM, the same path as inundation. `src/bathymetry/sfbay.ts` and the CPU
   250 m grid in `waterDepth.ts` are retired. Until the DEM window arrives, or
   where a tile has nodata, Water Depth is blank and the status line says the
   DEM is loading. Water Level falls back to today's rendering in those places.
   So `ScalarFieldLayer` gets a computed-value path (field + DEM + datum
   textures), not only an overlay.
3. **Between timeline frames only the water surface changes.** The DEM and
   datum textures persist across forecast hours. Each frame fetches zeta,
   fills it over land, and re-uploads that ~553×329 texture only. No new
   smoothing or interpolation between hours is added.

## Left to the builder
- Exact worker/messaging shape, debounce timing, margin size.
- Whether DEM sampling lives in `ScalarFieldLayer` (extra optional textures and
  uniforms) or a separate custom layer drawn above it — whichever keeps the
  existing layers unchanged when no DEM is set.
- Inundation colormap colours and range; legend layout.
- IDW details (power, station set) as long as interpolated values match
  station datums at the stations.
- Tests: datum interpolation, overview selection, mosaicking, and the
  classification rule as a pure function mirrored by the shader.
