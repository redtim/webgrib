/**
 * Pure decision logic for the Trail workspace: route geometry and timing,
 * per-start verdicts along the route, best-start selection, and the trail
 * wetness (drying) model. No DOM, no fetches.
 */

import { distanceKm, hm, dayHm, day } from '../../app/format.js';
import type { Verdict } from '../../app/charts.js';
import type { Activity, RouteDef, Waypoint } from './routes.js';

export const KM_PER_MI = 1.609344;
export const KT_TO_MPH = 1.15078;

// ---------------------------------------------------------------- route

export interface RouteStop extends Waypoint {
  /** Cumulative trail miles at this stop. */
  mi: number;
  /** Index into the route's unique waypoints (for data lookups). */
  pointIndex: number;
}

/** Expand a route into ordered stops (mirroring out-and-backs, closing loops) with cumulative miles. */
export function buildStops(r: RouteDef): RouteStop[] {
  const idx = r.waypoints.map((_, i) => i);
  let order = idx;
  if (r.outAndBack) order = [...idx, ...idx.slice(0, -1).reverse()];
  else if (r.loop) order = [...idx, 0];
  const stops: RouteStop[] = [];
  let mi = 0;
  order.forEach((pi, k) => {
    const w = r.waypoints[pi]!;
    if (k > 0) {
      const prev = r.waypoints[order[k - 1]!]!;
      mi += (distanceKm(prev, w) * r.trailFactor) / KM_PER_MI;
    }
    stops.push({ ...w, mi, pointIndex: pi });
  });
  return stops;
}

/** Total miles and climb (sum of positive elevation steps between stops; misses small rollers). */
export function routeStats(stops: RouteStop[]): { miles: number; gainFt: number } {
  let gain = 0;
  for (let i = 1; i < stops.length; i++) gain += Math.max(0, stops[i]!.elevFt - stops[i - 1]!.elevFt);
  return { miles: stops[stops.length - 1]?.mi ?? 0, gainFt: gain };
}

/** Cumulative minutes from the start to each stop: miles / pace + climb × minutes per 1,000 ft. */
export function stopMinutes(stops: RouteStop[], act: Pick<Activity, 'minPer1000ft'>, paceMph: number): number[] {
  const pace = Math.max(0.5, paceMph);
  const out: number[] = [0];
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1]!;
    const b = stops[i]!;
    const climb = Math.max(0, b.elevFt - a.elevFt);
    out.push(out[i - 1]! + ((b.mi - a.mi) / pace) * 60 + (climb / 1000) * act.minPer1000ft);
  }
  return out;
}

// ---------------------------------------------------------------- conditions

/** Conditions at one place and hour, in trail units. */
export interface Conditions {
  /** Precipitation probability, %. */
  pop: number | null;
  /** Hourly precipitation, in. */
  precip: number | null;
  gustMph: number | null;
  windMph: number | null;
  /** J/kg */
  cape: number | null;
  tempF: number | null;
  aqi: number | null;
}

export interface SunTimes {
  rise: number;
  set: number;
}

export type IssueCode = 'showers' | 'chance' | 'gust' | 'lightning' | 'heat' | 'dark' | 'aqi' | 'mud';

export interface Issue {
  code: IssueCode;
  verdict: Verdict;
  /** Chip label, e.g. "Ridge gusty". */
  label: string;
  /** Data behind it, e.g. "32 mph gusts". */
  detail: string;
  t: number;
  where: string;
  exposed: boolean;
}

export interface Limits {
  popNoGo: number;
  popMarginal: number;
  precipNoGo: number;
  gustMarginal: number;
  gustOver: number;
  capeLightning: number;
  capePop: number;
  heatF: number;
  aqiMarginal: number;
  aqiOver: number;
  /** Wetness index (in) at or above which the trail counts as muddy. */
  mud: number;
  /** Minutes of usable twilight before sunrise / after sunset. */
  twilightMin: number;
}

export const LIMITS: Limits = {
  popNoGo: 50,
  popMarginal: 30,
  precipNoGo: 0.02,
  gustMarginal: 30,
  gustOver: 40,
  capeLightning: 800,
  capePop: 20,
  heatF: 90,
  aqiMarginal: 100,
  aqiOver: 150,
  mud: 0.2,
  twilightMin: 20,
};

const RANK: Record<Verdict, number> = { go: 0, none: 0, marginal: 1, nogo: 2, over: 2 };
export const verdictRank = (v: Verdict) => RANK[v];

/** All issues for one place/time. `sun` is the day's sunrise/sunset if known. */
export function issuesAt(
  c: Conditions,
  t: number,
  where: string,
  exposed: boolean,
  sun: SunTimes | null,
  L: Limits = LIMITS,
): Issue[] {
  const out: Issue[] = [];
  const add = (code: IssueCode, verdict: Verdict, label: string, detail: string) =>
    out.push({ code, verdict, label, detail, t, where, exposed });
  const pop = c.pop ?? 0;
  if (pop >= L.popNoGo || (c.precip ?? 0) >= L.precipNoGo) {
    const wet = (c.precip ?? 0) >= L.precipNoGo;
    add('showers', 'over', 'Showers', wet ? `${(c.precip ?? 0).toFixed(2)} in/h rain (${Math.round(pop)}% chance)` : `${Math.round(pop)}% showers`);
  } else if (pop >= L.popMarginal) {
    add('chance', 'marginal', 'Chance of showers', `${Math.round(pop)}% showers`);
  }
  if (exposed && c.gustMph != null) {
    if (c.gustMph >= L.gustOver) add('gust', 'over', 'Ridge gusts', `${Math.round(c.gustMph)} mph gusts`);
    else if (c.gustMph >= L.gustMarginal) add('gust', 'marginal', 'Ridge gusty', `${Math.round(c.gustMph)} mph gusts`);
  }
  if ((c.cape ?? 0) >= L.capeLightning && pop >= L.capePop) {
    add('lightning', 'over', 'Lightning risk', `CAPE ${Math.round(c.cape!)} J/kg with ${Math.round(pop)}% showers`);
  }
  if (c.tempF != null && c.tempF >= L.heatF) add('heat', 'marginal', 'Hot', `${Math.round(c.tempF)}°F`);
  if (sun && (t < sun.rise - L.twilightMin * 60_000 || t > sun.set + L.twilightMin * 60_000)) add('dark', 'marginal', 'Dark', t < sun.rise ? `before sunrise ${hm(sun.rise)}` : `after sunset ${hm(sun.set)}`);
  if (c.aqi != null) {
    if (c.aqi > L.aqiOver) add('aqi', 'over', 'Unhealthy air', `AQI ${Math.round(c.aqi)}`);
    else if (c.aqi > L.aqiMarginal) add('aqi', 'marginal', 'Poor air', `AQI ${Math.round(c.aqi)}`);
  }
  return out;
}

export function worstVerdict(issues: Issue[]): Verdict {
  let v: Verdict = 'go';
  for (const i of issues) if (verdictRank(i.verdict) > verdictRank(v)) v = i.verdict;
  return v;
}

// ---------------------------------------------------------------- along the route

export interface Sample {
  mi: number;
  t: number;
  elevFt: number;
  /** Nearest stop (by miles). */
  stop: number;
  exposed: boolean;
  c: Conditions | null;
}

export interface StartEval {
  start: number;
  end: number;
  samples: Sample[];
  issues: Issue[];
  verdict: Verdict;
  /** Lower is better. */
  penalty: number;
  /** Some samples had no forecast data. */
  incomplete: boolean;
  /** Starts already in the past. */
  past: boolean;
  /** Short label for a chip. */
  label: string;
}

export interface EvalInput {
  stops: RouteStop[];
  /** Cumulative minutes at each stop (from stopMinutes). */
  minutes: number[];
  /** Conditions at a unique waypoint at a time, null when not covered. */
  sample: (pointIndex: number, t: number) => Conditions | null;
  /** Sunrise/sunset for the day containing t. */
  sunFor: (t: number) => SunTimes | null;
  /** Trail wetness index (in) at a time, if known. */
  wetAt?: (t: number) => number | null;
  limits?: Limits;
  now?: number;
  /** Extra samples between stops, minutes (default 30). */
  stepMin?: number;
}

/** Positions along the route for a start: every stop plus every `stepMin` minutes between. */
export function routeSamples(stops: RouteStop[], minutes: number[], start: number, stepMin = 30): Omit<Sample, 'c'>[] {
  const out: Omit<Sample, 'c'>[] = [];
  const nearest = (mi: number) => {
    let best = 0;
    for (let i = 1; i < stops.length; i++) if (Math.abs(stops[i]!.mi - mi) < Math.abs(stops[best]!.mi - mi)) best = i;
    return best;
  };
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i]!;
    out.push({ mi: s.mi, t: start + minutes[i]! * 60_000, elevFt: s.elevFt, stop: i, exposed: !!s.exposed });
    if (i === stops.length - 1) break;
    const m0 = minutes[i]!;
    const m1 = minutes[i + 1]!;
    const b = stops[i + 1]!;
    for (let m = Math.floor(m0 / stepMin + 1) * stepMin; m < m1 - 5; m += stepMin) {
      const f = (m - m0) / (m1 - m0);
      const mi = s.mi + (b.mi - s.mi) * f;
      // Between two exposed stops you are on the ridge too.
      const k = nearest(mi);
      out.push({
        mi,
        t: start + m * 60_000,
        elevFt: s.elevFt + (b.elevFt - s.elevFt) * f,
        stop: k,
        exposed: !!(s.exposed && b.exposed) || !!stops[k]!.exposed,
      });
    }
  }
  return out;
}

/** Evaluate one start time along the whole route. */
export function evaluateStart(start: number, inp: EvalInput): StartEval {
  const L = inp.limits ?? LIMITS;
  const now = inp.now ?? Date.now();
  const pos = routeSamples(inp.stops, inp.minutes, start, inp.stepMin ?? 30);
  const samples: Sample[] = [];
  const issues: Issue[] = [];
  let incomplete = false;
  let penalty = 0;
  let tSum = 0;
  let gSum = 0;
  let pSum = 0;
  let n = 0;
  for (const p of pos) {
    const stop = inp.stops[p.stop]!;
    const c = inp.sample(stop.pointIndex, p.t);
    samples.push({ ...p, c });
    if (!c || c.tempF == null) {
      incomplete = true;
      continue;
    }
    const found = issuesAt(c, p.t, stop.name, p.exposed, inp.sunFor(p.t), L);
    for (const i of found) penalty += i.verdict === 'marginal' ? 10 : 100;
    issues.push(...found);
    tSum += Math.abs(c.tempF - 62);
    gSum += c.gustMph ?? 0;
    pSum += c.pop ?? 0;
    n++;
  }
  const wet = inp.wetAt?.(start);
  if (wet != null && wet >= L.mud) {
    issues.push({ code: 'mud', verdict: 'marginal', label: 'Muddy trail', detail: `wetness ${wet.toFixed(2)} in`, t: start, where: inp.stops[0]!.name, exposed: false });
    penalty += 30;
  }
  // Comfort tie-breakers: mild temperature, light wind, low rain odds.
  if (n) penalty += (tSum / n) * 0.3 + (gSum / n) * 0.1 + (pSum / n) * 0.05;
  issues.sort((a, b) => verdictRank(b.verdict) - verdictRank(a.verdict) || a.t - b.t);
  const verdict: Verdict = n === 0 ? 'none' : worstVerdict(issues);
  const end = start + (inp.minutes[inp.minutes.length - 1] ?? 0) * 60_000;
  return {
    start,
    end,
    samples,
    issues,
    verdict,
    penalty,
    incomplete,
    past: start < now - 15 * 60_000,
    label: n === 0 ? 'No data' : issues[0]?.label ?? 'Go',
  };
}

/** Local start times for a day at the given hours. */
export function startTimes(dayStart: number, hours: number[]): number[] {
  return hours.map((hr) => {
    const d = new Date(dayStart);
    d.setHours(hr, 0, 0, 0);
    return d.getTime();
  });
}

/** Index of the best usable start (not past, has data), or -1. */
export function pickBest(evals: StartEval[]): number {
  let best = -1;
  evals.forEach((e, i) => {
    if (e.past || e.verdict === 'none') return;
    if (best < 0) return void (best = i);
    const b = evals[best]!;
    const d = verdictRank(e.verdict) - verdictRank(b.verdict);
    if (d < 0 || (d === 0 && e.penalty < b.penalty - 1e-9)) best = i;
  });
  return best;
}

/** Of several days' evaluations, the day index whose best start is best, or -1. */
export function pickBestDay(days: StartEval[][]): number {
  const bests = days.map((d) => {
    const i = pickBest(d);
    return i < 0 ? null : d[i]!;
  });
  let best = -1;
  bests.forEach((e, i) => {
    if (!e) return;
    if (best < 0) return void (best = i);
    const b = bests[best]!;
    const d = verdictRank(e.verdict) - verdictRank(b.verdict);
    if (d < 0 || (d === 0 && e.penalty < b.penalty - 1e-9)) best = i;
  });
  return best;
}

function issuePhrase(i: Issue): string {
  const place = i.exposed ? `on the ridge (${i.where})` : `at ${i.where}`;
  switch (i.code) {
    case 'showers':
      return `puts you ${place} in ${i.detail} around ${hm(i.t)}`;
    case 'chance':
      return `puts you ${place} with ${i.detail} around ${hm(i.t)}`;
    case 'gust':
      return `puts you ${place} as ${i.detail} arrive ~${hm(i.t)}`;
    case 'lightning':
      return `puts you ${place} with lightning risk (${i.detail}) ~${hm(i.t)}`;
    case 'heat':
      return `has you ${place} at ${i.detail} ~${hm(i.t)}`;
    case 'dark':
      return `has you ${place} at ${hm(i.t)}, ${i.detail}`;
    case 'aqi':
      return `has you ${place} in ${i.detail} air ~${hm(i.t)}`;
    case 'mud':
      return `starts on a muddy trail (${i.detail})`;
  }
}

export interface Advice {
  verdict: Verdict;
  headline: string;
  reason: string;
  /** Day index to suggest instead, when the chosen day has no good start. */
  betterDay: number;
}

/**
 * The answer for one day: best start and why, built from the evaluations.
 * `days` holds every day's evaluations so a better day can be suggested.
 */
export function advise(days: StartEval[][], dayIdx: number): Advice {
  const evals = days[dayIdx] ?? [];
  const bi = pickBest(evals);
  if (bi < 0) {
    const bd = pickBestDay(days);
    const alt = bd >= 0 ? days[bd]![pickBest(days[bd]!)]! : null;
    return {
      verdict: 'none',
      headline: evals.length && evals.every((e) => e.past) ? 'No starts left today' : 'No forecast for this day',
      reason: alt && bd !== dayIdx ? `Best in the forecast: ${dayHm(alt.start)} (${alt.label.toLowerCase()}).` : 'Pick another day.',
      betterDay: bd !== dayIdx ? bd : -1,
    };
  }
  const best = evals[bi]!;
  const headline = `Best start ${dayHm(best.start)} · done by ${hm(best.end)}`;
  const parts: string[] = [];
  if (best.verdict !== 'go') {
    const top = best.issues[0]!;
    parts.push(`No clean start ${day(best.start)}: even this one ${issuePhrase(top)}.`);
  } else {
    // Contrast with the nearest worse start, preferring a weather reason over darkness.
    const worse = evals
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => !e.past && verdictRank(e.verdict) > 0)
      .sort((a, b) => {
        const wa = a.e.issues[0]!.code === 'dark' ? 1 : 0;
        const wb = b.e.issues[0]!.code === 'dark' ? 1 : 0;
        return wa - wb || Math.abs(a.i - bi) - Math.abs(b.i - bi) || b.i - a.i;
      });
    const contrast = worse[0]?.e;
    if (contrast) parts.push(`Starting at ${hm(contrast.start)} ${issuePhrase(contrast.issues[0]!)}.`);
    else {
      const temps = best.samples.map((s) => s.c?.tempF).filter((v): v is number => v != null);
      const gusts = best.samples.map((s) => s.c?.gustMph).filter((v): v is number => v != null);
      const tr = temps.length ? ` ${Math.round(Math.min(...temps))}–${Math.round(Math.max(...temps))}°F,` : '';
      const gr = gusts.length ? ` gusts to ${Math.round(Math.max(...gusts))} mph` : '';
      parts.push(`Every start looks fine; this one is the most comfortable:${tr}${gr}.`);
    }
  }
  let betterDay = -1;
  if (best.verdict !== 'go') {
    const bd = pickBestDay(days);
    if (bd >= 0 && bd !== dayIdx) {
      const alt = days[bd]![pickBest(days[bd]!)]!;
      if (verdictRank(alt.verdict) < verdictRank(best.verdict)) {
        betterDay = bd;
        parts.push(`Better day: ${dayHm(alt.start)} (${alt.verdict === 'go' ? 'clean' : alt.label.toLowerCase()}).`);
      }
    }
  }
  return { verdict: best.verdict, headline, reason: parts.join(' '), betterDay };
}

// ---------------------------------------------------------------- wetness

/**
 * Trail wetness model (a bucket, in inches of water):
 *
 *   W[h+1] = max(0, W[h] × (1 − DRAIN) + P[h] − EVAP × ET0[h])
 *
 * - P is hourly precipitation; ET0 is FAO reference evapotranspiration, which
 *   already rises with sun, wind, warmth and dry air.
 * - DRAIN = 3 %/h is soaking-in/run-off (half-life ≈ 23 h).
 * - EVAP = 2: a bare, compacted tread dries faster than the reference grass.
 * - Dry < 0.05 in ≤ Tacky < 0.20 in ≤ Muddy.
 *
 * It starts dry at the beginning of the series (3 days back), so rain before
 * that is ignored. It knows nothing about soil type, shade or drainage of a
 * particular trail: it is a rough guide, not a closure notice.
 */
export const WET = { DRAIN: 0.03, EVAP: 2, TACKY: 0.05, MUDDY: 0.2 };

export type WetState = 'Dry' | 'Tacky' | 'Muddy';

export function wetnessTrack(precip: (number | null)[], et0: (number | null)[]): number[] {
  const out: number[] = [];
  let w = 0;
  for (let i = 0; i < precip.length; i++) {
    w = Math.max(0, w * (1 - WET.DRAIN) + (precip[i] ?? 0) - WET.EVAP * (et0[i] ?? 0));
    out.push(w);
  }
  return out;
}

export function wetState(w: number): WetState {
  return w >= WET.MUDDY ? 'Muddy' : w >= WET.TACKY ? 'Tacky' : 'Dry';
}

export interface WetSummary {
  /** Rain in the 72 h before now, in. */
  rain72: number;
  /** Forecast rain after now, in. */
  rainAhead: number;
  w: number;
  state: WetState;
  /** First hour after now when it drops below Tacky; null if dry now or not within the forecast. */
  dryBy: number | null;
  /** Wet through the end of the forecast. */
  wetThrough: boolean;
  /** First forecast hour with ≥ 0.02 in. */
  nextRain: number | null;
  track: number[];
}

export function wetnessSummary(times: number[], precip: (number | null)[], et0: (number | null)[], now: number): WetSummary {
  const track = wetnessTrack(precip, et0);
  let ni = -1;
  for (let i = 0; i < times.length; i++) if (times[i]! <= now) ni = i;
  let rain72 = 0;
  let rainAhead = 0;
  let nextRain: number | null = null;
  for (let i = 0; i < times.length; i++) {
    const p = precip[i] ?? 0;
    if (i <= ni && times[i]! > now - 72 * 3600_000) rain72 += p;
    if (i > ni) {
      rainAhead += p;
      if (nextRain == null && p >= 0.02) nextRain = times[i]!;
    }
  }
  const w = ni >= 0 ? track[ni]! : 0;
  const state = wetState(w);
  let dryBy: number | null = null;
  let wetThrough = false;
  if (state !== 'Dry') {
    for (let i = ni + 1; i < times.length; i++) if (track[i]! < WET.TACKY) { dryBy = times[i]!; break; }
    wetThrough = dryBy == null;
  }
  return { rain72, rainAhead, w, state, dryBy, wetThrough, nextRain, track };
}
