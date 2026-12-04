/**
 * Pure decision logic for the Wind & Wave workspace: cell verdicts, session
 * windows, best bet, kite size, gust factor, forecast bias and model
 * agreement. No DOM, no fetches — unit-tested in test/ws-wind.test.ts.
 */

export type Sport = 'kite' | 'wing' | 'windsurf';
export type WindVerdict = 'go' | 'marginal' | 'nogo' | 'over' | 'none';

export interface Range {
  min: number;
  max: number;
}

/** Direction window [from, to] in degrees the wind comes FROM, clockwise, may wrap through north. */
export type DirWindow = [number, number];

/** How close counts as "marginal": within this many knots of the range… */
export const MARGINAL_KT = 3;
/** …or with the direction within this many degrees outside the window. */
export const MARGINAL_DEG = 20;
/** HRRR and NBM "agree" when their session-mean speeds differ by at most this. */
export const AGREE_KT = 4;
/** Gust factor below this is "clean". */
export const CLEAN_GUST_FACTOR = 1.3;

const norm = (d: number) => ((d % 360) + 360) % 360;

/** True when `dir` lies inside the clockwise window from→to (handles wrap through 0°). */
export function inWindow(dir: number, w: DirWindow): boolean {
  const d = norm(dir);
  const a = norm(w[0]);
  const b = norm(w[1]);
  return a <= b ? d >= a && d <= b : d >= a || d <= b;
}

/** Degrees `dir` lies outside the window (0 when inside). */
export function degreesOutside(dir: number, w: DirWindow): number {
  if (inWindow(dir, w)) return 0;
  const gap = (x: number, y: number) => {
    const diff = Math.abs(norm(x) - norm(y));
    return Math.min(diff, 360 - diff);
  };
  return Math.min(gap(dir, w[0]), gap(dir, w[1]));
}

/**
 * Verdict for a wind speed (kt) and direction (from, °):
 * - over: speed above the top of the range;
 * - go: speed in range and direction in the window;
 * - marginal: not go, but speed within 3 kt below the range (or in range) and
 *   direction in the window or within 20° of it;
 * - nogo: anything else. An unknown direction caps the verdict at marginal.
 */
export function verdict(speed: number | null | undefined, dir: number | null | undefined, range: Range, w: DirWindow): WindVerdict {
  if (speed == null || !Number.isFinite(speed)) return 'none';
  if (speed > range.max) return 'over';
  const speedIn = speed >= range.min;
  const speedNear = speed >= range.min - MARGINAL_KT;
  const out = dir == null || !Number.isFinite(dir) ? null : degreesOutside(dir, w);
  const dirIn = out === 0;
  const dirNear = out == null || out <= MARGINAL_DEG;
  if (speedIn && dirIn) return 'go';
  if (speedNear && dirNear) return 'marginal';
  return 'nogo';
}

/** Circular mean of directions (°), optionally weighted by speed. Null when nothing usable. */
export function meanDirection(dirs: (number | null)[], weights?: (number | null)[]): number | null {
  let x = 0;
  let y = 0;
  let n = 0;
  dirs.forEach((d, i) => {
    if (d == null || !Number.isFinite(d)) return;
    const w = weights ? (weights[i] ?? 0) : 1;
    if (w == null || !Number.isFinite(w)) return;
    const r = (d * Math.PI) / 180;
    x += Math.sin(r) * (w || 1e-6);
    y += Math.cos(r) * (w || 1e-6);
    n++;
  });
  if (!n) return null;
  return Math.round(norm((Math.atan2(x, y) * 180) / Math.PI));
}

export function mean(values: (number | null | undefined)[]): number | null {
  const v = values.filter((x): x is number => x != null && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

/** Hourly wind at one spot, aligned arrays. `src` says which model each hour came from. */
export interface WindSeries {
  times: number[];
  speed: (number | null)[];
  gust: (number | null)[];
  dir: (number | null)[];
  src?: (string | null)[];
}

const HOUR = 3600_000;

/** Average of the three hours centred on `t` (speed, gust; direction as a speed-weighted circular mean). */
export function cellAverage(s: WindSeries, t: number): { speed: number | null; gust: number | null; dir: number | null } {
  const idx: number[] = [];
  for (const dt of [-HOUR, 0, HOUR]) {
    const i = s.times.indexOf(t + dt);
    if (i >= 0) idx.push(i);
  }
  const sp = idx.map((i) => s.speed[i] ?? null);
  return {
    speed: mean(sp),
    gust: mean(idx.map((i) => s.gust[i] ?? null)),
    dir: meanDirection(idx.map((i) => s.dir[i] ?? null), sp),
  };
}

/**
 * Merge a primary model (HRRR, 48 h) with a fallback (NBM) hour by hour: the
 * primary wherever it has a speed, the fallback elsewhere.
 */
export function mergeSeries(primary: WindSeries | null, fallback: WindSeries | null, primaryName = 'HRRR', fallbackName = 'NBM'): WindSeries {
  const times = [...new Set([...(primary?.times ?? []), ...(fallback?.times ?? [])])].sort((a, b) => a - b);
  const pi = new Map(primary?.times.map((t, i) => [t, i]) ?? []);
  const fi = new Map(fallback?.times.map((t, i) => [t, i]) ?? []);
  const out: WindSeries = { times, speed: [], gust: [], dir: [], src: [] };
  for (const t of times) {
    const i = pi.get(t);
    const j = fi.get(t);
    if (primary && i != null && primary.speed[i] != null) {
      out.speed.push(primary.speed[i]!);
      out.gust.push(primary.gust[i] ?? null);
      out.dir.push(primary.dir[i] ?? null);
      out.src!.push(primaryName);
    } else if (fallback && j != null && fallback.speed[j] != null) {
      out.speed.push(fallback.speed[j]!);
      out.gust.push(fallback.gust[j] ?? null);
      out.dir.push(fallback.dir[j] ?? null);
      out.src!.push(fallbackName);
    } else {
      out.speed.push(null);
      out.gust.push(null);
      out.dir.push(null);
      out.src!.push(null);
    }
  }
  return out;
}

/** True when t falls between a sunrise and the following sunset (epoch ms lists, any order). */
export function isDaylight(t: number, sunrises: number[], sunsets: number[]): boolean {
  let rise = -Infinity;
  let set = -Infinity;
  for (const r of sunrises) if (r <= t && r > rise) rise = r;
  for (const s of sunsets) if (s <= t && s > set) set = s;
  return rise > set;
}

export interface Session {
  /** First go hour (epoch ms). */
  start: number;
  /** Last go hour (epoch ms). */
  end: number;
  hours: number;
  /** Peak hourly speed, its time and direction. */
  peak: number;
  peakTime: number;
  peakDir: number | null;
  meanSpeed: number;
  meanGust: number | null;
}

/**
 * Runs of consecutive go hours (at least `minHours`) between `from` and `to`
 * (inclusive, epoch ms). `keep(t)` filters hours, e.g. daylight only.
 */
export function sessions(s: WindSeries, range: Range, w: DirWindow, from: number, to: number, opts: { minHours?: number; keep?: (t: number) => boolean } = {}): Session[] {
  const minHours = opts.minHours ?? 2;
  const out: Session[] = [];
  let run: number[] = [];
  const flush = () => {
    if (run.length >= minHours) {
      let pk = run[0]!;
      for (const i of run) if ((s.speed[i] ?? -1) > (s.speed[pk] ?? -1)) pk = i;
      out.push({
        start: s.times[run[0]!]!,
        end: s.times[run[run.length - 1]!]!,
        hours: run.length,
        peak: s.speed[pk]!,
        peakTime: s.times[pk]!,
        peakDir: s.dir[pk] ?? null,
        meanSpeed: mean(run.map((i) => s.speed[i]))!,
        meanGust: mean(run.map((i) => s.gust[i])),
      });
    }
    run = [];
  };
  for (let i = 0; i < s.times.length; i++) {
    const t = s.times[i]!;
    if (t < from || t > to) continue;
    const prev = run.length ? s.times[run[run.length - 1]!]! : null;
    if (prev != null && t - prev > HOUR) flush();
    const ok = (!opts.keep || opts.keep(t)) && verdict(s.speed[i], s.dir[i], range, w) === 'go';
    if (ok) run.push(i);
    else flush();
  }
  flush();
  return out;
}

/** Gust factor = gust / mean wind; "clean" below 1.3. */
export function gustFactor(gust: number | null | undefined, wind: number | null | undefined): { factor: number | null; label: 'clean' | 'gusty' | 'very gusty' | null } {
  if (gust == null || wind == null || !(wind > 0)) return { factor: null, label: null };
  const factor = gust / wind;
  return { factor, label: factor < CLEAN_GUST_FACTOR ? 'clean' : factor < 1.5 ? 'gusty' : 'very gusty' };
}

/** Common kite sizes in m². */
export const KITE_SIZES = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17];

/**
 * Kite size rule of thumb: size (m²) ≈ 2.2 × rider weight (kg) ÷ wind (kt),
 * rounded to the nearest common size. Null when the answer falls outside
 * 5–17 m (too light to ride, or smaller than the smallest kite).
 */
export function kiteSize(weightKg: number, windKt: number): { size: number | null; raw: number; reason?: 'too light' | 'too strong' } {
  const raw = (2.2 * weightKg) / Math.max(windKt, 0.1);
  if (raw > KITE_SIZES[KITE_SIZES.length - 1]! + 1) return { size: null, raw, reason: 'too light' };
  if (raw < KITE_SIZES[0]! - 0.5) return { size: null, raw, reason: 'too strong' };
  let best = KITE_SIZES[0]!;
  for (const k of KITE_SIZES) if (Math.abs(k - raw) < Math.abs(best - raw)) best = k;
  return { size: best, raw };
}

/** Linear interpolation of an hourly series at time t. */
export function interpAt(times: number[], values: (number | null)[], t: number): number | null {
  if (!times.length || t < times[0]! || t > times[times.length - 1]!) return null;
  for (let i = 0; i < times.length; i++) {
    if (times[i] === t) return values[i] ?? null;
    if (times[i]! > t) {
      const a = values[i - 1];
      const b = values[i];
      if (a == null || b == null) return null;
      const f = (t - times[i - 1]!) / (times[i]! - times[i - 1]!);
      return a + f * (b - a);
    }
  }
  return null;
}

/** Mean observed − forecast wind (kt) over matching observation times. Positive = running stronger than forecast. */
export function forecastBias(obs: Array<{ time: number; speed: number | null }>, s: { times: number[]; speed: (number | null)[] }): { bias: number | null; n: number } {
  const diffs: number[] = [];
  for (const o of obs) {
    if (o.speed == null) continue;
    const f = interpAt(s.times, s.speed, o.time);
    if (f != null) diffs.push(o.speed - f);
  }
  return { bias: diffs.length ? diffs.reduce((a, b) => a + b, 0) / diffs.length : null, n: diffs.length };
}

/** Compare two models' mean speed over [from, to]. Null fields when either has no data there. */
export function modelAgreement(a: WindSeries | null, b: WindSeries | null, from: number, to: number): { a: number | null; b: number | null; diff: number | null; agree: boolean | null } {
  const pick = (s: WindSeries | null) => (s ? mean(s.times.map((t, i) => (t >= from && t <= to ? s.speed[i] : null))) : null);
  const ma = pick(a);
  const mb = pick(b);
  if (ma == null || mb == null) return { a: ma, b: mb, diff: null, agree: null };
  const diff = ma - mb;
  return { a: ma, b: mb, diff, agree: Math.abs(diff) <= AGREE_KT };
}

export interface Candidate {
  spotId: string;
  session: Session;
  driveMin: number;
  /** Models agree over this session (null = only one model). */
  agree: boolean | null;
}

/**
 * Best session: among sessions that have not ended and lie within the drive
 * limit, the most go hours; a session the models disagree on counts 70 % of
 * its hours. Ties go to the earlier start, then the shorter drive.
 */
export function bestBet(cands: Candidate[], maxDriveMin: number, now: number): Candidate | null {
  const score = (c: Candidate) => c.session.hours * (c.agree === false ? 0.7 : 1);
  const ok = cands.filter((c) => c.driveMin <= maxDriveMin && c.session.end >= now);
  ok.sort((x, y) => score(y) - score(x) || x.session.start - y.session.start || x.driveMin - y.driveMin);
  return ok[0] ?? null;
}

/** The earliest session that has not ended, within the drive limit. */
export function nextGo(cands: Candidate[], maxDriveMin: number, now: number): Candidate | null {
  const ok = cands.filter((c) => c.driveMin <= maxDriveMin && c.session.end >= now);
  ok.sort((x, y) => x.session.start - y.session.start || y.session.hours - x.session.hours);
  return ok[0] ?? null;
}

export interface CurrentEventLike {
  time: number;
  type: 'flood' | 'ebb' | 'slack';
  speed: number;
  ebbDir: number | null;
}

/**
 * Ebb periods from a max/slack event list: from the slack before each max ebb
 * to the slack after it. Where a slack is missing (weak tides), the midpoint
 * to the neighbouring flood is used.
 */
export function ebbPeriods(events: CurrentEventLike[]): Array<{ start: number; end: number; peak: number; peakTime: number }> {
  const ev = [...events].sort((a, b) => a.time - b.time);
  const out: Array<{ start: number; end: number; peak: number; peakTime: number }> = [];
  ev.forEach((e, i) => {
    if (e.type !== 'ebb') return;
    const prev = ev[i - 1];
    const next = ev[i + 1];
    const start = !prev ? e.time - 3 * HOUR : prev.type === 'slack' ? prev.time : (prev.time + e.time) / 2;
    const end = !next ? e.time + 3 * HOUR : next.type === 'slack' ? next.time : (next.time + e.time) / 2;
    out.push({ start, end, peak: Math.abs(e.speed), peakTime: e.time });
  });
  return out;
}

/**
 * True when the wind blows against the ebb: the direction the wind blows
 * TO (from + 180°) is more than 120° away from the direction the ebb flows.
 */
export function windAgainstEbb(windFrom: number, ebbDir: number): boolean {
  const to = norm(windFrom + 180);
  const diff = Math.abs(to - norm(ebbDir));
  return Math.min(diff, 360 - diff) > 120;
}

/** Overlap of [a0,a1] and [b0,b1], or null. */
export function overlap(a0: number, a1: number, b0: number, b1: number): [number, number] | null {
  const s = Math.max(a0, b0);
  const e = Math.min(a1, b1);
  return e > s ? [s, e] : null;
}
