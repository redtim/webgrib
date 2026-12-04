/**
 * The decisions behind observed radar in the main app: what the address says, which
 * overlays and layers show, and how times and ticks read. No page or map here.
 */

import { PRODUCTS, type ProductId } from '../../radar/colors.js';
import { formatViewState, parseViewState, type ViewState, type Zone } from '../../radar/archive.js';
import type { RadarSnapshot, Slot } from '../../radar/controller.js';

export type RadarPhase = 'off' | 'live' | 'past';

/** The `layer=` value in the address. */
export const RADAR_LAYER_PARAM = 'nexrad';

const SITE = /^[A-Z0-9]{4}$/;
const RADAR_PARAMS = ['site', 'product', 'mode', 'date', 'tz', 'from', 'to'];

export function initialRadarView(search: string, storedSite: string | null, now: Date): ViewState {
  const view = parseViewState(search, now);
  const linked = new URLSearchParams(search).get('site')?.toUpperCase() ?? '';
  if (!SITE.test(linked) && storedSite !== null && SITE.test(storedSite)) view.site = storedSite;
  return view;
}

/** Merge the radar view into an address, leaving everything else in it alone. */
export function writeRadarParams(url: URL, view: ViewState): void {
  for (const name of RADAR_PARAMS) url.searchParams.delete(name);
  url.searchParams.set('layer', RADAR_LAYER_PARAM);
  for (const [name, value] of new URLSearchParams(formatViewState(view))) url.searchParams.set(name, value);
}

export function clearRadarParams(url: URL): void {
  for (const name of RADAR_PARAMS) url.searchParams.delete(name);
  if (url.searchParams.get('layer') === RADAR_LAYER_PARAM) url.searchParams.delete('layer');
}

const FORECAST_OVERLAYS = ['particles', 'isobars'];
const CURRENT_OVERLAYS = ['lightning', 'waterlevels', 'tidepredictions', 'currentpredictions', 'wavebuoys'];

export function overlayState(id: string, phase: RadarPhase): { allowed: boolean; note: '' | 'Live only' | 'Off with radar' } {
  if (phase !== 'off' && FORECAST_OVERLAYS.includes(id)) return { allowed: false, note: 'Off with radar' };
  if (phase === 'past' && CURRENT_OVERLAYS.includes(id)) return { allowed: false, note: 'Live only' };
  return { allowed: true, note: '' };
}

export function overlayVisible(checked: boolean, id: string, phase: RadarPhase): boolean {
  return checked && overlayState(id, phase).allowed;
}

const SHORT_LAYERS = [RADAR_LAYER_PARAM, 'refc', 'wind', 'gust', 'temperature', 'prate', 'cloud-cover', 'vis'];

/** What easy mode lists while radar is on, until "More" is pressed. */
export function shortListIds(activeOverlays: string[]): { layers: string[]; overlays: string[] } {
  return { layers: [...SHORT_LAYERS], overlays: [...new Set(['lightning', ...activeOverlays])] };
}

/** Where each scan sits along the slider, as a percentage of its time span. */
export function tickPositions(slots: Slot[]): number[] {
  if (slots.length === 0) return [];
  const first = slots[0]!.time;
  const span = slots[slots.length - 1]!.time - first;
  return slots.map((s) => (span > 0 ? ((s.time - first) / span) * 100 : 100));
}

/** The tick closest to a point on the slider (the earlier on a tie), -1 if there are none. */
export function nearestSlot(positions: number[], percent: number): number {
  let best = -1;
  positions.forEach((position, i) => {
    if (best < 0 || Math.abs(position - percent) < Math.abs(positions[best]! - percent)) best = i;
  });
  return best;
}

const zoneOption = (zone: Zone) => (zone === 'utc' ? 'UTC' : undefined);

function parts(ms: number, zone: Zone, options: Intl.DateTimeFormatOptions) {
  const format = new Intl.DateTimeFormat('en-US', { ...options, timeZone: zoneOption(zone) });
  const found = Object.fromEntries(format.formatToParts(ms).map((p) => [p.type, p.value]));
  return (type: Intl.DateTimeFormatPartTypes) => found[type] ?? '';
}

/** The scan's time as the radar bar shows it: `main` large, `sub` beneath. */
export function scanLabel(time: number, view: ViewState, index: number, count: number, now: number): { main: string; sub: string; past: boolean } {
  const past = view.mode === 'archive';
  const part = parts(time, view.zone, {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  });
  const date = `${part('month')} ${part('day')}`;
  const day = past ? `${date}, ${part('year')}` : `${part('weekday')}, ${date}`;
  const detail = past ? `scan ${index + 1} of ${count}` : `${Math.max(0, Math.round((now - time) / 60_000))} min ago`;
  return {
    main: `${day} · ${part('hour')}:${part('minute')} ${part('dayPeriod')}`,
    sub: `${part('timeZoneName')} · ${detail}`,
    past,
  };
}

export function clockTime(ms: number, zone: Zone): string {
  const part = parts(ms, zone, { hour: 'numeric', minute: '2-digit' });
  return `${part('hour')}:${part('minute')} ${part('dayPeriod')}`;
}

/** A short axis label such as `3a` or `12p`. */
export function hourMark(ms: number, zone: Zone): string {
  const part = parts(ms, zone, { hour: 'numeric', hour12: true });
  return `${part('hour')}${part('dayPeriod').charAt(0).toLowerCase()}`;
}

const EARTH_RADIUS_M = 6_371_000;

/** True when no part of a radar's coverage circle is inside the map view. */
export function coverageOffScreen(
  site: { latitude: number; longitude: number },
  radiusMeters: number,
  bounds: { west: number; south: number; east: number; north: number },
): boolean {
  // The map can be panned whole turns away; bring the site to the same turn.
  const middle = (bounds.west + bounds.east) / 2;
  const longitude = site.longitude + 360 * Math.round((middle - site.longitude) / 360);
  const nearestLat = Math.max(bounds.south, Math.min(bounds.north, site.latitude));
  const nearestLon = Math.max(bounds.west, Math.min(bounds.east, longitude));

  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const a = Math.sin(radians(nearestLat - site.latitude) / 2) ** 2
    + Math.cos(radians(site.latitude)) * Math.cos(radians(nearestLat))
    * Math.sin(radians(nearestLon - longitude) / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a)) > radiusMeters;
}

/** Words under the easy-mode colour scale; velocity names which way the air moves. */
export function legendEnds(product: ProductId, speedUnit: string): { low: string; mid: string; high: string } {
  return product === 'VEL'
    ? { low: 'Toward', mid: speedUnit, high: 'Away' }
    : { low: 'Light', mid: 'dBZ', high: 'Intense' };
}

/** Which form the bar takes for past radar; `changing` is the viewer asking to choose again. */
export function pastBarView(
  { loading, slots }: Pick<RadarSnapshot, 'loading' | 'slots' | 'loadedRange'>,
  changing: boolean,
): 'choosing' | 'loading' | 'loaded' {
  if (changing || slots.length === 0) return 'choosing';
  return loading > 0 ? 'loading' : 'loaded';
}

/** The line under expert mode's "NEXRAD" heading. */
export function expertSubtitle(site: string, elevation: number | null, vcp: number | null): string {
  return [site, elevation === null ? '' : `${elevation.toFixed(1)}°`, vcp === null ? '' : `VCP ${vcp}`]
    .filter(Boolean)
    .join(' · ');
}

/** What the viewer needs telling, in radar.html's words; empty when all is well. */
export function radarStatus({ view, frame, problem, day }: Pick<RadarSnapshot, 'view' | 'frame' | 'problem' | 'day'>): string {
  const missing = frame && !frame.grids[view.product]
    ? `No ${PRODUCTS[view.product].label.toLowerCase()} in this scan`
    : '';
  return [problem, day.message, missing].filter(Boolean).join('\n');
}
