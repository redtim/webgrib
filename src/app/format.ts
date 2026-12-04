/** Display formatting shared by every workspace. Times show in the viewer's local zone. */

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const pad2 = (n: number) => String(n).padStart(2, '0');

/** "14:30" */
export function hm(t: number): string {
  const d = new Date(t);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** "Sat 14:30" */
export function dayHm(t: number): string {
  return `${DAYS[new Date(t).getDay()]} ${hm(t)}`;
}

/** "Sat" */
export function day(t: number): string {
  return DAYS[new Date(t).getDay()]!;
}

/** "Sat 5" */
export function dayDate(t: number): string {
  const d = new Date(t);
  return `${DAYS[d.getDay()]} ${d.getDate()}`;
}

/** "Sat 5 Dec" */
export function dayDateMonth(t: number): string {
  const d = new Date(t);
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** "3 h ago", "in 40 min" */
export function relative(t: number, now = Date.now()): string {
  const min = Math.round((t - now) / 60_000);
  const abs = Math.abs(min);
  const txt = abs < 60 ? `${abs} min` : abs < 48 * 60 ? `${Math.round(abs / 60)} h` : `${Math.round(abs / 1440)} d`;
  if (abs < 1) return 'now';
  return min < 0 ? `${txt} ago` : `in ${txt}`;
}

/** Start of the local day containing t. */
export function startOfDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function floorHour(t: number): number {
  return Math.floor(t / 3600_000) * 3600_000;
}

/** Local hour of day (0–23). */
export const hourOf = (t: number) => new Date(t).getHours();

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

/** Direction in degrees → "WSW". */
export function compass(deg: number | null | undefined): string {
  if (deg == null || !Number.isFinite(deg)) return '–';
  return COMPASS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16]!;
}

/** Round to `digits`, or an en dash for missing values. */
export function num(v: number | null | undefined, digits = 0): string {
  if (v == null || !Number.isFinite(v)) return '–';
  return v.toFixed(digits);
}

/** "18 kt" */
export const kt = (v: number | null | undefined) => `${num(v)} kt`;
/** "58°" */
export const degF = (v: number | null | undefined) => `${num(v)}°`;
/** "0.42 in" or "3 in" */
export const inches = (v: number | null | undefined) => (v != null && v < 1 ? `${num(v, 2)} in` : `${num(v, v != null && v < 10 ? 1 : 0)} in`);
/** "3.2 ft" */
export const feet = (v: number | null | undefined, digits = 1) => `${num(v, digits)} ft`;

/** Seconds → "0.8 s" for load timings. */
export const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Great-circle distance in km. */
export function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6371;
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLon = (b.lon - a.lon) * toRad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

/**
 * Rough drive time: straight-line distance × 1.35 road factor at 72 km/h.
 * Shown with "~" because it is not a routed time.
 */
export function roughDriveMin(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  return Math.round(((distanceKm(a, b) * 1.35) / 72) * 60);
}

/** "1 h 30" / "25 min" */
export function duration(min: number): string {
  if (min < 60) return `${Math.round(min)} min`;
  const hours = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return m ? `${hours} h ${pad2(m)}` : `${hours} h`;
}
