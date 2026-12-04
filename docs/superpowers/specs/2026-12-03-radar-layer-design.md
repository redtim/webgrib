# Observed radar as a layer in the main app

Status: approved · 2026-12-03 · builds on `radar.html` (branch `feature/radar-viewer`) and
`2026-11-25-radar-archive-timeline-design.md`

Items marked **(proposed)** were chosen while writing this up and have not been agreed.
Change any of them. Everything else was agreed through the mocks or in conversation.

Layout reference: the "Radar Layer Mocks" design canvas (a private artifact belonging to
the owner; not in this repo). Where it and this text differ, this text wins.

## Intent

Observed NEXRAD radar, live and past, becomes a layer in the main app (`index.html`),
instead of a separate page that nothing links to.

## Goals

- Pick **Radar** like any other layer and see the live loop on the app's own map.
- Browse any past day and time range there too, with the existing archive rules.
- Work in easy mode, expert mode and on a phone.
- Never let a viewer mistake observed radar for the model's forecast radar, or past
  data for current data.

## Non-goals

- One shared timeline across observed and forecast data.
- Reading a radar value by clicking the map.
- Picking a radar site from dots on the map (needs a table of site locations).
- New radar capabilities. The deferred issues redtim/webgrib#8–#17 and #19–#23 stay
  deferred. No scan caching. No loop length limit on past ranges.

This work does close redtim/webgrib#18 in effect: radar enters the production build
through the main app. `radar.html` itself stays out of the build.

## Would count as failure

- `radar.html` behaving differently after the refactor.
- Any forecast layer behaving differently when radar is off, apart from the layer list
  changes below.
- Two copies of the loading, playback or Live/Past logic.
- Current-time overlays drawn over past radar.
- Radar downloads or refresh timers continuing while another layer is shown.

## Constraints

- Browser only, reading `unidata-nexrad-level2` directly. TypeScript, no UI framework,
  no new runtime dependencies. Tests under `test/` with the existing `node --test` runner.
- `main` deploys to GitHub Pages on push. Merging is the owner's decision and is not
  part of this work.

## Approaches

| Approach | Trade-off | |
|---|---|---|
| Shared radar controller: logic in a module with no page controls; each page draws its own | Reworks working code first; one copy of the logic, testable on its own | **chosen** |
| Transplant the radar page's controls into the main app | Quicker first result, but cannot look like the mocks, and `src/radar/main.ts` clashes with the app | |
| Rewrite inside the main app | Matches the app's style, but two versions of the logic drift apart | |

The clashes: `src/radar/main.ts` and `ArchiveBar` find elements by page-wide IDs
(`#status`, `#timeline`, `#date`…); `querySelectorAll('[data-mode]')` would also match
`<html data-mode>`; and it replaces the whole query string.

## Structure

- **Controller** (new, `src/radar/controller.ts`). Owns view state (mode, site,
  product, date, zone, range), the frame loop, the scan loader, the day listing, site
  list, playback, live refresh and status messages. No DOM, no MapLibre. Network,
  worker, clock and timers are passed in. It publishes a snapshot to subscribers:
  - view state;
  - every scan the loop wants, oldest first, each marked loaded or not (the loop today
    knows only loaded frames; long loops need both);
  - current frame, playing, number still loading;
  - the day's scans, bounds and listing message or failure;
  - site list, and the problem text if any.
- **start / stop.** `stop` cancels downloads and timers and frees all frames. Starting
  again reloads from the kept view state.
- **Views.** `radar.html` and the main app each subscribe, draw their own controls, set
  the `RadarLayer` frame and move the map. `ArchiveBar` takes a root element instead
  of using page-wide IDs.
- `RadarLayer` gains `setOpacity`.
- Existing modules (`archive`, `loop`, `loader`, `s3`, `worker`, `radarLayer`,
  `timeline`, `colors`) keep their jobs.
- Main app radar code lives in its own files, not inside `src/demo/main.ts`, which only
  wires it in.

## Behaviour in the main app

### Choosing the layer

- Easy mode: **Radar** (sweep icon) and **Forecast radar** (today's `refc` layer,
  renamed from "Radar", clock badge on its thumbnail) sit together at the top of the
  list. **(proposed)** That order applies whether or not radar is on.
- Expert mode: **NEXRAD (observed)** is the first item of the RADAR group; the model
  layers there gain "(fcst)".
- Radar is not added to the GRIB catalog. Choosing any other layer stops radar. The
  forecast hour and model are as they were before (easy mode does not jump to now), and
  the chosen layer starts at its first level, as choosing a layer does today.
- The radar image sits where model fills sit: under roads, borders and place names.
- Switching easy/expert mode keeps loaded frames and playback.

### Layer list while radar is on **(proposed)**

The real list (12 fill layers, 7 overlays) is longer than the mocks and would run
behind the past-range panel. While radar is on, easy mode shows Radar, Forecast radar,
Wind, Gusts, Temperature, Rain, Clouds, Visibility, Lightning, any other overlay that
is switched on, and a **More** button that reveals the rest. The list must end above
the radar bar at any window height, scrolling if needed.

### Radar card (easy mode, top left)

Title "Radar", site menu, **Precipitation | Velocity**, colour scale (Light – Intense;
velocity shows its own scale and "range folded"), opacity. **(proposed)** Velocity
numbers follow the app's speed unit setting; `radar.html` stays in m/s. The easy-mode
velocity scale is labelled "Toward" and "Away" at its ends. Expert mode shows the same
choices in its left panel, labelled with product, tilt, VCP and numeric scale ends.

### Radar bar (bottom; replaces the forecast timeline while radar is on)

- **(proposed)** Radar opens paused on the newest scan, including from a shared link,
  and a Past range opens paused on its first scan, as `radar.html` does now.

- **Live | Past** fixed at the bottom left of the bar in every state.
- Play/pause, then one slider with a tick per scan, first and last times beneath it.
- The scan's time appears once, at the right: date and time, then zone and
  "N min ago" (Live) or "scan N of M" (Past). 12-hour clock. Amber in Past.
- Live: loop length menu (1, 6, 10, 20 scans).
- Past, choosing: the bar expands to previous/next day, date, Local/UTC, the day
  activity timeline ("activity (from file size)"), From, To, the load estimate and
  **Load**.
- Past, loaded: it collapses to the slider with **Change range**.
- Past, loading: ticks show loaded against pending, "Loading N more…", and **Cancel
  loading**. Playback and scrubbing work over what has arrived. **(proposed)** Dragging
  onto a pending tick shows the nearest loaded scan.
- **(proposed)** Ticks closer than a few pixels merge into a band; arrow keys still
  step one scan.

### Coming back to Past **(proposed)**

Frames are freed on leaving, so returning downloads them again. A range that had loaded
completely, and is not "large" by the archive's existing warning rule, reloads by
itself. A large, never-loaded or cancelled range waits for **Load**. The controller
therefore remembers the loaded range separately from the selected one. Shared links keep
today's rule.

### Keyboard **(proposed)**

While radar is on, left/right arrows step scans (not forecast hours), space does
nothing new, and up/down do nothing.

### Overlays and map clicks

- Wind particles and isobars are forecasts: hidden and disabled while radar is on, with
  a short note. Their on/off choice returns with a forecast layer.
- Lightning, water level stations, wave buoys: shown in Live; in Past hidden, disabled
  and marked "Live only", keeping their choice.
- **(proposed)** Tide and current prediction stations: follow the current time in Live;
  "Live only" in Past.
- Clicking the map shows no model readout and no point forecast. Station and buoy
  popups still work where those are shown. An open point forecast closes.
- **(proposed)** Lightning strike details are today a row in the model readout. With
  radar on, clicking a strike opens a popup with just the strike details.

### Site and map position **(proposed)**

- First visit uses KMUX (the radar page's default). After that, the last site used.
- Turning radar on moves the map only if the site's coverage is entirely off screen
  (known once the first scan arrives). Changing site always centres on it, zoom 7, as
  today. Opening a shared link with a map position keeps that position.

### Shareable address

`layer=nexrad` plus the radar page's own names: `site`, `product`, and for Past `mode`,
`date`, `tz`, `from`, `to`. They are merged into the query, leaving `overlays` and the
map hash intact, and removed when another layer is chosen. `t`, `level` and `model` are
left as they were.

### Status and errors **(proposed)**

Loading shows the card's existing spinner. Messages (no scans, listing failed with
**Retry**, out of memory, older format, skipped scans, cancelled) appear in the card's
status line in easy mode and the panel status in expert mode, with the wording
`radar.html` uses now. Frames already loaded stay on screen with their own times.

### Phone (600 px wide and below)

- A **Layers: <name>** button opens a bottom sheet listing every layer and overlay by
  name, replacing the icon-only rail. This applies to all layers, not only radar.
- Top: Layers button, locate button, Expert button.
- Radar bottom panel: site, Precipitation/Velocity, colour scale, slider with play,
  Live | Past, time. **(proposed)** No opacity control.
- Choosing a past day and range on a phone has not been designed. It needs a mock,
  approved before this part is built.
- **(proposed)** Expert mode on a phone gets no new layout.

## Delivery

Each step leaves the app working. **(proposed)** Merging to `main` is not proposed until
all five are done, so phones need no temporary layout or gating in between.

1. Controller; `radar.html` moves onto it and behaves as before.
2. Easy mode, Live.
3. Past, including long loops.
4. Expert mode.
5. Phone, after the past-range mock. It gets its own plan; steps 1–4 share one.

Work happens on a new branch from `feature/radar-viewer` **(proposed)**.

## Checking it

- Controller unit tests with fake network, worker and timers: live refresh, mode and
  site changes dropping stale results, long-loop loaded/pending state, cancel, stop
  freeing frames.
- Unit tests for pure view rules: tick positions, address merging, which overlays are
  allowed, which layers the short list holds.
- The existing tests, `npm run typecheck` and `npm run build` pass.
- Each step is tried in a real browser with real data, in both modes.

## Left to the builder

File names beyond those given, the snapshot's exact shape, styling details within the
app's existing look, and native versus custom date and time fields.
