/**
 * Departure Planner rules: the route, ETAs at each leg, per-cell and per-row
 * verdicts, the wind-against-current check, the best departure and the
 * plain-language reason. Pure functions only: no DOM, no fetching, so they
 * can be unit-tested with synthetic conditions.
 */

import type { Verdict } from '../../app/charts.js';

export interface LatLon {
  lat: number;
  lon: number;
}

export interface Stop extends LatLon {
  name: string;
  /** Shape points travelled through on the way TO this stop (not columns). */
  via?: Array<[number, number]>;
  /** Open water: sea state applies here. */
  exposed?: boolean;
}

export interface Trip {
  id: string;
  name: string;
  stops: Stop[];
  /** Return the same way after the last stop. */
  outAndBack: boolean;
  /** Stop index whose wind and current get the chart (e.g. the Gate). */
  key: number;
}

export interface Visit extends LatLon {
  name: string;
  stop: number;
  dir: 'out' | 'back' | 'start';
  exposed: boolean;
}

export interface Segment {
  path: LatLon[];
  nm: number;
  /** Rough course over ground, degrees true. */
  course: number;
}

export interface Route {
  visits: Visit[];
  /** segments[i] runs from visits[i] to visits[i+1]. */
  segments: Segment[];
  totalNm: number;
}

export interface Limits {
  speedKt: number;
  windKt: number;
  gustKt: number;
  seaFt: number;
}

export const DEFAULT_LIMITS: Limits = { speedKt: 5.5, windKt: 25, gustKt: 30, seaFt: 6.5 };

const NM_KM = 1.852;
const toRad = Math.PI / 180;

export function distanceNm(a: LatLon, b: LatLon): number {
  const dLat = (b.lat - a.lat) * toRad;
  const dLon = (b.lon - a.lon) * toRad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLon / 2) ** 2;
  return (2 * 6371 * Math.asin(Math.sqrt(x))) / NM_KM;
}

/** Initial great-circle bearing a → b, degrees true. */
export function bearing(a: LatLon, b: LatLon): number {
  const y = Math.sin((b.lon - a.lon) * toRad) * Math.cos(b.lat * toRad);
  const x = Math.cos(a.lat * toRad) * Math.sin(b.lat * toRad) - Math.sin(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.cos((b.lon - a.lon) * toRad);
  return ((Math.atan2(y, x) / toRad) + 360) % 360;
}

/** Smallest angle between two directions, 0–180. */
export function angleDiff(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return d;
}

/** The order the trip visits its stops, with the path and distance of each segment. */
export function buildRoute(trip: Trip): Route {
  const visits: Visit[] = trip.stops.map((s, i) => ({ name: s.name, lat: s.lat, lon: s.lon, stop: i, dir: i === 0 ? 'start' : 'out', exposed: !!s.exposed }));
  if (trip.outAndBack) {
    for (let i = trip.stops.length - 2; i >= 0; i--) {
      const s = trip.stops[i]!;
      visits.push({ name: s.name, lat: s.lat, lon: s.lon, stop: i, dir: 'back', exposed: !!s.exposed });
    }
  }
  const segments: Segment[] = [];
  for (let i = 0; i + 1 < visits.length; i++) {
    const a = visits[i]!;
    const b = visits[i + 1]!;
    // Shape points belong to the higher-index stop of the pair; reverse them on the way back.
    const outward = b.stop > a.stop;
    const viaOf = trip.stops[outward ? b.stop : a.stop]!.via ?? [];
    const via = (outward ? viaOf : [...viaOf].reverse()).map(([lat, lon]) => ({ lat, lon }));
    const path: LatLon[] = [{ lat: a.lat, lon: a.lon }, ...via, { lat: b.lat, lon: b.lon }];
    let nm = 0;
    for (let k = 1; k < path.length; k++) nm += distanceNm(path[k - 1]!, path[k]!);
    segments.push({ path, nm, course: bearing(path[0]!, path[path.length - 1]!) });
  }
  return { visits, segments, totalNm: segments.reduce((t, s) => t + s.nm, 0) };
}

/** Nearest item to `p` with its distance in km. */
export function nearest<T extends LatLon>(p: LatLon, items: T[]): { item: T; km: number } | null {
  let best: { item: T; km: number } | null = null;
  for (const it of items) {
    const km = distanceNm(p, it) * NM_KM;
    if (!best || km < best.km) best = { item: it, km };
  }
  return best;
}

/** Direction a tidal current sets toward, given its signed speed (positive flood). */
export function setDirection(signedKt: number, floodDir: number | null, ebbDir: number | null): number | null {
  const fd = floodDir ?? (ebbDir != null ? (ebbDir + 180) % 360 : null);
  const ed = ebbDir ?? (floodDir != null ? (floodDir + 180) % 360 : null);
  return signedKt >= 0 ? fd : ed;
}

/**
 * Component of the current along a course: positive helps, negative hinders.
 * Null when the station publishes no directions.
 */
export function alongTrack(signedKt: number | null, floodDir: number | null, ebbDir: number | null, course: number): number | null {
  if (signedKt == null) return null;
  const set = setDirection(signedKt, floodDir, ebbDir);
  if (set == null) return null;
  return Math.abs(signedKt) * Math.cos(angleDiff(set, course) * toRad);
}

/**
 * Time at each visit for a departure. Speed over ground is boat speed plus
 * the along-track current (floored at 1 kt), integrated in small steps.
 */
export function etaTimes(
  depart: number,
  segments: Segment[],
  boatKt: number,
  along?: (seg: number, t: number) => number | null,
  stepMin = 5,
): number[] {
  const out = [depart];
  let t = depart;
  segments.forEach((seg, i) => {
    let left = seg.nm;
    let guard = 0;
    while (left > 1e-9 && guard++ < 10_000) {
      const sog = Math.max(1, boatKt + (along?.(i, t) ?? 0));
      const stepNm = (sog * stepMin) / 60;
      if (stepNm >= left) {
        t += (left / sog) * 3600_000;
        left = 0;
      } else {
        t += stepMin * 60_000;
        left -= stepNm;
      }
    }
    out.push(t);
  });
  return out;
}

/** Linear interpolation of a series aligned to `times`; null outside or across gaps. */
export function interp(times: number[], values: (number | null)[], t: number): number | null {
  const n = times.length;
  if (n === 0 || t < times[0]! || t > times[n - 1]!) return null;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= t) lo = mid;
    else hi = mid;
  }
  const a = values[lo];
  const b = values[hi];
  if (t === times[lo]) return a ?? null;
  if (t === times[hi]) return b ?? null;
  if (a == null || b == null) return null;
  return a + ((t - times[lo]!) / (times[hi]! - times[lo]!)) * (b - a);
}

/** Interpolate a direction in degrees (shortest way round). */
export function interpDir(times: number[], values: (number | null)[], t: number): number | null {
  const s = interp(times, values.map((v) => (v == null ? null : Math.sin(v * toRad))), t);
  const c = interp(times, values.map((v) => (v == null ? null : Math.cos(v * toRad))), t);
  if (s == null || c == null) return null;
  return ((Math.atan2(s, c) / toRad) + 360) % 360;
}

/**
 * Use `primary` where it has values (e.g. HRRR, 48 h) and `fallback` beyond
 * (best_match). Returns the merged values and which source filled each step.
 */
export function mergeSeries(
  times: number[],
  primary: { times: number[]; values: (number | null)[] } | null,
  fallback: { times: number[]; values: (number | null)[] } | null,
): { values: (number | null)[]; from: Array<'primary' | 'fallback' | null> } {
  const pi = new Map(primary?.times.map((t, i) => [t, i]) ?? []);
  const fi = new Map(fallback?.times.map((t, i) => [t, i]) ?? []);
  const values: (number | null)[] = [];
  const from: Array<'primary' | 'fallback' | null> = [];
  for (const t of times) {
    const p = pi.has(t) ? primary!.values[pi.get(t)!] : null;
    const f = fi.has(t) ? fallback!.values[fi.get(t)!] : null;
    if (p != null) {
      values.push(p);
      from.push('primary');
    } else if (f != null) {
      values.push(f);
      from.push('fallback');
    } else {
      values.push(null);
      from.push(null);
    }
  }
  return { values, from };
}

/** go / marginal (within `margin` of the limit) / over. */
export function level(v: number | null, limit: number, margin = 0.15): Verdict {
  if (v == null) return 'none';
  if (v > limit) return 'over';
  if (v > limit * (1 - margin)) return 'marginal';
  return 'go';
}

const RANK: Record<Verdict, number> = { none: -1, go: 0, marginal: 1, nogo: 2, over: 3 };

export function worst(vs: Verdict[]): Verdict {
  let w: Verdict = 'none';
  for (const v of vs) if (RANK[v] > RANK[w]) w = v;
  return w;
}

export const isBad = (v: Verdict) => v === 'over' || v === 'nogo';

export interface WindCurrent {
  windFrom: number | null;
  windKt: number | null;
  /** Signed, positive flood. */
  currentKt: number | null;
  floodDir: number | null;
  ebbDir: number | null;
}

/**
 * Wind blowing against a strong current stacks up short, steep chop:
 * current ≥ 1.5 kt setting within 60° of straight into a wind of ≥ 12 kt
 * (e.g. an ebb out the Gate against the afternoon westerly).
 */
export function windAgainstCurrent(w: WindCurrent, minCurrent = 1.5, minWind = 12): boolean | null {
  if (w.windFrom == null || w.windKt == null || w.currentKt == null) return null;
  const set = setDirection(w.currentKt, w.floodDir, w.ebbDir);
  if (set == null) return null;
  if (Math.abs(w.currentKt) < minCurrent || w.windKt < minWind) return false;
  // The wind blows toward windFrom + 180; "against" means the current sets toward where the wind comes from.
  return angleDiff(set, w.windFrom) <= 60;
}

export interface CellConditions {
  wind: number | null;
  gust: number | null;
  windDir: number | null;
  /** Signed current at the nearest station, positive flood. */
  current: number | null;
  floodDir: number | null;
  ebbDir: number | null;
  /** Along-track component of the current on the course leaving/arriving here. */
  along: number | null;
  /** Significant wave height, ft; only at exposed visits. */
  sea: number | null;
}

export interface CellResult {
  cond: CellConditions;
  verdict: Verdict;
  chop: boolean;
  /** Highest value / limit among wind, gust, sea. */
  ratio: number;
  /** Short reasons for anything not "go", most severe first. */
  reasons: string[];
}

export function tideWord(signedKt: number): 'flood' | 'ebb' {
  return signedKt >= 0 ? 'flood' : 'ebb';
}

export function cellVerdict(c: CellConditions, lim: Limits): CellResult {
  if (c.wind == null && c.gust == null) return { cond: c, verdict: 'none', chop: false, ratio: 0, reasons: [] };
  const parts: Array<{ v: Verdict; text: string }> = [];
  const wv = level(c.wind, lim.windKt);
  if (wv !== 'go' && wv !== 'none') parts.push({ v: wv, text: `wind ${Math.round(c.wind!)} kt` });
  const gv = level(c.gust, lim.gustKt);
  if (gv !== 'go' && gv !== 'none') parts.push({ v: gv, text: `gusts ${Math.round(c.gust!)} kt` });
  const sv = level(c.sea, lim.seaFt);
  if (sv !== 'go' && sv !== 'none') parts.push({ v: sv, text: `seas ${c.sea!.toFixed(1)} ft` });
  const chop = windAgainstCurrent({ windFrom: c.windDir, windKt: c.wind, currentKt: c.current, floodDir: c.floodDir, ebbDir: c.ebbDir }) === true;
  if (chop) parts.push({ v: 'marginal', text: `${tideWord(c.current!)} ${Math.abs(c.current!).toFixed(1)} kt against ${Math.round(c.wind!)} kt wind: chop` });
  parts.sort((a, b) => RANK[b.v] - RANK[a.v]);
  const ratio = Math.max(
    c.wind != null ? c.wind / lim.windKt : 0,
    c.gust != null ? c.gust / lim.gustKt : 0,
    c.sea != null ? c.sea / lim.seaFt : 0,
  );
  return { cond: c, verdict: worst(['go', ...parts.map((p) => p.v)]), chop, ratio, reasons: parts.map((p) => p.text) };
}

/** Daylight check: back by sunset is go, within 30 min after is marginal, later is no-go. Same before sunrise. */
export function daylightVerdict(depart: number, back: number, sunrise: number | null, sunset: number | null): { verdict: Verdict; reason?: string } {
  const grace = 30 * 60_000;
  let v: Verdict = 'go';
  let reason: string | undefined;
  if (sunset != null && back > sunset) {
    v = back > sunset + grace ? 'nogo' : 'marginal';
    reason = back > sunset + grace ? 'back after dark' : 'back after sunset';
  }
  if (sunrise != null && depart < sunrise) {
    const dv: Verdict = depart < sunrise - grace ? 'nogo' : 'marginal';
    if (RANK[dv] > RANK[v]) {
      v = dv;
      reason = dv === 'nogo' ? 'leaves before first light' : 'leaves before sunrise';
    }
  }
  return { verdict: v, reason };
}

export interface Row {
  depart: number;
  etas: number[];
  cells: CellResult[];
  daylight: Verdict;
  daylightReason?: string;
  verdict: Verdict;
  past: boolean;
  /** Lower is better. */
  score: number;
  /** Reasons, worst first, with where/when. */
  reasons: string[];
}

export interface PlanInput {
  route: Route;
  departures: number[];
  limits: Limits;
  now: number;
  sunrise: number | null;
  sunset: number | null;
  /** Conditions at visit `i` at time `t`. */
  sample: (visit: number, t: number) => CellConditions;
  /** Along-track current on segment `seg` at time `t` (kt, + helps), for ETAs. */
  along?: (seg: number, t: number) => number | null;
}

export function scoreRow(verdict: Verdict, cells: CellResult[], hours: number, daylight: Verdict = 'go'): number {
  const known = cells.filter((c) => c.verdict !== 'none');
  const maxR = known.reduce((m, c) => Math.max(m, c.ratio), 0);
  const meanR = known.length ? known.reduce((s, c) => s + c.ratio, 0) / known.length : 1;
  const chop = cells.filter((c) => c.chop).length;
  const missing = cells.length - known.length;
  // Among equally ranked rows, prefer fewer near-limit legs and getting back in daylight.
  const nearLimit = known.filter((c) => RANK[c.verdict] > RANK.go).length;
  const dark = RANK[daylight] > RANK.go ? 12 : 0;
  return RANK[verdict] * 100 + maxR * 10 + meanR * 5 + chop * 2 + missing * 3 + nearLimit * 3 + dark + hours * 0.5;
}

export function planDay(p: PlanInput): Row[] {
  return p.departures.map((depart) => {
    const etas = etaTimes(depart, p.route.segments, p.limits.speedKt, p.along);
    const cells = etas.map((t, i) => cellVerdict(p.sample(i, t), p.limits));
    const back = etas[etas.length - 1]!;
    const day = daylightVerdict(depart, back, p.sunrise, p.sunset);
    const known = cells.filter((c) => c.verdict !== 'none');
    const verdict = known.length === 0 ? 'none' : worst([...known.map((c) => c.verdict), day.verdict]);
    const reasons: string[] = [];
    const ordered = cells
      .map((c, i) => ({ c, i }))
      .filter(({ c }) => c.reasons.length)
      .sort((a, b) => RANK[b.c.verdict] - RANK[a.c.verdict] || b.c.ratio - a.c.ratio);
    for (const { c, i } of ordered) reasons.push(`${c.reasons[0]} at ${p.route.visits[i]!.name}`);
    if (day.reason) {
      if (RANK[day.verdict] >= RANK[ordered[0]?.c.verdict ?? 'go']) reasons.unshift(day.reason);
      else reasons.push(day.reason);
    }
    const hours = (back - depart) / 3600_000;
    return { depart, etas, cells, daylight: day.verdict, daylightReason: day.reason, verdict, past: depart < p.now, score: scoreRow(verdict, cells, hours, day.verdict), reasons };
  });
}

/** Index of the best departure (not past, has data), or -1. */
export function bestRow(rows: Row[]): number {
  let best = -1;
  rows.forEach((r, i) => {
    if (r.past || r.verdict === 'none') return;
    if (best < 0 || r.score < rows[best]!.score) best = i;
  });
  return best;
}

export const workable = (r: Row | undefined) => !!r && !r.past && (r.verdict === 'go' || r.verdict === 'marginal');

/** Short label for a row in a departures list. */
export function rowLabel(r: Row): string {
  if (r.past) return 'Past';
  if (r.verdict === 'none') return 'No data';
  if (r.verdict === 'go') return 'Within limits';
  const first = r.reasons[0] ?? '';
  return first.charAt(0).toUpperCase() + first.slice(1);
}

/**
 * Plain-language reason for the chosen departure, built from the data:
 * the current at the key stop, the windiest point of the trip, and what
 * changes for a later (or earlier) departure.
 */
export function explain(rows: Row[], idx: number, route: Route, keyStop: number, fmt: (t: number) => string): string {
  const r = rows[idx];
  if (!r) return '';
  const out: string[] = [];
  // Current at the key stop (both passes on an out-and-back).
  const cur: string[] = [];
  r.cells.forEach((c, i) => {
    const v = route.visits[i]!;
    if (v.stop !== keyStop || c.cond.current == null) return;
    const where = `at ${v.name} ${fmt(r.etas[i]!)}${v.dir === 'back' ? ' (return)' : ''}`;
    if (Math.abs(c.cond.current) < 0.3) {
      cur.push(`near slack ${where}`);
      return;
    }
    const word = tideWord(c.cond.current);
    const spd = Math.abs(c.cond.current).toFixed(1);
    const rel = c.cond.along == null || Math.abs(c.cond.along) < 0.3 ? '' : c.cond.along > 0 ? ' with you' : ' against you';
    cur.push(`${word} ${spd} kt${rel} ${where}`);
  });
  if (cur.length) out.push(cap(cur.join('; ')) + '.');
  // Windiest point.
  let wi = -1;
  r.cells.forEach((c, i) => {
    if (c.cond.wind != null && (wi < 0 || c.cond.wind > r.cells[wi]!.cond.wind!)) wi = i;
  });
  if (wi >= 0) {
    const c = r.cells[wi]!.cond;
    const g = c.gust != null && c.gust > c.wind! ? `, gusts ${Math.round(c.gust)}` : '';
    if (c.wind! < 10) out.push(`Light wind all trip (at most ${Math.round(c.wind!)} kt${g}).`);
    else out.push(`Windiest at ${route.visits[wi]!.name} around ${fmt(r.etas[wi]!)}: ${Math.round(c.wind!)} kt${g}.`);
  }
  if (r.reasons.length) out.push(`Watch: ${r.reasons.slice(0, 2).join('; ')}.`);
  // Contrast with a later departure that is worse, else an earlier one.
  const worse = (o: Row) => !o.past && o.verdict !== 'none' && RANK[o.verdict] > RANK[r.verdict];
  const later = rows.slice(idx + 1).find(worse);
  const earlier = [...rows.slice(0, idx)].reverse().find(worse);
  const c = later ?? earlier;
  if (c && c.reasons[0]) out.push(`Leaving at ${fmt(c.depart)}: ${c.reasons[0]}.`);
  return out.join(' ');
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The most common first reason among rows that don't work (for "nothing works" days). */
export function commonBlocker(rows: Row[]): string | null {
  const counts = new Map<string, number>();
  for (const r of rows) {
    if (r.past || !isBad(r.verdict) || !r.reasons[0]) continue;
    const key = r.reasons[0].replace(/\d+(\.\d+)?/g, '#');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let best: string | null = null;
  let n = 0;
  for (const [k, v] of counts) if (v > n) [best, n] = [k, v];
  if (!best) return null;
  return rows.find((r) => r.reasons[0] && r.reasons[0].replace(/\d+(\.\d+)?/g, '#') === best)!.reasons[0]!;
}

/** Departure times every `stepMin` from `fromH` to `toH` (local hours) on the day starting at `dayStart`. */
export function departureTimes(dayStart: number, fromH = 6, toH = 15, stepMin = 30): number[] {
  const out: number[] = [];
  for (let m = fromH * 60; m <= toH * 60; m += stepMin) {
    const d = new Date(dayStart);
    d.setHours(0, m, 0, 0);
    out.push(d.getTime());
  }
  return out;
}

/** The value in `list` falling inside [dayStart, dayStart + 24 h), e.g. that day's sunset. */
export function inDay(list: (number | null)[], dayStart: number): number | null {
  for (const t of list) if (t != null && t >= dayStart && t < dayStart + 86400_000) return t;
  return null;
}
