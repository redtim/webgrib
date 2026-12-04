# Radar as a Layer (steps 1–4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Observed NEXRAD radar, live and past, is a selectable layer in `index.html`, in easy and expert mode.

**Architecture:** The logic in `src/radar/main.ts` moves into a DOM-free `RadarController` with injected network, loader, clock and timers. `radar.html` and the main app each draw their own controls from its snapshots. Main-app radar code lives in `src/demo/radar/`; its decisions are pure functions in `rules.ts`, and `src/demo/main.ts` only wires it in.

**Tech Stack:** TypeScript, Vite, MapLibre GL 4.7.1, `node --test` with tsx. No new dependencies, no UI framework, no DOM test library.

**Spec:** `docs/superpowers/specs/2026-12-03-radar-layer-design.md`. Step 5 (phone) is **not** in this plan.

## Global Constraints

- `radar.html` behaves exactly as before.
- Forecast layers behave exactly as before when radar is off, apart from the layer-list changes.
- One copy of loading, playback and Live/Past logic: the controller.
- No radar downloads or timers while another layer is shown.
- No current-time overlay is drawn over past radar.
- No scan caching; no loop length limit on past ranges; live loop lengths are 1, 6, 10, 20.
- Main app: 12-hour clock; the scan time appears once; amber (`#e3b341`) in Past.
- Names: **Radar**, **Forecast radar**, **NEXRAD (observed)**, "(fcst)", "Live only", **More**, **Change range**, **Cancel loading**.
- Address: `layer=nexrad` plus `site`, `product`, and for Past `mode`, `date`, `tz`, `from`, `to`; `overlays`, `t`, `level`, `model` and the map hash are left alone.
- Work on branch `feature/radar-layer`, cut from `feature/radar-viewer`. Do not merge to or push `main`.
- Commands: `npm test`, `npm run typecheck`, `npm run build`.
- Browser checks use the `webgrib` launch entry (port 5174): `http://localhost:5174/webgrib/`.

## Review Focus

1. A forecast load that finishes, or a timeline or overlay callback that fires, after Radar is chosen: nothing from the forecast may draw over radar. (Task 5)
2. Leaving radar while a listing, refresh or range load is in flight: late results change nothing. (Tasks 1, 2)
3. A shared `layer=nexrad` link with a bad or missing site or range: radar opens on defaults, no crash, no huge automatic download. (Tasks 2, 4)
4. A site with no recent scans, or a failed listing: a message and a way on (another site, Retry), not a spinner forever. (Tasks 1, 2)
5. Switching layers or Live/Past quickly and repeatedly: one refresh timer, one load at a time, overlays end in the state the checkboxes say. (Tasks 1, 4)

---

### Task 1: Controller, live loop

**Files:**
- Create: `src/radar/controller.ts`
- Create: `test/radarController.test.ts`, `test/radarFakes.ts`

**Interfaces:**
- Consumes: `ScanLoader`, `outcomeMessage` (`loader.ts`); `FrameLoop`, `frameDelay` (`loop.ts`); `findRecentScans`, `listSites`, `listScans`, `listSitesOn`, `scanTimeFromKey` (`s3.ts`); `ViewState`, `latestOnly` (`archive.ts`).
- Produces:

```ts
export interface Slot { key: string; time: number; loaded: boolean }
export interface DayListing { scans: ScanFile[]; bounds: [number, number]; message: string; failed: boolean }
export interface RadarSnapshot {
  view: Readonly<ViewState>;
  active: boolean;
  slots: Slot[];          // oldest first; unloaded ones appear only while loading
  index: number;          // slot of the frame in view, -1 if none
  frame: Scan | null;
  playing: boolean;
  loading: number;
  problem: string;
  day: DayListing;
  sites: string[];        // always includes view.site
  loopLength: number;     // starts at 10
  loadedRange: Range | null;
}
export interface RadarDeps {
  loader: Pick<ScanLoader, 'load' | 'cancel'>;
  findRecentScans: typeof findRecentScans;
  listScans: typeof listScans;
  listSites: typeof listSites;
  listSitesOn: typeof listSitesOn;
  now(): Date;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** The view changed in a way worth recording in the address. */
  viewSettled(view: Readonly<ViewState>): void;
}
export class RadarController {
  constructor(deps: RadarDeps, initial: ViewState);
  subscribe(listener: (s: RadarSnapshot) => void): () => void;
  snapshot(): RadarSnapshot;
  start(options?: { autoLoad?: boolean }): void;
  stop(): void;
  refresh(): Promise<void>;
  setSite(site: string): void;
  setProduct(product: ProductId): void;
  setLoopLength(count: number): void;
  setPlaying(playing: boolean): void;
  seek(slot: number): void;   // nearest loaded slot, ties to the earlier
  step(by: number): void;     // over loaded frames only
}
```

The behaviour is that of `src/radar/main.ts` today (`refresh`, `loadScans`, `abandonLoads`, `clearFrames`, the site/count handlers, playback, the 60 s refresh). Read it first and carry each rule over. `start` is idempotent; `stop` pauses, abandons loads, invalidates pending listings, clears the timer and replaces the loop.

`test/radarFakes.ts` exports `fakeDeps()`: a `RadarDeps` whose listings are promises the test resolves, whose `loader` records `keys` and handlers and lets the test deliver scans and outcomes, and whose timers sit in an array run by `tick()`; plus `key(site, 'HHMMSS')` and `scan(key)` builders.

- [ ] **Step 1: Branch and commit the design and this plan**

```bash
git checkout -b feature/radar-layer
git add docs/superpowers/specs/2026-12-03-radar-layer-design.md docs/superpowers/plans/2026-12-03-radar-layer.md
git commit -m "docs: design and plan for radar as a layer"
```

- [ ] **Step 2: Write the failing tests** in `test/radarController.test.ts`, one `test()` each:
  - `start lists and loads the newest 10 scans, newest first`: loader keys are the listed keys reversed; `loading === 10`; `slots.length === 10`, all `loaded: false`.
  - `a delivered scan becomes the frame and marks its slot loaded`: `frame.key`, `index`, `loading === 9`.
  - `opens paused on the newest scan`: after all arrive, `playing === false`, `index === 9`.
  - `no scans reports the site`: `problem === 'No scans from KMUX since yesterday (UTC)'`, `loading === 0`.
  - `a failed listing shows its message and the next tick retries`.
  - `refresh runs every 60 s and only once at a time`: two `start()` calls leave one timer; a tick during a pending listing does not list again.
  - `changing site drops late results from the old one`: resolve the old listing and deliver an old scan after `setSite('KTLX')`; `frame === null`, loader never receives old keys.
  - `changing site keeps playing in live`.
  - `setLoopLength(1) pauses and reloads`.
  - `stop cancels the load, clears timers and frees frames`: `slots === []`, `frame === null`, zero timers, late scan ignored, late `listSites` ignored.
  - `a failed scan's slot disappears once loading ends`.
  - `seek to an unloaded slot goes to the nearest loaded one`.
  - `playback steps with frameDelay timing and wraps`: delays 300, and 1500 on the newest.
  - `setProduct and setSite call viewSettled; playback and frames do not`.

- [ ] **Step 3: Run** `npm test` — Expected: the new file fails with "Cannot find module '../src/radar/controller.js'"; everything else passes.

- [ ] **Step 4: Implement `RadarController`** in `src/radar/controller.ts`. No `document`, `window`, `location`, `history` or MapLibre references. Notify subscribers after every state change.

- [ ] **Step 5: Run** `npm test && npm run typecheck` — Expected: all pass, no type errors.

- [ ] **Step 6: Commit** — `git commit -m "Add radar controller with the live loop"`

---

### Task 2: Controller, past radar

**Files:**
- Modify: `src/radar/controller.ts`, `test/radarController.test.ts`

**Interfaces:**
- Consumes: `dayBounds`, `utcFolders`, `scansBetween`, `estimateLoad`, `dateOf`, `MIN_DATE` (`archive.ts`).
- Produces, added to `RadarController`:

```ts
setMode(mode: 'live' | 'archive'): void;
setDate(date: string): void;      // clamped to MIN_DATE..today
setZone(zone: Zone): void;
selectRange(range: Range, final: boolean): void;  // viewSettled only when final
loadRange(): Promise<void>;
cancelLoad(): void;               // keeps what arrived
retryDay(): void;
```

Carry over `openDay`, `loadRange`, `selectRange` and the date, zone and mode handlers from `src/radar/main.ts`. New rules from the design: `loadedRange` is set when a load ends `'done'` and cleared when a new load starts. `start()` after a `stop()` passes `autoLoad` only if `loadedRange` equals `view.range`; the first `start` uses its option. Auto-load never starts a "large" estimate.

- [ ] **Step 1: Write the failing tests:**
  - `setMode('archive') lists the day without downloading`: loader not called.
  - `loadRange loads oldest first and rests on the first scan`: keys ascending, `index === 0` after arrivals, `playing === false`.
  - `cancelLoad keeps arrived frames and reports it`: `problem === 'Loading cancelled at 3 of 5 scans'`.
  - `a failed day listing is retryable`: `day.failed`, message starts `Could not list this day:`; `retryDay` lists again.
  - `an empty day says so`: `'KMUX has no files on this date'`.
  - `a shared small range auto-loads; a large one waits`: build the large case from file sizes over `WARN_BYTES`.
  - `a range in a link that runs backwards loads nothing`.
  - `returning after a complete load reloads it`.
  - `returning after a cancelled, never-loaded or large range waits for Load` (three asserts).
  - `stop during a day listing ignores the late result`.
  - `setDate clamps and clears the range`; `setZone keeps the chosen scans' date`.
  - `a drag does not settle the view until it ends`.

- [ ] **Step 2: Run** `npm test` — Expected: new tests fail with "is not a function".
- [ ] **Step 3: Implement** the methods above.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: pass.
- [ ] **Step 5: Commit** — `git commit -m "Add past radar to the controller"`

---

### Task 3: `radar.html` on the controller

**Files:**
- Modify: `src/radar/main.ts` (becomes a view), `src/radar/archiveView.ts`, `radar.html`

**Interfaces:**
- Produces: `new ArchiveBar(root: HTMLElement, events: ArchiveBarEvents, options?: { hourMark?: (ms: number, zone: Zone) => string })`. It finds its parts inside `root` by `data-archive="date|prev|next|from|to|to-label|summary|load|timeline"` and zone buttons by `[data-zone]`. `hourMark` is passed to `Timeline` and defaults to `timeOfDay`.

`main.ts` keeps only the map, base-map fallback, legend drawing, text formatting, `spaced` address writing (from `viewSettled`, via `formatViewState`), recentring (`jumpTo` zoom 7 when `frame.site` differs from the last centred), `layer.setFrame` when frame key or product changes, and event wiring. Add the `data-archive` attributes to `radar.html`; keep its IDs for the CSS.

- [ ] **Step 1: Record the current behaviour** in a browser before editing: live loop, play, scrub, VEL, site change, archive day, drag, load, cancel, reload of the bookmarked URL. Screenshot live and archive.
- [ ] **Step 2: Rewrite** `main.ts` over the controller and give `ArchiveBar` its root.
- [ ] **Step 3: Run** `npm test && npm run typecheck` — Expected: pass.
- [ ] **Step 4: Repeat Step 1's list** at `http://localhost:5174/webgrib/radar.html` — Expected: same text, same address-bar changes, same screenshots apart from newer data; no console errors.
- [ ] **Step 5: Commit** — `git commit -m "Move radar.html onto the shared controller"`

---

### Task 4: Main-app radar rules

**Files:**
- Create: `src/demo/radar/rules.ts`, `test/radarRules.test.ts`

**Interfaces:**
- Consumes: `ViewState`, `parseViewState`, `formatViewState` (`archive.ts`); `Slot` (`controller.ts`). Import nothing that touches `localStorage` or the DOM (so not `units.ts`).
- Produces:

```ts
export type RadarPhase = 'off' | 'live' | 'past';
export const RADAR_LAYER_PARAM = 'nexrad';
export function initialRadarView(search: string, storedSite: string | null, now: Date): ViewState;
export function writeRadarParams(url: URL, view: ViewState): void;
export function clearRadarParams(url: URL): void;
export function overlayState(id: string, phase: RadarPhase): { allowed: boolean; note: '' | 'Live only' | 'Off with radar' };
export function shortListIds(activeOverlays: string[]): { layers: string[]; overlays: string[] };
export function tickPositions(slots: Slot[]): number[];                 // percent, by time
export function nearestSlot(positions: number[], percent: number): number;
export function scanLabel(time: number, view: ViewState, index: number, count: number, now: number): { main: string; sub: string; past: boolean };
export function hourMark(ms: number, zone: Zone): string;               // '12a', '3a', '12p'
export function coverageOffScreen(site: { latitude: number; longitude: number }, radiusMeters: number,
  bounds: { west: number; south: number; east: number; north: number }): boolean;
```

Rules: `initialRadarView` uses the URL's site, else the stored site if it matches `^[A-Z0-9]{4}$`, else `KMUX`. Overlay ids are those of `EASY_OVERLAYS`; `particles` and `isobars` are `Off with radar` in both radar phases; `lightning`, `waterlevels`, `tidepredictions`, `currentpredictions`, `wavebuoys` are `Live only` in `past`. Short list layers, in order: `nexrad, refc, wind, gust, temperature, prate, cloud-cover, vis`; overlays: `lightning` plus the active ones. `scanLabel` live: `main` "Thu, Nov 26 · 8:14 AM", `sub` "PST · 12 min ago"; past: `main` "May 20, 2013 · 8:12 PM", `sub` "UTC · scan 10 of 17".

- [ ] **Step 1: Write the failing tests:** one per rule above, with the exact strings, plus:
  - `writeRadarParams keeps overlays, t, level, model and the hash` and replaces `layer=wind` with `layer=nexrad`.
  - `writeRadarParams in live removes mode, date, tz, from, to`.
  - `clearRadarParams removes only radar names`.
  - `a bad site or range in a link falls back` (`site=zz`, `from=abc`).
  - `overlayState is 'allowed' for every id when off`.
  - `tickPositions of one slot is [100]`, of none `[]`, and of two scans with equal times does not return NaN.
  - `coverageOffScreen` true for KTLX over a California view, false when any part of the circle is in view.
  - Format tests pass `view.zone = 'utc'`, or set `process.env.TZ = 'America/Los_Angeles'` at the top of the file for the local case.
- [ ] **Step 2: Run** `npm test` — Expected: fails, module not found.
- [ ] **Step 3: Implement** `rules.ts`.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: pass.
- [ ] **Step 5: Commit** — `git commit -m "Add rules for radar in the main app"`

---

### Task 5: Choosing Radar (easy mode), map layer, card, address

**Files:**
- Create: `src/demo/radar/radarMode.ts`, `src/demo/radar/card.ts`
- Modify: `src/demo/main.ts`, `src/demo/easyMode.ts`, `src/demo/timeline.ts`, `src/radar/radarLayer.ts`, `index.html`

**Interfaces:**
- Consumes: Tasks 1, 2, 4.
- Produces:

```ts
// radarMode.ts
export class RadarMode {
  // search and hadMapHash are as the page was opened, before anything rewrote the address
  constructor(opts: { map: maplibregl.Map; beforeId: string; search: string; hadMapHash: boolean;
    onSnapshot(s: RadarSnapshot): void; onViewSettled(): void });
  readonly controller: RadarController;
  get on(): boolean;
  get phase(): RadarPhase;
  enter(options?: { shared?: boolean }): void;  // shared: opened from a link, so autoLoad
  leave(): void;
}
// radarLayer.ts
setOpacity(opacity: number): void;
// timeline.ts
stop(): void;                     // end forecast playback
// easyMode.ts
EasyUIOptions.onRadar(): void;  setRadarActive(on: boolean): void;
// card.ts
export class RadarCard { constructor(root: HTMLElement, controller: RadarController); render(s: RadarSnapshot): void; hide(): void }
```

Wiring in `main.ts`:
- Choosing Radar: stop forecast playback, bump `loadGen`, hide the scalar, wind and isobar layers, close the point forecast and popup, `radarMode.enter()`.
- `loadLevel`, `loadParticleOverlay` and `fetchAndShowIsobars` return at once while `radarMode.on`.
- `selectVariable` calls `radarMode.leave()` first when on, and then loads the level (even when called with `load = true` by the rail or panel).
- `syncUrl` writes radar params when on, else clears them and writes as today.
- Startup: `layer=nexrad` enters radar (after map load) instead of loading a variable; `urlTime`, `selectNow` still set the timeline without drawing.
- `RadarLayer` is added before `ofm-coastline` on enter and removed on leave.
- Recentre: on a user's site change, `jumpTo` zoom 7. On enter, only when `coverageOffScreen` and not `hadMapHash` for a shared link; radius is `firstGate + gateCount * gateSpacing` of the first frame.
- Store the site in `localStorage['gribwebview-radar-site']` on every settled view.

`easyMode.ts`: add the **Radar** item (sweep icon, as inline SVG) first under Weather; move `refc` directly after it, relabel it "Forecast radar" with a clock badge. The card shows title "Radar", site menu, Precipitation | Velocity, colour scale (REF labels "Light", "dBZ", "Intense"; VEL "Toward", the user's speed unit, "Away", plus "range folded"; redraw on `onUnitChange`), the existing opacity slider (drives both layers), the spinner while `loading > 0` or listing, and `problem` / `day.message` in `#easy-status`, plus "Base map unavailable" handling left to the app as today.

- [ ] **Step 1: Write the failing test** in `test/radarRules.test.ts`: `legendEnds('VEL', 'kt')` returns `{ low: 'Toward', mid: 'kt', high: 'Away' }` and `legendEnds('REF', 'kt')` returns `{ low: 'Light', mid: 'dBZ', high: 'Intense' }`. Add `legendEnds(product: ProductId, speedUnit: string)` to `rules.ts`.
- [ ] **Step 2: Run** `npm test` — Expected: FAIL, `legendEnds` is not exported.
- [ ] **Step 3: Implement** `legendEnds`, `setOpacity`, `Timeline.stop`, `RadarMode`, `RadarCard`, the rail changes and the wiring.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: pass.
- [ ] **Step 5: Check in the browser:**
  - Choose Radar: live frames appear under roads and labels; card as described; address gains `layer=nexrad&site=…`, keeps `overlays` and hash.
  - Review Focus 1 has no automated test (it is wiring in `main.ts`), so check it here with care.
  - Choose Wind within a second of Radar, and Radar within a second of Wind: no forecast pixels over radar, no radar over Wind.
  - With `overlays=particles,isobars&layer=nexrad` in the address: neither draws.
  - Leave radar: same forecast hour and model as before; network panel shows no further bucket requests after 70 s.
- [ ] **Step 6: Commit** — `git commit -m "Make Radar selectable in the main app"`

---

### Task 6: Radar bar, Live

**Files:**
- Create: `src/demo/radar/bar.ts`
- Modify: `index.html`, `src/demo/main.ts`

**Interfaces:**
- Produces: `export class RadarBar { constructor(root: HTMLElement, controller: RadarController); render(s: RadarSnapshot): void; hide(): void }`, root `<div id="radar-bar" hidden>`.

Layout, left to right: Live | Past (bottom left of the bar), play/pause, a `role="slider"` track with one tick per slot at `tickPositions`, first and last times under it, the `scanLabel` block, loop length menu. `#timeline-bar` is hidden while radar is on. Pointer press and drag call `seek(nearestSlot(...))` and pause. Keyboard: while radar is on, the document handler maps Left/Right to `step(∓1)` and pause, and ignores Up/Down; this also covers a focused track. The "N min ago" text updates at least every 30 s.

- [ ] **Step 1: Implement** the bar, its styles (centred like `#timeline-bar` in both modes) and the keyboard branch. Its logic is already tested in Tasks 1 and 4.
- [ ] **Step 2: Run** `npm test && npm run typecheck` — Expected: pass.
- [ ] **Step 3: Check in the browser** at 1280×800: play, pause, drag, arrows, loop lengths 1 and 20, site change while playing; Live | Past does not move; time appears only in the bar; forecast timeline returns on leaving and arrows step forecast hours again.
- [ ] **Step 4: Commit** — `git commit -m "Add the radar time bar"`

---

### Task 7: Overlays, clicks and the short layer list

**Files:**
- Modify: `src/demo/main.ts`, `src/demo/easyMode.ts`, `src/demo/tides.ts`, `index.html`

**Interfaces:**
- Consumes: `overlayState`, `shortListIds`.
- Produces: `EasyUI.setOverlayAvailability(id: string, state: ReturnType<typeof overlayState>): void`; `EasyUI.setShortList(ids: ReturnType<typeof shortListIds> | null): void` (null shows all, no More button); `TideStationManager.setSuppressed(suppressed: boolean): void`.

One function in `main.ts`, `applyRadarPhase(phase)`, sets every overlay from `overlayState` and the checkbox: show only if allowed and checked; `box.disabled = !allowed`; never change `checked`. It runs on enter, leave, Live/Past change and checkbox change. Wave buoys use their `setVisible`; lightning its `setVisible`; stations `setSuppressed`, which must also hold against map moves and in-flight station fetches. In Live, call `tideManager.setForecastTime(new Date())` on enter and with each refresh; on leave, restore `timeline.validDate()`.

Clicks while radar is on: buoys, then stations (if allowed), then a lightning hit opens a popup with only the strike's time (and, in expert, location). No readout, no forecast button.

Short list: while on, show `shortListIds`, then a **More** button that reveals the rest (reset to short on each enter). `#easy-rail`'s `max-height` ends 12 px above the radar bar, tracked with a `ResizeObserver` writing `--radar-bar-h`.

- [ ] **Step 1: Write the failing test** in `test/radarRules.test.ts`: `overlayVisible(checked, id, phase)` — true only when checked and allowed; a table over all seven ids, three phases, both checkbox values.
- [ ] **Step 2: Run** `npm test` — Expected: FAIL, `overlayVisible` is not exported.
- [ ] **Step 3: Implement** `overlayVisible` in `rules.ts` and the wiring above.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: pass.
- [ ] **Step 5: Check in the browser:** all overlays on, then switch Live → Past → Live → Wind quickly: each ends matching its checkbox; in Past nothing current is drawn, even after panning; clicks as above; at 1280×800 and 1280×600 the list stops above the bar.
- [ ] **Step 6: Commit** — `git commit -m "Gate overlays and shorten the layer list under radar"`

---

### Task 8: Past radar in the main app

**Files:**
- Modify: `src/demo/radar/bar.ts`, `index.html`, `src/demo/radar/rules.ts`, `test/radarRules.test.ts`

**Interfaces:**
- Consumes: `ArchiveBar(root, events, { hourMark })`.
- Produces: `export function pastBarView(s: Pick<RadarSnapshot, 'loading' | 'slots' | 'loadedRange'>, changing: boolean): 'choosing' | 'loading' | 'loaded'`.

`choosing`: the bar expands with previous/next day, date, Local | UTC, activity timeline labelled "activity (from file size)", From, To, summary and Load; Live | Past stays at bottom left. `loading`: slider with loaded and pending ticks in different shades, "Loading N more…", **Cancel loading**. `loaded`: slider and **Change range**. After a cancel with frames held, the view is `loaded`. Times and the label are amber.

- [ ] **Step 1: Write the failing tests:** `pastBarView` returns `choosing` with no frames and no load; `loading` while `loading > 0` and `slots.length > 0`; `loaded` with frames and `loading === 0` (complete or cancelled); `choosing` when `changing` is true.
- [ ] **Step 2: Run** `npm test` — Expected: FAIL, `pastBarView` is not exported.
- [ ] **Step 3: Implement** it and the three bar states, with `.track`, `.selection`, `.handle`, `.ticks` styles copied from `radar.html` and scoped under `#radar-bar`.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: pass.
- [ ] **Step 5: Check in the browser:** KTLX, 2013-05-20, UTC, 19:30–20:45: summary shows "17 scans"; load, play, Change range; a range of 80 or more scans shows pending ticks and cancels cleanly; reload the page on that address; leave and return (small range reloads by itself); switch Local/UTC; at 1280×600 nothing overlaps.
- [ ] **Step 6: Commit** — `git commit -m "Add past radar to the main app"`

---

### Task 9: Expert mode

**Files:**
- Create: `src/demo/radar/expert.ts`
- Modify: `src/demo/panel.ts`, `src/demo/main.ts`, `index.html`, `src/demo/radar/rules.ts`, `test/radarRules.test.ts`

**Interfaces:**
- Produces: `PanelOptions.onRadar(): void`; `Panel.setRadarActive(on: boolean): void`; `export class RadarPanel { constructor(root: HTMLElement, controller: RadarController); render(s: RadarSnapshot): void; hide(): void }`; `export function expertSubtitle(site: string, elevation: number | null, vcp: number | null): string`.

RADAR group: **NEXRAD (observed)** first, tag "live + past"; the other items in that group display "(fcst)" (display only; catalog labels unchanged). While radar is on the panel header reads "NEXRAD" with the subtitle, and shows numeric colour scale (REF −10 to 80 dBZ; VEL in the user's unit), site menu, product buttons "Reflectivity · 0.5° tilt" and "Velocity · 0.5° tilt" (tilt from the frame), status text, and under the disabled overlays "Forecast overlays are off while observed radar is shown." The forecast legend, level slider and model status are hidden. Switching easy/expert does not touch the controller.

- [ ] **Step 1: Write the failing tests:** `expertSubtitle('KLWX', 0.5, 215)` is `'KLWX · 0.5° · VCP 215'`; with nulls, `'KLWX'`.
- [ ] **Step 2: Run** `npm test` — Expected: FAIL, not exported.
- [ ] **Step 3: Implement** the function, `RadarPanel` and the `Panel` changes.
- [ ] **Step 4: Run** `npm test && npm run typecheck` — Expected: pass.
- [ ] **Step 5: Check in the browser:** switch modes during live playback and during a past load (frames and playback survive); hide layers in the panel (bar recentres); choose Composite Reflectivity (fcst) and back.
- [ ] **Step 6: Commit** — `git commit -m "Add radar to expert mode"`

---

### Task 10: Whole-feature check

**Files:**
- Modify: `README.md` if it lists layers or pages

- [ ] **Step 1: Run** `npm test && npm run typecheck && npm run build` — Expected: all pass; the build output includes a radar worker chunk.
- [ ] **Step 2: Serve the built app** (add a `vite preview` launch entry if none) and choose Radar — Expected: frames load; no console errors.
- [ ] **Step 3: Regression pass** with radar off: Wind, Temperature, a GEFS layer, an SF Bay layer, point forecast, isobars, particles, shared forecast link. Open `radar.html` once more.
- [ ] **Step 4: Commit** any documentation change, and report what was and was not checked. Do not push or merge without being asked.
