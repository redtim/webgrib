/**
 * Dev-only hindcast override for SFBOFS water level: `?ofsrun=YYYYMMDDtHH`.
 *
 * THREDDS purges gridded OFS output after a few days, so a past run can only
 * be looked at from files downloaded from NOAA's S3 archive and extracted
 * with scripts/extract-ofs-hindcast.py into
 * dev-data/sfbofs/YYYYMMDD-tHHz/extracted/ (gitignored). The dev server
 * serves that folder; production builds never read it (callers gate on
 * import.meta.env.DEV).
 *
 * The timeline can't select past dates, so while the override is on its
 * first slot stands for f000 of the chosen run and each later slot is one
 * forecast hour on.
 */

export interface DevOfsRun {
  date: string;   // YYYYMMDD
  cycle: number;  // 3 | 9 | 15 | 21
}

export const DEV_RUN_MAX_FHOUR = 48;

export function parseDevOfsRun(search: string): DevOfsRun | null {
  const v = new URLSearchParams(search).get('ofsrun');
  const m = v?.match(/^(\d{8})[tT](\d{2})$/);
  if (!m) return null;
  const cycle = Number(m[2]);
  if (![3, 9, 15, 21].includes(cycle)) return null;
  return { date: m[1]!, cycle };
}

/** Forecast hour of the run for a timeline valid time, given the timeline's first slot. */
export function devRunFhour(validMs: number, originMs: number): number {
  return Math.max(0, Math.min(DEV_RUN_MAX_FHOUR, Math.floor((validMs - originMs) / 3600e3 + 1e-6)));
}

/** Base URL of a run's extracted grids (served by the dev server from the project root). */
export function devRunBaseUrl(base: string, run: DevOfsRun): string {
  return `${base}dev-data/sfbofs/${run.date}-t${String(run.cycle).padStart(2, '0')}z/extracted/`;
}

/** The override for this page, in dev builds only. */
export const devOfsRun: DevOfsRun | null =
  typeof location !== 'undefined' && import.meta.env?.DEV ? parseDevOfsRun(location.search) : null;
