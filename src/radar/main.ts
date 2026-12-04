/** Radar viewer page (radar.html): draws the controller's live loop and archive browsing. */

import maplibregl from 'maplibre-gl';
import { dateOf, formatViewState, parseViewState, type ViewState } from './archive.js';
import { ArchiveBar } from './archiveView.js';
import { fallBackIfStyleFails } from './basemap.js';
import { browserRadarDeps } from './browserDeps.js';
import { buildLut, PRODUCTS, RANGE_FOLDED_COLOR, type ProductId } from './colors.js';
import { RadarController, type RadarSnapshot } from './controller.js';
import { RadarLayer } from './radarLayer.js';
import { spaced } from './throttle.js';

const STYLE_TIMEOUT_MS = 10_000;

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const siteSelect = element<HTMLSelectElement>('site');
const statusLine = element('status');
const playButton = element<HTMLButtonElement>('play');
const scrubber = element<HTMLInputElement>('scrub');
const countSelect = element<HTMLSelectElement>('count');
const progressLine = element('progress');
const legend = element<HTMLCanvasElement>('legend');
const legendLabels = element('legend-labels');
const productButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-product]')];
const modeButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-mode]')];

/** Which frame and product the map layer holds, to skip needless uploads. */
let drawn = '';
let centredSite = '';
/** Set when the base map could not be loaded. */
let mapNote = '';
/** What the controls were last drawn from, so playback does not redraw them. */
let drawnSites = '';
let drawnBar: unknown[] = [];
let drawnProduct: ProductId | '' = '';

const syncUrl = spaced(() => {
  try {
    history.replaceState(null, '', formatViewState(controller.snapshot().view as ViewState));
  } catch (error) {
    console.warn(error); // a stale address is not worth interrupting anything for
  }
}, 400);

const controller = new RadarController(browserRadarDeps(syncUrl), parseViewState(location.search, new Date()));

// ── Map ──

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/dark',
  center: [-96, 38],
  zoom: 3.5,
});
map.addControl(new maplibregl.NavigationControl(), 'top-right');
const layer = new RadarLayer();
fallBackIfStyleFails(
  {
    on: (type, listener) => void map.on(type, listener),
    setStyle: (style) => void map.setStyle(style, { diff: false }),
  },
  { version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#0b0d10' } }] },
  () => {
    mapNote = 'Base map unavailable';
    render(controller.snapshot());
  },
  STYLE_TIMEOUT_MS,
);

// ── Drawing ──

const bar = new ArchiveBar(element('archive'), {
  date: (date) => controller.setDate(date),
  zone: (zone) => controller.setZone(zone),
  range: (range, final) => controller.selectRange(range, final),
  load: () => void controller.loadRange(),
  // The load reports itself cancelled and keeps what arrived.
  cancel: () => controller.cancelLoad(),
  retry: () => controller.retryDay(),
});

function renderBar({ view, day, loading }: RadarSnapshot): void {
  const today = dateOf(Date.now(), view.zone);
  const busy = view.mode === 'archive' && loading > 0;
  const inputs = [view.date, view.zone, today, view.range?.from, view.range?.to, day, busy];
  if (inputs.every((value, i) => value === drawnBar[i])) return;
  drawnBar = inputs;
  bar.render({
    date: view.date,
    zone: view.zone,
    today,
    range: view.range,
    scans: day.scans,
    bounds: day.bounds,
    message: day.message,
    loading: busy,
    failed: day.failed,
  });
}

function whenText(time: Date, view: RadarSnapshot['view']): string {
  const clock = { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' } as const;
  if (view.mode === 'live') {
    const minutes = Math.max(0, Math.round((Date.now() - time.getTime()) / 60_000));
    return `${time.toLocaleTimeString([], clock)} · ${minutes} min ago`;
  }
  const timeZone = view.zone === 'utc' ? 'UTC' : undefined;
  return time.toLocaleString([], { ...clock, timeZone, year: 'numeric', month: 'short', day: 'numeric' });
}

function scanText({ view, frame, problem, loading }: RadarSnapshot): string {
  if (!frame) {
    if (problem) return problem;
    if (view.mode === 'live' || loading > 0) return 'Loading…';
    return `${view.site} archive\nChoose a time range below`;
  }
  const grid = frame.grids[view.product];
  const detail = grid
    ? `${grid.elevation.toFixed(1)}° tilt · VCP ${frame.vcp}`
    : `No ${PRODUCTS[view.product].label.toLowerCase()} in this scan`;
  return [`${frame.site} · ${whenText(frame.time, view)}`, detail, problem].filter(Boolean).join('\n');
}

function drawLegend(product: ProductId): void {
  const { label, unit, min, max, stops } = PRODUCTS[product];
  const lut = buildLut(PRODUCTS[product]);
  // Show only the part of the table the stops use.
  const low = stops[0]![0];
  const high = product === 'REF' ? 80 : stops[stops.length - 1]![0];
  const context = legend.getContext('2d')!;
  for (let x = 0; x < legend.width; x++) {
    const value = low + (x / legend.width) * (high - low);
    const i = Math.min(255, Math.floor(((value - min) / (max - min)) * 256)) * 4;
    context.fillStyle = `rgb(${lut[i]}, ${lut[i + 1]}, ${lut[i + 2]})`;
    context.fillRect(x, 0, 1, legend.height);
  }
  const note = product === 'VEL' ? `<i style="background: rgb(${RANGE_FOLDED_COLOR})"></i>range folded` : label;
  legendLabels.innerHTML = `<span>${low}</span><span>${unit} · ${note}</span><span>${high}</span>`;
}

function render(snapshot: RadarSnapshot): void {
  const { view, frame, slots, playing, loading, sites } = snapshot;

  const grid = frame?.grids[view.product];
  const next = frame && grid ? `${frame.key} ${view.product}` : '';
  if (next !== drawn) {
    layer.setFrame(frame && grid ? { latitude: frame.latitude, longitude: frame.longitude, product: view.product, grid } : null);
    drawn = next;
  }
  if (frame && centredSite !== frame.site) {
    centredSite = frame.site;
    map.jumpTo({ center: [frame.longitude, frame.latitude], zoom: 7 });
  }

  document.body.classList.toggle('archive', view.mode === 'archive');
  for (const button of modeButtons) button.setAttribute('aria-pressed', String(button.dataset.mode === view.mode));
  element('archive').hidden = view.mode !== 'archive';

  const siteList = `${view.site} ${sites.join()}`;
  if (siteList !== drawnSites) {
    drawnSites = siteList;
    siteSelect.replaceChildren(...sites.map((id) => new Option(id, id, false, id === view.site)));
    siteSelect.value = view.site;
  }
  if (view.product !== drawnProduct) {
    drawnProduct = view.product;
    for (const button of productButtons) button.setAttribute('aria-pressed', String(button.dataset.product === view.product));
    drawLegend(view.product);
  }
  if (view.mode === 'archive') renderBar(snapshot);

  playButton.textContent = playing ? '❚❚' : '▶';
  playButton.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  const loaded = slots.filter((s) => s.loaded);
  const count = loaded.length;
  const position = Math.max(0, loaded.findIndex((s) => s.key === frame?.key));
  scrubber.max = String(Math.max(0, count - 1));
  scrubber.value = String(position);
  scrubber.disabled = count < 2;
  playButton.disabled = count < 2 && !playing;
  progressLine.textContent = [
    count > 0 ? `Frame ${position + 1} of ${count}` : '',
    loading > 0 ? `loading ${loading} more` : '',
  ].filter(Boolean).join(' · ');
  statusLine.textContent = [scanText(snapshot), mapNote].filter(Boolean).join('\n');
}

// ── Events ──

siteSelect.addEventListener('change', () => controller.setSite(siteSelect.value));
for (const button of productButtons) {
  button.addEventListener('click', () => controller.setProduct(button.dataset.product as ProductId));
}
for (const button of modeButtons) {
  button.addEventListener('click', () => controller.setMode(button.dataset.mode as ViewState['mode']));
}
playButton.addEventListener('click', () => controller.setPlaying(!controller.snapshot().playing));
scrubber.addEventListener('input', () => {
  controller.setPlaying(false);
  const { slots } = controller.snapshot();
  const chosen = slots.filter((s) => s.loaded)[Number(scrubber.value)];
  if (chosen) controller.seek(slots.indexOf(chosen));
});
countSelect.addEventListener('change', () => controller.setLoopLength(Number(countSelect.value)));

controller.subscribe(render);

map.on('load', () => {
  // Under the first label layer, so place names stay readable.
  const labels = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
  map.addLayer(layer, labels);
  syncUrl();
  controller.start({ autoLoad: true });
});
