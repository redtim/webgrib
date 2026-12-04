/**
 * Pow Day Finder rules. Pure functions over hourly point series; times are
 * epoch ms and "local" means the viewer's time zone (lift hours are local).
 *
 * Score for a resort on a day:
 *   - fresh  = new snow "since last chair": summit snowfall from 16:00 the day
 *              before to 09:00 that day, in inches, at an estimated snow ratio;
 *   - wind   = highest summit gust 09:00–13:00: ≥ 45 mph upper lifts likely on
 *              hold, ≥ 35 mph wind holds likely;
 *   - vis    = visibility at 10:00, < 0.5 mi is poor.
 * Tag: Pow ≥ 8" fresh; Good ≥ 3" fresh, or a bluebird day after a ≥ 6" storm;
 * Meh otherwise. Then wind holds drop one level, upper lifts on hold two, and
 * poor visibility one (never below Meh).
 */

import { startOfDay } from '../../app/format.js';

export const KT_TO_MPH = 1.15078;
/** Open-Meteo derives snowfall from snow water equivalent at a fixed 7:1. */
export const MODEL_RATIO = 7;
export const UPPER_HOLD_MPH = 45;
export const HOLD_MPH = 35;
export const POOR_VIS_MI = 0.5;
export const POW_IN = 8;
export const GOOD_IN = 3;
export const STORM_IN = 6;
/** Snow line sits about this far below the freezing level. */
export const SNOW_LINE_BELOW_FZ_FT = 1000;

const HOUR = 3600_000;

export interface PointSeries {
  times: number[];
  /** Model snowfall per preceding hour, inches (7:1). */
  snowfall: (number | null)[];
  /** °F */
  temp: (number | null)[];
  /** mph */
  wind: (number | null)[];
  /** mph */
  gust: (number | null)[];
  /** miles */
  visMi: (number | null)[];
  /** feet */
  freezingFt: (number | null)[];
  /** liquid equivalent, inches */
  precip: (number | null)[];
  code: (number | null)[];
}

const FT_PER_M = 3.28084;

/** Convert an Open-Meteo hourly block (any of the unit choices it answers with) to PointSeries. */
export function toPointSeries(s: { times: number[]; values: Record<string, (number | null)[]>; units: Record<string, string> }): PointSeries {
  const v = (k: string) => s.values[k] ?? s.times.map(() => null);
  const map = (arr: (number | null)[], f: (x: number) => number) => arr.map((x) => (x == null ? null : f(x)));
  const speed = (k: string) => {
    const u = (s.units[k] ?? 'kn').toLowerCase();
    const f = u.startsWith('mp') ? 1 : u.startsWith('km') ? 0.621371 : u.startsWith('m/s') ? 2.23694 : KT_TO_MPH;
    return map(v(k), (x) => x * f);
  };
  const visUnit = (s.units.visibility ?? 'ft').toLowerCase();
  const fzUnit = (s.units.freezing_level_height ?? 'ft').toLowerCase();
  return {
    times: s.times,
    snowfall: v('snowfall'),
    temp: v('temperature_2m'),
    wind: speed('wind_speed_10m'),
    gust: speed('wind_gusts_10m'),
    visMi: map(v('visibility'), (x) => (visUnit === 'm' ? x * FT_PER_M : x) / 5280),
    freezingFt: map(v('freezing_level_height'), (x) => (fzUnit === 'm' ? x * FT_PER_M : x)),
    precip: v('precipitation'),
    code: v('weather_code'),
  };
}

/**
 * Snow-to-liquid ratio estimated from air temperature (°F). A common
 * forecaster's rule of thumb: warmer snow is wetter and denser.
 *   ≥ 32 °F → 8:1, 28–32 → 10:1, 22–28 → 13:1, 15–22 → 16:1, < 15 → 18:1.
 */
export function snowRatio(tempF: number | null): number {
  if (tempF == null || !Number.isFinite(tempF)) return 10;
  if (tempF >= 32) return 8;
  if (tempF >= 28) return 10;
  if (tempF >= 22) return 13;
  if (tempF >= 15) return 16;
  return 18;
}

export const RATIO_RULE = '≥ 32 °F 8:1 · 28–32 °F 10:1 · 22–28 °F 13:1 · 15–22 °F 16:1 · < 15 °F 18:1';

/** Hourly snow depth (in) re-estimated from the model's 7:1 snowfall and the hour's temperature. */
export function hourDepth(p: PointSeries, i: number): number {
  const sf = p.snowfall[i];
  if (sf == null || sf <= 0) return 0;
  return (sf / MODEL_RATIO) * snowRatio(p.temp[i] ?? null);
}

export function depthSeries(p: PointSeries): number[] {
  return p.times.map((_, i) => hourDepth(p, i));
}

export interface SnowTotal {
  /** Estimated depth, inches. */
  depth: number;
  /** Model snowfall at 7:1, inches. */
  model: number;
  /** Liquid equivalent of all precipitation (rain + snow), inches. */
  water: number;
  /** Snow-weighted mean ratio, or null with no snow. */
  ratio: number | null;
  /** Hours with data in the window. */
  hours: number;
}

/** Totals over hours stamped in (from, to] (Open-Meteo stamps sums at the end of the hour). */
export function totalBetween(p: PointSeries, from: number, to: number): SnowTotal {
  let depth = 0;
  let model = 0;
  let water = 0;
  let hours = 0;
  p.times.forEach((t, i) => {
    if (t <= from || t > to) return;
    if (p.snowfall[i] == null && p.precip[i] == null) return;
    hours++;
    depth += hourDepth(p, i);
    model += p.snowfall[i] ?? 0;
    water += p.precip[i] ?? 0;
  });
  return { depth, model, water, ratio: model > 0 ? (depth / model) * MODEL_RATIO : null, hours };
}

/** Local clock time `hour`:00 on the day starting at `dayStart`. */
export function atHour(dayStart: number, hour: number): number {
  const d = new Date(dayStart);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
}

/** Local day starts covering the forecast, from today, at most `n`. */
export function forecastDays(times: number[], now: number, n = 7): number[] {
  const out: number[] = [];
  if (!times.length) return out;
  const last = times[times.length - 1]!;
  for (let d = startOfDay(now); out.length < n; d = startOfDay(d + 36 * HOUR)) {
    if (atHour(d, 13) > last) break;
    out.push(d);
  }
  return out;
}

export type Tag = 'pow' | 'good' | 'meh';
export type WindHold = 'none' | 'holds' | 'upper';

export interface Factors {
  fresh: boolean;
  wind: boolean;
  vis: boolean;
}

export const ALL_FACTORS: Factors = { fresh: true, wind: true, vis: true };

export function windHold(gustMph: number | null): WindHold {
  if (gustMph == null) return 'none';
  if (gustMph >= UPPER_HOLD_MPH) return 'upper';
  if (gustMph >= HOLD_MPH) return 'holds';
  return 'none';
}

export interface DayScore {
  day: number;
  /** Fresh snow since last chair (16:00 day before → 09:00). */
  fresh: SnowTotal;
  /** Storm total, 48 h to 09:00. */
  storm48: number;
  gustMax: number | null;
  hold: WindHold;
  visAt10: number | null;
  visPoor: boolean;
  bluebird: boolean;
  /** Tag from snow alone (or Good when fresh snow is not counted). */
  snowTag: Tag;
  tag: Tag;
}

const TAGS: Tag[] = ['meh', 'good', 'pow'];
export const tagRank = (t: Tag) => TAGS.indexOf(t);
const down = (t: Tag, n: number): Tag => TAGS[Math.max(0, tagRank(t) - n)]!;

function maxBetween(times: number[], vals: (number | null)[], from: number, to: number): number | null {
  let m: number | null = null;
  times.forEach((t, i) => {
    const v = vals[i];
    if (t < from || t > to || v == null) return;
    if (m == null || v > m) m = v;
  });
  return m;
}

function valueNear(times: number[], vals: (number | null)[], t: number): number | null {
  let best = -1;
  let dist = Infinity;
  times.forEach((x, i) => {
    const d = Math.abs(x - t);
    if (d < dist) {
      dist = d;
      best = i;
    }
  });
  return best >= 0 && dist <= HOUR ? (vals[best] ?? null) : null;
}

/** Score one day at a resort from its summit series. */
export function scoreDay(summit: PointSeries, day: number, f: Factors = ALL_FACTORS): DayScore {
  const nine = atHour(day, 9);
  const prevDay = startOfDay(day - 12 * HOUR);
  const fresh = totalBetween(summit, atHour(prevDay, 16), nine);
  const storm48 = totalBetween(summit, nine - 48 * HOUR, nine).depth;
  const gustMax = maxBetween(summit.times, summit.gust, nine, atHour(day, 13));
  const hold = windHold(gustMax);
  const visAt10 = valueNear(summit.times, summit.visMi, atHour(day, 10));
  const visPoor = visAt10 != null && visAt10 < POOR_VIS_MI;
  const dayFall = totalBetween(summit, nine, atHour(day, 15)).model;
  const noon = valueNear(summit.times, summit.code, atHour(day, 12));
  const bluebird = storm48 >= STORM_IN && dayFall < 0.1 && noon != null && noon <= 2;

  // Compare whole inches, as shown, so a cell reading 3" is never Meh for want of 0.1".
  const shown = fresh.depth >= 1 ? Math.round(fresh.depth) : fresh.depth;
  let snowTag: Tag;
  if (!f.fresh) snowTag = 'good';
  else if (fresh.hours > 0 && shown >= POW_IN) snowTag = 'pow';
  else if ((fresh.hours > 0 && shown >= GOOD_IN) || bluebird) snowTag = 'good';
  else snowTag = 'meh';

  let drop = 0;
  if (f.wind) drop += hold === 'upper' ? 2 : hold === 'holds' ? 1 : 0;
  if (f.vis && visPoor) drop += 1;
  return { day, fresh, storm48, gustMax, hold, visAt10, visPoor, bluebird, snowTag, tag: down(snowTag, drop) };
}

export interface Pick {
  resort: number;
  score: DayScore;
}

/**
 * The best resort-day still worth going for (today counts until noon): highest
 * tag, then most fresh snow, then the bigger 48 h storm, then earliest.
 */
export function bestPick(scores: DayScore[][], now: number): Pick | null {
  let best: Pick | null = null;
  scores.forEach((row, resort) => {
    for (const score of row) {
      if (atHour(score.day, 12) < now) continue;
      if (!best) {
        best = { resort, score };
        continue;
      }
      const a = score;
      const b: DayScore = best.score;
      const better =
        tagRank(a.tag) > tagRank(b.tag) ||
        (tagRank(a.tag) === tagRank(b.tag) && (a.fresh.depth > b.fresh.depth + 0.05 ||
          (Math.abs(a.fresh.depth - b.fresh.depth) <= 0.05 && (a.storm48 > b.storm48 + 0.05 ||
            (Math.abs(a.storm48 - b.storm48) <= 0.05 && a.day < b.day)))));
      if (better) best = { resort, score };
    }
  });
  return best;
}

/** First local day from now with ≥ minIn of summit snow at any resort, and where most falls. */
export function nextNotableSnow(summits: PointSeries[], now: number, minIn = 2): { day: number; resort: number; inches: number } | null {
  const times = summits[0]?.times ?? [];
  if (!times.length) return null;
  const last = times[times.length - 1]!;
  for (let d = startOfDay(now); d < last; d = startOfDay(d + 36 * HOUR)) {
    let best: { day: number; resort: number; inches: number } | null = null;
    summits.forEach((p, resort) => {
      const inches = totalBetween(p, Math.max(d, now), startOfDay(d + 36 * HOUR)).depth;
      if (inches >= minIn && (!best || inches > best.inches)) best = { day: d, resort, inches };
    });
    if (best) return best;
  }
  return null;
}

/** Snow line (ft) from freezing level. */
export function snowLine(freezingFt: (number | null)[]): (number | null)[] {
  return freezingFt.map((v) => (v == null ? null : Math.max(0, v - SNOW_LINE_BELOW_FZ_FT)));
}

const r0 = (v: number) => Math.round(v);

/** Inches for display: "16"" / "2.5"" / "0"". */
export function inchText(v: number): string {
  if (v <= 0.05) return '0"';
  if (v < 1) return `${v.toFixed(1)}"`;
  return `${r0(v)}"`;
}

/** Plain-language reasons behind a score. */
export function reasons(s: DayScore, f: Factors = ALL_FACTORS): string[] {
  const out: string[] = [];
  if (f.fresh) {
    if (s.fresh.hours === 0) out.push('No forecast for the night before');
    else if (s.fresh.depth > 0.05) out.push(`${inchText(s.fresh.depth)} since 16:00 the day before${s.fresh.ratio ? ` (≈${r0(s.fresh.ratio)}:1)` : ''}`);
    else out.push('No new snow overnight');
    if (s.bluebird && s.fresh.depth < GOOD_IN) out.push(`clear skies after ${inchText(s.storm48)} in 48 h`);
  }
  if (f.wind) {
    if (s.gustMax == null) out.push('ridge wind unknown');
    else if (s.hold === 'upper') out.push(`ridge gusts to ${r0(s.gustMax)} mph 09–13: upper lifts likely on hold`);
    else if (s.hold === 'holds') out.push(`ridge gusts to ${r0(s.gustMax)} mph 09–13: wind holds likely`);
    else out.push(`ridge gusts ${r0(s.gustMax)} mph 09–13: lifts likely run`);
  }
  if (f.vis && s.visAt10 != null) {
    out.push(s.visPoor ? `visibility ${s.visAt10.toFixed(1)} mi at 10:00 (poor)` : `visibility ${s.visAt10 >= 10 ? '10+' : s.visAt10.toFixed(1)} mi at 10:00`);
  }
  return out;
}

/** Headline tail: "16" fresh", "bluebird after 9"", or "" when there is nothing to say. */
export function snowHeadline(s: DayScore): string {
  if (s.fresh.depth >= 0.95 || (s.fresh.depth > 0.05 && !s.bluebird)) return `${inchText(s.fresh.depth)} fresh`;
  if (s.bluebird) return `bluebird after ${inchText(s.storm48)}`;
  return '';
}

export const TAG_LABEL: Record<Tag, string> = { pow: 'Pow', good: 'Good', meh: 'Meh' };
