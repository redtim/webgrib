/**
 * Watch workspace decision logic: what each hour looks like at a place, when
 * rain starts, which hazards are coming, and the one-sentence summary.
 *
 * Pure functions only (no DOM, no fetch) so they can be unit-tested.
 *
 * Open-Meteo hourly values are sums/probabilities over the PRECEDING hour:
 * the value stamped 17:00 describes 16:00–17:00. Every function here works in
 * "hour starting" time (stamp − 1 h) so "rain from 16:00" means the hour that
 * begins at 16:00.
 */

import { dayHm, hm, startOfDay, distanceKm } from '../../app/format.js';

export const HOUR = 3600_000;
export const KT_TO_MPH = 1.15078;

/** Thresholds for the "Coming up" feed. */
export const LIMITS = {
  /** in per hour, the smallest amount Open-Meteo reports as measurable */
  wetIn: 0.01,
  /** % chance in the hour that counts as "rain likely" */
  wetPop: 50,
  /** heaviest-hour event only when at least this much falls in an hour, in */
  heavyIn: 0.05,
  gustMph: 35,
  frostF: 34,
  heatF: 95,
  /** snow per local day, in */
  snowDayIn: 2,
  /** high tide, ft above MLLW (also must exceed the station's MHHW) */
  tideFt: 6.5,
  /** feed horizon */
  horizonH: 72,
};

/** Hourly weather at one place, as Open-Meteo returns it (stamps = end of hour). */
export interface Wx {
  times: number[];
  values: Record<string, (number | null)[]>;
}

export type Severity = 'Extreme' | 'Severe' | 'Moderate' | 'Minor' | 'Unknown';

export interface AlertLite {
  id: string;
  event: string;
  severity: Severity;
  onset: number | null;
  ends: number | null;
}

export interface TideHigh {
  time: number;
  /** ft MLLW */
  height: number;
}

export interface TideStation {
  id: string;
  name: string;
  lat: number;
  lon: number;
  /** Mean higher high water, ft above MLLW (CO-OPS datums, 1983–2001 epoch). */
  mhhw: number;
}

/**
 * Bay Area CO-OPS tide prediction stations. Ids and positions checked against
 * the CO-OPS metadata API; MHHW = MHHW − MLLW from
 * mdapi/prod/webapi/stations/<id>/datums.json?units=english (Dec 2026).
 */
export const TIDE_STATIONS: TideStation[] = [
  { id: '9414290', name: 'San Francisco (Golden Gate)', lat: 37.8063, lon: -122.4659, mhhw: 5.84 },
  { id: '9414750', name: 'Alameda', lat: 37.772, lon: -122.3003, mhhw: 6.6 },
  { id: '9414863', name: 'Richmond (Chevron Pier)', lat: 37.9283, lon: -122.4, mhhw: 6.04 },
  { id: '9414523', name: 'Redwood City', lat: 37.5068, lon: -122.2119, mhhw: 8.2 },
  { id: '9415020', name: 'Point Reyes', lat: 37.9942, lon: -122.9736, mhhw: 5.76 },
  { id: '9413450', name: 'Monterey', lat: 36.6089, lon: -121.8914, mhhw: 5.34 },
];

/** Nearest tide station within `maxKm`, or null. */
export function nearestTideStation(p: { lat: number; lon: number }, maxKm = 15): { station: TideStation; km: number } | null {
  let best: { station: TideStation; km: number } | null = null;
  for (const st of TIDE_STATIONS) {
    const km = distanceKm(p, st);
    if (km <= maxKm && (!best || km < best.km)) best = { station: st, km };
  }
  return best;
}

export const mph = (kt: number | null | undefined): number | null => (kt == null || !Number.isFinite(kt) ? null : kt * KT_TO_MPH);

const val = (wx: Wx, name: string, i: number): number | null => {
  const v = wx.values[name]?.[i];
  return v == null || !Number.isFinite(v) ? null : v;
};

/** Start time of the hour that index i describes. */
export const hourStart = (wx: Wx, i: number) => wx.times[i]! - HOUR;

/** Index of the hour that contains time t (first stamp after t), or -1. */
export function hourIndex(wx: Wx, t: number): number {
  for (let i = 0; i < wx.times.length; i++) if (wx.times[i]! > t) return i;
  return -1;
}

export type Kind = 'rain' | 'snow' | 'dry';

/** Rain / snow / dry for one hour, from amounts (snow wins when both). */
export function hourKind(wx: Wx, i: number): Kind {
  const snow = val(wx, 'snowfall', i) ?? 0;
  const pr = val(wx, 'precipitation', i) ?? 0;
  if (snow >= LIMITS.wetIn) return 'snow';
  if (pr >= LIMITS.wetIn) return 'rain';
  return 'dry';
}

/** An hour is wet when ≥ 0.01 in falls or the chance is ≥ 50 %. */
export function isWet(wx: Wx, i: number): boolean {
  return (val(wx, 'precipitation', i) ?? 0) >= LIMITS.wetIn || (val(wx, 'precipitation_probability', i) ?? 0) >= LIMITS.wetPop;
}

/** `count` hourly cells starting with the hour that contains `from`. */
export function stripCells(wx: Wx, from: number, count = 13): Array<{ start: number; kind: Kind; precip: number | null; snow: number | null; pop: number | null }> {
  const i0 = hourIndex(wx, from);
  if (i0 < 0) return [];
  const out = [];
  for (let i = i0; i < Math.min(wx.times.length, i0 + count); i++) {
    out.push({ start: hourStart(wx, i), kind: hourKind(wx, i), precip: val(wx, 'precipitation', i), snow: val(wx, 'snowfall', i), pop: val(wx, 'precipitation_probability', i) });
  }
  return out;
}

/** Start of the first wet hour within `hours` of `from` (the current hour counts), or null. */
export function rainOnset(wx: Wx, from: number, hours = 24): number | null {
  const i0 = hourIndex(wx, from);
  if (i0 < 0) return null;
  for (let i = i0; i < wx.times.length && hourStart(wx, i) < from + hours * HOUR; i++) {
    if (isWet(wx, i)) return Math.max(from, hourStart(wx, i));
  }
  return null;
}

/** The wettest hour in [from, to), or null if nothing measurable falls. */
export function heaviestHour(wx: Wx, from: number, to: number): { time: number; amount: number } | null {
  let best: { time: number; amount: number } | null = null;
  wx.times.forEach((_, i) => {
    const s = hourStart(wx, i);
    if (s < from - HOUR + 1 || s >= to) return;
    const a = val(wx, 'precipitation', i) ?? 0;
    if (a >= LIMITS.wetIn && (!best || a > best.amount)) best = { time: s, amount: a };
  });
  return best;
}

/** Sum of a variable over hours starting in [from, to). */
export function total(wx: Wx, name: string, from: number, to: number): number {
  let sum = 0;
  wx.times.forEach((_, i) => {
    const s = hourStart(wx, i);
    if (s >= from - HOUR + 1 && s < to) sum += val(wx, name, i) ?? 0;
  });
  return sum;
}

/** Peak of a variable over hours starting in [from, to). */
export function peak(wx: Wx, name: string, from: number, to: number, pick: 'max' | 'min' = 'max'): { time: number; value: number } | null {
  let best: { time: number; value: number } | null = null;
  wx.times.forEach((_, i) => {
    const s = hourStart(wx, i);
    if (s < from - HOUR + 1 || s >= to) return;
    const v = val(wx, name, i);
    if (v == null) return;
    if (!best || (pick === 'max' ? v > best.value : v < best.value)) best = { time: s, value: v };
  });
  return best;
}

/** Start of the first hour in [from, to) whose value passes `test` (clamped to `from`), or null. */
export function firstHour(wx: Wx, name: string, from: number, to: number, test: (v: number) => boolean): number | null {
  for (let i = 0; i < wx.times.length; i++) {
    const s = hourStart(wx, i);
    if (s < from - HOUR + 1 || s >= to) continue;
    const v = val(wx, name, i);
    if (v != null && test(v)) return Math.max(from, s);
  }
  return null;
}

/** Snow totals per local day (keyed by day start), for hours in [from, to). */
export function snowByDay(wx: Wx, from: number, to: number, dayKey: (t: number) => number = startOfDay): Array<{ day: number; first: number; inches: number }> {
  const days = new Map<number, { day: number; first: number; inches: number }>();
  wx.times.forEach((_, i) => {
    const s = hourStart(wx, i);
    if (s < from - HOUR + 1 || s >= to) return;
    const v = val(wx, 'snowfall', i) ?? 0;
    if (v <= 0) return;
    const k = dayKey(s);
    const d = days.get(k) ?? { day: k, first: s, inches: 0 };
    d.inches += v;
    days.set(k, d);
  });
  return [...days.values()].sort((a, b) => a.day - b.day);
}

// ── Feed ──

export type EventKind = 'alert' | 'alert-end' | 'rain' | 'rain-peak' | 'gust' | 'frost' | 'heat' | 'snow' | 'tide';

export interface FeedEvent {
  time: number;
  kind: EventKind;
  /** Place labels this applies to (merged when several places share it). */
  places: string[];
  text: string;
  /** NWS severity for alerts; hazards get a nominal level for colouring. */
  severity: Severity | 'Info';
  /** True when it is already happening at `now`. */
  ongoing?: boolean;
  /** Merge key: events with the same key and time are one row. */
  key: string;
}

export interface PlaceInput {
  id: string;
  label: string;
  wx?: Wx;
  alerts?: AlertLite[];
  tide?: { station: TideStation; highs: TideHigh[] };
}

export const SEVERITY_RANK: Record<FeedEvent['severity'], number> = { Extreme: 4, Severe: 3, Moderate: 2, Minor: 1, Unknown: 1, Info: 0 };

/** Time label: "16:00" today, else "Sat 16:00". */
export function when(t: number, now: number): string {
  return startOfDay(t) === startOfDay(now) ? hm(t) : dayHm(t);
}

/** Every derived event across places within the horizon, merged and sorted by time. */
export function deriveEvents(list: PlaceInput[], now: number, horizonH = LIMITS.horizonH): FeedEvent[] {
  const end = now + horizonH * HOUR;
  const out: FeedEvent[] = [];
  const push = (e: Omit<FeedEvent, 'places'>, label: string) => {
    const same = out.find((x) => x.key === e.key && x.time === e.time);
    if (same) {
      if (!same.places.includes(label)) same.places.push(label);
    } else out.push({ ...e, places: [label] });
  };

  for (const p of list) {
    for (const a of p.alerts ?? []) {
      if (a.ends != null && a.ends <= now) continue;
      // The same product issued for neighbouring zones has different ids; one row.
      const ak = `${a.event}|${a.onset ?? ''}|${a.ends ?? ''}`;
      const starts = a.onset ?? now;
      if (starts <= now) {
        push({ time: now, kind: 'alert', text: `${a.event} in effect${a.ends != null ? ` until ${when(a.ends, now)}` : ''}`, severity: a.severity, ongoing: true, key: `alert:${ak}` }, p.label);
      } else if (starts < end) {
        push({ time: starts, kind: 'alert', text: `${a.event} begins`, severity: a.severity, key: `alert:${ak}` }, p.label);
      }
      if (a.ends != null && a.ends > now && a.ends < end && starts < end) {
        push({ time: a.ends, kind: 'alert-end', text: `${a.event} ends`, severity: 'Info', key: `alert-end:${ak}` }, p.label);
      }
    }

    const wx = p.wx;
    if (wx && wx.times.length) {
      const onset = rainOnset(wx, now, horizonH);
      if (onset != null) {
        const raining = onset <= now;
        push({ time: onset, kind: 'rain', text: raining ? 'Rain now' : 'Rain starts', severity: 'Info', ongoing: raining, key: `rain:${p.id}` }, p.label);
        const hv = heaviestHour(wx, now, end);
        if (hv && hv.amount >= LIMITS.heavyIn && hv.time !== onset) {
          push({ time: hv.time, kind: 'rain-peak', text: `Heaviest rain, ${hv.amount.toFixed(2)} in/h`, severity: 'Info', key: `rain-peak:${p.id}` }, p.label);
        }
      }
      const g = peak(wx, 'wind_gusts_10m', now, end);
      const gm = g ? mph(g.value)! : 0;
      if (g && gm >= LIMITS.gustMph) {
        push({ time: g.time, kind: 'gust', text: `Gusts to ${Math.round(gm)} mph`, severity: 'Info', key: `gust:${p.id}` }, p.label);
      }
      // Frost / heat: timed at the first hour past the threshold, text gives the extreme.
      const lo = peak(wx, 'temperature_2m', now, end, 'min');
      const frostAt = firstHour(wx, 'temperature_2m', now, end, (v) => v <= LIMITS.frostF);
      if (lo && frostAt != null) {
        push({ time: frostAt, kind: 'frost', text: `Frost, low ${Math.round(lo.value)}°F ${when(lo.time, now)}`, severity: 'Info', ongoing: frostAt <= now, key: `frost:${p.id}` }, p.label);
      }
      const hi = peak(wx, 'temperature_2m', now, end, 'max');
      const heatAt = firstHour(wx, 'temperature_2m', now, end, (v) => v >= LIMITS.heatF);
      if (hi && heatAt != null) {
        push({ time: heatAt, kind: 'heat', text: `Heat, high ${Math.round(hi.value)}°F ${when(hi.time, now)}`, severity: 'Info', ongoing: heatAt <= now, key: `heat:${p.id}` }, p.label);
      }
      for (const d of snowByDay(wx, now, end)) {
        if (d.inches >= LIMITS.snowDayIn) {
          push({ time: Math.max(now, d.first), kind: 'snow', text: `${d.inches.toFixed(1)} in of snow`, severity: 'Info', key: `snow:${p.id}:${d.day}` }, p.label);
        }
      }
    }

    if (p.tide) {
      const { station, highs } = p.tide;
      for (const t of highs) {
        if (t.time < now || t.time >= end) continue;
        if (t.height >= LIMITS.tideFt && t.height > station.mhhw) {
          push({
            time: t.time,
            kind: 'tide',
            text: `High tide ${t.height.toFixed(1)} ft MLLW at ${station.name} (${(t.height - station.mhhw).toFixed(1)} ft over MHHW)`,
            severity: 'Info',
            key: `tide:${station.id}`,
          }, p.label);
        }
      }
    }
  }
  return out.sort((a, b) => a.time - b.time || SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
}

/** Worst NWS severity among events (or null when there are no alerts). */
export function worstSeverity(events: FeedEvent[]): Severity | null {
  let best: Severity | null = null;
  for (const e of events) {
    if (e.kind !== 'alert' || e.severity === 'Info') continue;
    if (!best || SEVERITY_RANK[e.severity] > SEVERITY_RANK[best]) best = e.severity;
  }
  return best;
}

const joinPlaces = (p: string[]) => (p.length <= 2 ? p.join(' & ') : `${p.slice(0, -1).join(', ')} & ${p[p.length - 1]}`);

/**
 * One sentence from the feed, e.g. "Wet, windy at Home from 16:00; Winter
 * Storm Warning at Cabin. Nothing needed before 15:00."
 */
export function summarize(events: FeedEvent[], now: number, placeCount: number): string {
  if (events.length === 0) return `Nothing flagged at your ${placeCount === 1 ? 'place' : `${placeCount} places`} in the next ${LIMITS.horizonH} h.`;
  const clauses: Array<{ rank: number; time: number; text: string }> = [];

  // Alerts first, strongest first, one clause per distinct event name.
  const alertsByName = new Map<string, { sev: Severity; places: Set<string>; time: number; ongoing: boolean }>();
  for (const e of events) {
    if (e.kind !== 'alert' || e.severity === 'Info') continue;
    const name = e.text.replace(/ (in effect.*|begins)$/, '');
    const a = alertsByName.get(name) ?? { sev: e.severity, places: new Set<string>(), time: e.time, ongoing: !!e.ongoing };
    e.places.forEach((p) => a.places.add(p));
    a.time = Math.min(a.time, e.time);
    alertsByName.set(name, a);
  }
  for (const [name, a] of alertsByName) {
    clauses.push({ rank: 10 + SEVERITY_RANK[a.sev], time: a.time, text: `${name} at ${joinPlaces([...a.places])}${a.ongoing ? '' : ` from ${when(a.time, now)}`}` });
  }

  // Weather per place: adjectives + earliest time.
  const byPlace = new Map<string, { adj: Set<string>; time: number }>();
  const ADJ: Partial<Record<EventKind, string>> = { rain: 'Wet', gust: 'Windy', snow: 'Snowy', frost: 'Frosty', heat: 'Hot', tide: 'High tide' };
  for (const e of events) {
    const adj = ADJ[e.kind];
    if (!adj) continue;
    for (const pl of e.places) {
      const b = byPlace.get(pl) ?? { adj: new Set<string>(), time: e.time };
      b.adj.add(adj);
      b.time = Math.min(b.time, e.time);
      byPlace.set(pl, b);
    }
  }
  // Places with the same adjectives and start time read as one clause.
  const groups = new Map<string, { adj: string[]; time: number; places: string[] }>();
  for (const [pl, b] of byPlace) {
    const order = ['Wet', 'Windy', 'Snowy', 'Frosty', 'Hot', 'High tide'];
    const adj = order.filter((a) => b.adj.has(a));
    const k = `${adj.join()}|${b.time}`;
    const g = groups.get(k) ?? { adj, time: b.time, places: [] };
    g.places.push(pl);
    groups.set(k, g);
  }
  for (const g of groups.values()) {
    const words = g.adj.map((a, i) => (i === 0 ? a : a.toLowerCase())).join(', ');
    const at = g.time <= now ? 'now' : `from ${when(g.time, now)}`;
    clauses.push({ rank: g.adj.length, time: g.time, text: `${words} at ${joinPlaces(g.places)} ${at}` });
  }

  clauses.sort((a, b) => b.rank - a.rank || a.time - b.time);
  const shown = clauses.slice(0, 3).map((c) => c.text);
  const more = clauses.length - shown.length;
  let s = shown.join('; ') + (more > 0 ? `; +${more} more` : '') + '.';

  const first = Math.min(...events.filter((e) => e.kind !== 'alert-end').map((e) => e.time));
  if (Number.isFinite(first) && first - now >= HOUR) s += ` Nothing needed before ${when(first, now)}.`;
  return s;
}

// ── Place condition (map dot) ──

export type Condition = 'severe' | 'alert' | 'hazard' | 'wet' | 'ok';

/**
 * Worst condition at a place for the 12 h from `t`: an Extreme/Severe alert,
 * any other alert, a hazard (gust ≥ 35 mph, snow, frost, heat), rain, or none.
 */
export function placeCondition(wx: Wx | undefined, alerts: AlertLite[] | undefined, t: number): Condition {
  const live = (alerts ?? []).filter((a) => (a.ends == null || a.ends > t) && (a.onset == null || a.onset < t + 12 * HOUR));
  if (live.some((a) => a.severity === 'Extreme' || a.severity === 'Severe')) return 'severe';
  if (live.length) return 'alert';
  if (!wx) return 'ok';
  const to = t + 12 * HOUR;
  const g = peak(wx, 'wind_gusts_10m', t, to);
  const lo = peak(wx, 'temperature_2m', t, to, 'min');
  const hi = peak(wx, 'temperature_2m', t, to, 'max');
  if ((g && mph(g.value)! >= LIMITS.gustMph) || total(wx, 'snowfall', t, to) >= LIMITS.wetIn || (lo && lo.value <= LIMITS.frostF) || (hi && hi.value >= LIMITS.heatF)) return 'hazard';
  if (rainOnset(wx, t, 12) != null) return 'wet';
  return 'ok';
}

/** Highest predicted high tide in [from, from + hours). */
export function highestHigh(highs: TideHigh[], from: number, hours = 72): TideHigh | null {
  let best: TideHigh | null = null;
  for (const t of highs) if (t.time >= from && t.time < from + hours * HOUR && (!best || t.height > best.height)) best = t;
  return best;
}
