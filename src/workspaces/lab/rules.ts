/**
 * Pure logic for the Lab workspace: model agreement, ensemble percentiles,
 * verification against observations, CSV export, share links and Skew-T
 * geometry. No DOM here so it can be unit-tested in node.
 */

import { num } from '../../app/format.js';

export type VarId = 'wind' | 'gust' | 'temp' | 'precip' | 'cloud' | 'mslp' | 'cape';

export interface VarDef {
  id: VarId;
  /** Open-Meteo hourly variable. */
  key: string;
  label: string;
  unit: string;
  digits: number;
  /** Models within this range of each other "agree" (a display rule, shown in the UI). */
  tol: number;
}

export const VARIABLES: readonly VarDef[] = [
  { id: 'wind', key: 'wind_speed_10m', label: 'Wind 10 m', unit: 'kt', digits: 0, tol: 5 },
  { id: 'gust', key: 'wind_gusts_10m', label: 'Gust', unit: 'kt', digits: 0, tol: 7 },
  { id: 'temp', key: 'temperature_2m', label: 'Temperature', unit: '°F', digits: 0, tol: 4 },
  { id: 'precip', key: 'precipitation', label: 'Precipitation', unit: 'in', digits: 2, tol: 0.05 },
  { id: 'cloud', key: 'cloud_cover', label: 'Cloud cover', unit: '%', digits: 0, tol: 25 },
  { id: 'mslp', key: 'pressure_msl', label: 'Pressure (MSL)', unit: 'hPa', digits: 1, tol: 3 },
  { id: 'cape', key: 'cape', label: 'CAPE', unit: 'J/kg', digits: 0, tol: 300 },
];

export const varDef = (id: VarId): VarDef => VARIABLES.find((v) => v.id === id)!;

export type LabModelId = 'gfs_hrrr' | 'ncep_nbm_conus' | 'gfs_global' | 'ecmwf_ifs025' | 'icon_seamless' | 'gem_seamless';

export interface ModelDef {
  id: LabModelId;
  label: string;
  /** Okabe–Ito palette: distinguishable with the common colour-vision deficiencies. */
  color: string;
  /** SVG dash pattern, so lines differ by more than colour. */
  dash?: string;
  /** Open-Meteo model-metadata id for the run time (Raw view). */
  metaId?: string;
}

/**
 * GFS is `gfs_global`, not `gfs_seamless`: over the US the seamless series is
 * HRRR for its first ~48 h (measured: 112 of 115 HRRR hours identical), so it
 * would just repeat the HRRR line.
 */
export const LAB_MODELS: readonly ModelDef[] = [
  { id: 'gfs_hrrr', label: 'HRRR', color: '#E69F00', metaId: 'ncep_hrrr_conus' },
  { id: 'ncep_nbm_conus', label: 'NBM', color: '#56B4E9', dash: '7 3', metaId: 'ncep_nbm_conus' },
  { id: 'gfs_global', label: 'GFS', color: '#009E73', dash: '2 3', metaId: 'ncep_gfs013' },
  { id: 'ecmwf_ifs025', label: 'ECMWF', color: '#F0E442', dash: '10 3 2 3', metaId: 'ecmwf_ifs025' },
  { id: 'icon_seamless', label: 'ICON', color: '#CC79A7', dash: '4 4', metaId: 'dwd_icon' },
  { id: 'gem_seamless', label: 'GEM', color: '#D55E00', dash: '1 3' },
];

export const modelDef = (id: LabModelId): ModelDef => LAB_MODELS.find((m) => m.id === id)!;

/** "14 kt", "58°F", "0.12 in". */
export function fmt(v: number | null | undefined, def: Pick<VarDef, 'unit' | 'digits'>): string {
  if (v == null || !Number.isFinite(v)) return '–';
  return def.unit === '°F' ? `${num(v, def.digits)}°F` : `${num(v, def.digits)} ${def.unit}`;
}

/** Signed difference: "+3 kt", "−2°F". */
export function fmtDiff(v: number | null | undefined, def: Pick<VarDef, 'unit' | 'digits'>): string {
  if (v == null || !Number.isFinite(v)) return '–';
  const r = Number(v.toFixed(def.digits));
  const sign = r > 0 ? '+' : r < 0 ? '−' : '±';
  return `${sign}${fmt(Math.abs(r), def)}`;
}

export interface Agreement {
  kind: 'agree' | 'split' | 'single' | 'none';
  n: number;
  lo: number | null;
  hi: number | null;
  loLabel?: string;
  hiLabel?: string;
  text: string;
}

/** Do the models agree at one time? "Models agree: 14–17 kt" or "Split: HRRR 24 kt vs GFS 14 kt". */
export function agreement(values: Array<{ label: string; value: number | null }>, def: Pick<VarDef, 'unit' | 'digits' | 'tol'>): Agreement {
  const present = values.filter((v): v is { label: string; value: number } => v.value != null && Number.isFinite(v.value));
  if (present.length === 0) return { kind: 'none', n: 0, lo: null, hi: null, text: 'No model data at this time' };
  let lo = present[0]!;
  let hi = present[0]!;
  for (const p of present) {
    if (p.value < lo.value) lo = p;
    if (p.value > hi.value) hi = p;
  }
  const base = { n: present.length, lo: lo.value, hi: hi.value, loLabel: lo.label, hiLabel: hi.label };
  if (present.length === 1) return { ...base, kind: 'single', text: `Only ${lo.label}: ${fmt(lo.value, def)}` };
  if (hi.value - lo.value <= def.tol) {
    const a = num(lo.value, def.digits);
    const b = num(hi.value, def.digits);
    const range = a === b ? fmt(lo.value, def) : def.unit === '°F' ? `${a}–${b}°F` : `${a}–${b} ${def.unit}`;
    return { ...base, kind: 'agree', text: `Models agree: ${range}` };
  }
  return { ...base, kind: 'split', text: `Split: ${hi.label} ${fmt(hi.value, def)} vs ${lo.label} ${fmt(lo.value, def)}` };
}

/** Linear-interpolated percentile (p in 0..100) of the finite values; null when empty. */
export function percentile(values: Array<number | null>, p: number): number | null {
  const v = values.filter((x): x is number => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const pos = (Math.min(100, Math.max(0, p)) / 100) * (v.length - 1);
  const i = Math.floor(pos);
  const f = pos - i;
  return i + 1 < v.length ? v[i]! + f * (v[i + 1]! - v[i]!) : v[i]!;
}

export interface EnsembleStats {
  n: number;
  mean: number;
  p10: number;
  p90: number;
}

/** Statistics across members at step i. */
export function ensembleAt(members: (number | null)[][], i: number): EnsembleStats | null {
  const vals = members.map((m) => m[i] ?? null).filter((x): x is number => x != null && Number.isFinite(x));
  if (vals.length === 0) return null;
  return {
    n: vals.length,
    mean: vals.reduce((a, b) => a + b, 0) / vals.length,
    p10: percentile(vals, 10)!,
    p90: percentile(vals, 90)!,
  };
}

/** Mean, 10th and 90th percentile series across members. */
export function ensembleSeries(members: (number | null)[][], steps: number): { mean: (number | null)[]; p10: (number | null)[]; p90: (number | null)[] } {
  const mean: (number | null)[] = [];
  const p10: (number | null)[] = [];
  const p90: (number | null)[] = [];
  for (let i = 0; i < steps; i++) {
    const s = ensembleAt(members, i);
    mean.push(s?.mean ?? null);
    p10.push(s?.p10 ?? null);
    p90.push(s?.p90 ?? null);
  }
  return { mean, p10, p90 };
}

/** Values of a series at exactly the target times (null where it has no step). */
export function alignByTime(srcTimes: number[], src: (number | null)[], target: number[]): (number | null)[] {
  const at = new Map<number, number | null>();
  srcTimes.forEach((t, i) => at.set(t, src[i] ?? null));
  return target.map((t) => at.get(t) ?? null);
}

/** Mean of the finite values, or null. */
export function mean(values: Array<number | null>): number | null {
  const v = values.filter((x): x is number => x != null && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

/**
 * Observations matched to hourly times: the nearest report within
 * `toleranceMs` (default 15 min) of each step, else null.
 */
export function matchObs(times: number[], obs: Array<{ time: number; value: number | null }>, toleranceMs = 15 * 60_000): (number | null)[] {
  const list = obs.filter((o) => o.value != null && Number.isFinite(o.value)).sort((a, b) => a.time - b.time);
  return times.map((t) => {
    let best: { time: number; value: number | null } | null = null;
    // Binary search for the first report at/after t.
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid]!.time < t) lo = mid + 1;
      else hi = mid;
    }
    for (const j of [lo - 1, lo]) {
      const o = list[j];
      if (!o || Math.abs(o.time - t) > toleranceMs) continue;
      if (!best || Math.abs(o.time - t) < Math.abs(best.time - t)) best = o;
    }
    return best ? best.value : null;
  });
}

export interface Verification {
  n: number;
  mae: number | null;
  /** Mean of forecast − observed. */
  bias: number | null;
}

/** Mean absolute error and bias over steps with times in [from, to]. */
export function verify(times: number[], forecast: (number | null)[], observed: (number | null)[], from: number, to: number): Verification {
  let n = 0;
  let abs = 0;
  let sum = 0;
  times.forEach((t, i) => {
    if (t < from || t > to) return;
    const f = forecast[i];
    const o = observed[i];
    if (f == null || o == null || !Number.isFinite(f) || !Number.isFinite(o)) return;
    n++;
    abs += Math.abs(f - o);
    sum += f - o;
  });
  return n ? { n, mae: abs / n, bias: sum / n } : { n: 0, mae: null, bias: null };
}

function csvField(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** Wide CSV: one row per time (UTC ISO), one column per model × variable. */
export function toCsv(
  times: number[],
  models: Array<Pick<ModelDef, 'id' | 'label'>>,
  vars: Array<Pick<VarDef, 'key' | 'label' | 'unit'>>,
  data: Record<string, Record<string, (number | null)[]>>,
): string {
  const header = ['time_utc'];
  const cols: Array<(number | null)[] | undefined> = [];
  for (const v of vars) {
    for (const m of models) {
      header.push(`${m.label} ${v.label} (${v.unit})`);
      cols.push(data[m.id]?.[v.key]);
    }
  }
  const lines = [header.map(csvField).join(',')];
  times.forEach((t, i) => {
    const row = [new Date(t).toISOString().replace('.000Z', 'Z')];
    for (const c of cols) {
      const x = c?.[i];
      row.push(x == null || !Number.isFinite(x) ? '' : String(x));
    }
    lines.push(row.join(','));
  });
  return lines.join('\n') + '\n';
}

/** Point from a hash like "#/lab?lat=37.72&lon=-122.22"; null when absent or invalid. */
export function parseHashPoint(hash: string): { lat: number; lon: number } | null {
  const q = hash.indexOf('?');
  if (q < 0) return null;
  const p = new URLSearchParams(hash.slice(q + 1));
  const latS = p.get('lat');
  const lonS = p.get('lon');
  if (latS == null || lonS == null || latS.trim() === '' || lonS.trim() === '') return null;
  const lat = Number(latS);
  const lon = Number(lonS);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

/** Shareable link to this point in the Lab. */
export function labHash(lat: number, lon: number): string {
  return `#/lab?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`;
}

// ── Skew-T ──

/** Pressure levels requested for soundings (hPa), bottom to top. */
export const SKEW_LEVELS = [1000, 975, 950, 925, 900, 850, 800, 750, 700, 650, 600, 550, 500, 450, 400, 350, 300, 250, 200, 150, 100] as const;

export interface SoundingLevel {
  p: number;
  /** °C */
  t: number;
  td: number | null;
  /** kt */
  ws: number | null;
  wd: number | null;
}

/**
 * One model's profile at step i, from Open-Meteo pressure-level series
 * (`temperature_850hPa` …). Levels below the surface pressure are dropped
 * (the model extrapolates them underground).
 */
export function soundingAt(series: Record<string, (number | null)[]>, i: number, surfacePressure?: number | null): SoundingLevel[] {
  const out: SoundingLevel[] = [];
  for (const p of SKEW_LEVELS) {
    if (surfacePressure != null && p > surfacePressure) continue;
    const t = series[`temperature_${p}hPa`]?.[i];
    if (t == null || !Number.isFinite(t)) continue;
    out.push({
      p,
      t,
      td: series[`dew_point_${p}hPa`]?.[i] ?? null,
      ws: series[`wind_speed_${p}hPa`]?.[i] ?? null,
      wd: series[`wind_direction_${p}hPa`]?.[i] ?? null,
    });
  }
  return out;
}

export interface SkewFrame {
  width: number;
  height: number;
  pBottom: number;
  pTop: number;
  /** Temperature range (°C) across the bottom edge. */
  tMin: number;
  tMax: number;
}

/** Screen position of (T °C, p hPa): log-pressure y, isotherms skewed 45° to the right. */
export function skewXY(t: number, p: number, f: SkewFrame): { x: number; y: number } {
  const y = (f.height * Math.log(f.pBottom / p)) / Math.log(f.pBottom / f.pTop);
  const x = ((t - f.tMin) / (f.tMax - f.tMin)) * f.width + y;
  return { x, y: f.height - y };
}

/** Temperature (°C) at p on the dry adiabat with potential temperature thetaK. */
export function dryAdiabatC(thetaK: number, p: number): number {
  return thetaK * (p / 1000) ** 0.2857 - 273.15;
}
