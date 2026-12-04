/**
 * Water · Sail & Boat: the Departure Planner.
 *
 * Pick a trip and a day; every departure from 06:00 to 15:00 is scored
 * against wind, gust, tidal current and sea AT THE TIME you reach each leg
 * (ETAs account for current along the course). The best departure becomes
 * the answer; the matrix, the along-trip strip, "Tidal gates today" and the
 * key-point charts explain it.
 *
 * Sources, all fetched in parallel and rendered as each lands:
 *  - Open-Meteo forecast for every stop: HRRR (gfs_hrrr, ~48 h) and the
 *    best_match blend, merged HRRR-first.
 *  - Open-Meteo marine at the exposed stop (waves, swell).
 *  - NOAA CO-OPS current predictions (30-min curve + max/slack) per station.
 *  - NOAA CO-OPS high/low tides at San Francisco 9414290.
 */

import type { Workspace, WorkspaceContext } from '../../app/workspace.js';
import type maplibregl from 'maplibre-gl';
import { ICONS, h, fill } from '../../app/dom.js';
import { COLORS, timeChart, strip, arrow, verdictColor, type Verdict } from '../../app/charts.js';
import { hm, dayHm, dayDate, dayDateMonth, compass, num, duration } from '../../app/format.js';
import { load, save } from '../../app/store.js';
import { forecastMulti, marine, type ForecastResult, type Series } from '../../data/openMeteo.js';
import { currentCurve, currentEvents, tideHiLo, interpolate, type CurrentEvent, type CurrentPoint, type TideEvent } from '../../data/coops.js';
import type { FetchMeta } from '../../data/http.js';
import {
  DEFAULT_LIMITS, buildRoute, nearest, alongTrack, interp, interpDir, mergeSeries, planDay, bestRow, explain,
  commonBlocker, departureTimes, inDay, workable, rowLabel, tideWord, type Limits, type Route, type Row, type Trip,
  type CellConditions,
} from './rules.js';
import { TRIPS, STATIONS, GATE_STATIONS, TIDE_STATION, MAX_STATION_KM, currentsPage, tidePage, type CurrentStation } from './trips.js';

const WIND_VARS = ['wind_speed_10m', 'wind_gusts_10m', 'wind_direction_10m'];
const MARINE_VARS = ['wave_height', 'wave_period', 'wave_direction', 'swell_wave_height', 'swell_wave_period', 'swell_wave_direction'];

interface Curve {
  points: CurrentPoint[];
  floodDir: number | null;
  ebbDir: number | null;
}

interface Wind {
  times: number[];
  speed: (number | null)[];
  gust: (number | null)[];
  dir: (number | null)[];
  hrrrUntil: number | null;
}

interface Data {
  hrrr: ForecastResult[] | null;
  blend: ForecastResult[] | null;
  marine: Series | null;
  curves: Map<string, Curve>;
  events: Map<string, CurrentEvent[]>;
  tides: TideEvent[] | null;
  failed: Set<string>;
}

const unavailable = (what: string) => h('div', { class: 'warn-box small' }, `${what} unavailable right now; the rest still works.`);

function mount(ctx: WorkspaceContext): void {
  let limits: Limits = { ...DEFAULT_LIMITS, ...load<Partial<Limits>>('water:limits', {}) };
  let trip: Trip = TRIPS.find((t) => t.id === load('water:trip', TRIPS[0]!.id)) ?? TRIPS[0]!;
  let route: Route = buildRoute(trip);
  let gen = 0;
  const data: Data = { hrrr: null, blend: null, marine: null, curves: new Map(), events: new Map(), tides: null, failed: new Set() };

  const now = Date.now();
  const days = [0, 1, 2].map((k) => {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + k);
    return d.getTime();
  });
  let dayIdx = 0;
  let selected: number | null = null;
  let rowsByDay: Row[][] = [[], [], []];
  let initialised = false;

  ctx.scrubber.configure({ start: days[0]! + 5 * 3600_000, end: days[2]! + 22 * 3600_000, stepMs: 30 * 60_000, value: Math.max(days[0]! + 6 * 3600_000, Math.ceil(now / 1800_000) * 1800_000) });

  // ---------- panel skeleton ----------
  const tripSel = h(
    'select',
    { 'aria-label': 'Trip', style: { flex: '1', minWidth: '0' } },
    TRIPS.map((t) => h('option', { value: t.id, selected: t.id === trip.id }, t.name)),
  );
  const tripInfo = h('div', { class: 'note' });
  const numField = (label: string, key: keyof Limits, step: number, unit: string) => {
    const input = h('input', { type: 'number', min: 0, step, value: limits[key], 'aria-label': label, style: { width: '62px' } });
    input.addEventListener('change', () => {
      const v = Number(input.value);
      if (!Number.isFinite(v) || v <= 0) {
        input.value = String(limits[key]);
        return;
      }
      limits = { ...limits, [key]: v };
      save('water:limits', limits);
      recompute();
    });
    return h('label', { class: 'field' }, `${label} (${unit})`, input);
  };
  const dayChips = h('div', { class: 'row wrap' });
  fill(
    ctx.panel.controls,
    h('div', { class: 'row' }, tripSel),
    tripInfo,
    h('div', { class: 'row wrap', style: { gap: '6px' } },
      numField('Speed', 'speedKt', 0.5, 'kt'),
      numField('Wind', 'windKt', 1, 'kt'),
      numField('Gust', 'gustKt', 1, 'kt'),
      numField('Sea', 'seaFt', 0.5, 'ft'),
    ),
    dayChips,
  );
  tripSel.addEventListener('change', () => {
    trip = TRIPS.find((t) => t.id === tripSel.value) ?? TRIPS[0]!;
    save('water:trip', trip.id);
    route = buildRoute(trip);
    selected = null;
    fetchTrip();
    drawRoute();
    recompute();
  });

  const matrixBox = h('div');
  const stripBox = h('div');
  const gatesBox = h('div');
  const chartBox = h('div');
  fill(
    ctx.panel.why,
    h('div', { class: 'k' }, 'Leave at… (conditions when you reach each leg)'),
    matrixBox,
    stripBox,
    h('div', { class: 'k' }, 'Tidal gates'),
    gatesBox,
    chartBox,
  );

  // ---------- derived data ----------
  const windByStop = (): Wind[] => {
    const base = data.blend ?? data.hrrr;
    if (!base) return [];
    return trip.stops.map((_, i) => {
      const b = data.blend?.[i]?.hourly ?? null;
      const p = data.hrrr?.[i]?.hourly ?? null;
      const times = (b ?? p)!.times;
      const m = (k: string) => mergeSeries(times, p ? { times: p.times, values: p.values[k] ?? [] } : null, b ? { times: b.times, values: b.values[k] ?? [] } : null);
      const sp = m('wind_speed_10m');
      let hrrrUntil: number | null = null;
      sp.from.forEach((f, j) => {
        if (f === 'primary') hrrrUntil = times[j]!;
      });
      return { times, speed: sp.values, gust: m('wind_gusts_10m').values, dir: m('wind_direction_10m').values, hrrrUntil };
    });
  };
  let winds: Wind[] = [];

  const stationFor = (p: { lat: number; lon: number }): { st: CurrentStation; km: number } | null => {
    const n = nearest(p, STATIONS);
    return n && n.km <= MAX_STATION_KM ? { st: n.item, km: n.km } : null;
  };
  const currentAt = (st: CurrentStation | undefined, t: number): number | null => {
    const c = st && data.curves.get(st.id);
    return c ? interpolate(c.points, 'speed', t) : null;
  };
  const tripStations = () => {
    const ids = new Set<string>(GATE_STATIONS);
    for (const s of trip.stops) {
      const n = stationFor(s);
      if (n) ids.add(n.st.id);
    }
    for (const seg of route.segments) {
      const n = stationFor(seg.path[Math.floor(seg.path.length / 2)]!);
      if (n) ids.add(n.st.id);
    }
    return STATIONS.filter((s) => ids.has(s.id));
  };

  const sampler = () => {
    const visitStation = route.visits.map((v) => stationFor(v)?.st);
    const segStation = route.segments.map((s) => {
      const a = s.path[0]!;
      const b = s.path[s.path.length - 1]!;
      return stationFor({ lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 })?.st;
    });
    const exposedSea = (t: number) => (data.marine ? interp(data.marine.times, data.marine.values.wave_height ?? [], t) : null);
    const sample = (i: number, t: number): CellConditions => {
      const v = route.visits[i]!;
      const w = winds[v.stop];
      const st = visitStation[i];
      const c = st ? data.curves.get(st.id) : undefined;
      const cur = currentAt(st, t);
      const seg = route.segments[Math.min(i, route.segments.length - 1)];
      return {
        wind: w ? interp(w.times, w.speed, t) : null,
        gust: w ? interp(w.times, w.gust, t) : null,
        windDir: w ? interpDir(w.times, w.dir, t) : null,
        current: cur,
        floodDir: c?.floodDir ?? null,
        ebbDir: c?.ebbDir ?? null,
        along: seg && c ? alongTrack(cur, c.floodDir, c.ebbDir, seg.course) : null,
        sea: v.exposed ? exposedSea(t) : null,
      };
    };
    const along = (si: number, t: number) => {
      const st = segStation[si];
      const c = st ? data.curves.get(st.id) : undefined;
      return c ? alongTrack(currentAt(st, t), c.floodDir, c.ebbDir, route.segments[si]!.course) : null;
    };
    return { sample, along, visitStation };
  };

  const sunTimes = (dayStart: number) => {
    const d = data.blend?.[0]?.daily;
    if (!d) return { sunrise: null, sunset: null };
    const ms = (k: string) => (d.values[k] ?? []).map((v) => (v == null ? null : v * 1000));
    return { sunrise: inDay(ms('sunrise'), dayStart), sunset: inDay(ms('sunset'), dayStart) };
  };

  function recompute(): void {
    winds = windByStop();
    const { sample, along } = sampler();
    rowsByDay = days.map((d) => {
      if (!winds.length) return [];
      const sun = sunTimes(d);
      return planDay({ route, departures: departureTimes(d), limits, now: Date.now(), sunrise: sun.sunrise, sunset: sun.sunset, sample, along });
    });
    if (!initialised && winds.length) {
      initialised = true;
      // Nothing left to do today: start on tomorrow.
      if (!rowsByDay[0]!.some((r) => workable(r)) && rowsByDay[1]!.some((r) => workable(r))) dayIdx = 1;
      const r = rowsByDay[dayIdx]!;
      const b = bestRow(r);
      if (b >= 0) ctx.scrubber.set(r[b]!.depart);
    }
    renderAll();
  }

  // ---------- rendering ----------
  function renderTripInfo(): void {
    const outNm = trip.outAndBack ? route.totalNm / 2 : route.totalNm;
    const hours = route.totalNm / limits.speedKt;
    fill(
      tripInfo,
      `${num(route.totalNm, 1)} nm round trip (${num(outNm, 1)} out) · ~${duration(hours * 60)} at ${limits.speedKt} kt through the water`,
    );
  }

  function renderDayChips(): void {
    fill(
      dayChips,
      days.map((d, i) => {
        const rows = rowsByDay[i] ?? [];
        const b = bestRow(rows);
        const v: Verdict = b >= 0 ? rows[b]!.verdict : 'none';
        return h(
          'button',
          {
            class: `chip${i === dayIdx ? ' on' : ''}`,
            'aria-pressed': i === dayIdx ? 'true' : 'false',
            onClick: () => {
              dayIdx = i;
              selected = null;
              renderAll();
              const r = rowsByDay[dayIdx]!;
              const bi = bestRow(r);
              if (bi >= 0) ctx.scrubber.set(r[bi]!.depart);
            },
          },
          h('span', { class: 'dot', style: { width: '8px', height: '8px', borderRadius: '50%', background: verdictColor(v), display: 'inline-block' } }),
          i === 0 ? `Today ${dayDate(d).split(' ')[1]}` : dayDate(d),
        );
      }),
    );
  }

  const selectedRow = (): { row: Row | undefined; best: number; rows: Row[] } => {
    const rows = rowsByDay[dayIdx] ?? [];
    const best = bestRow(rows);
    const row = (selected != null ? rows.find((r) => r.depart === selected) : undefined) ?? rows[best];
    return { row, best, rows };
  };

  function renderAnswer(): void {
    const el = ctx.panel.answer;
    const { rows, best } = selectedRow();
    if (!winds.length) {
      if (data.failed.has('wind')) {
        el.style.borderTopColor = COLORS.over;
        fill(el, h('div', { class: 'k' }, 'Best departure'), h('div', { class: 'headline' }, 'Wind forecast unavailable'), h('p', null, 'Without wind there is no departure to recommend. Currents and tides below still load.'));
      } else {
        fill(el, h('div', { class: 'k' }, 'Best departure'), h('div', { class: 'skeleton', style: { height: '30px', margin: '4px 0' } }), h('div', { class: 'skeleton', style: { height: '36px' } }));
      }
      return;
    }
    const dayLabel = dayDateMonth(days[dayIdx]!);
    const r = rows[best];
    if (workable(r)) {
      el.style.borderTopColor = r!.verdict === 'go' ? COLORS.go : COLORS.marginal;
      const back = r!.etas[r!.etas.length - 1]!;
      const pending = data.curves.size === 0 && !data.failed.has('currents') ? ' (currents still loading)' : '';
      fill(
        el,
        h('div', { class: 'k' }, `Best departure · ${dayLabel}${r!.verdict === 'marginal' ? ' · near your limits' : ''}`),
        h('div', { class: 'headline' }, `Leave ${dayHm(r!.depart)} · back by ${hm(back)}`),
        h('p', null, explain(rows, best, route, trip.key, hm) + pending),
      );
      return;
    }
    // Nothing workable today: suggest the best other day.
    el.style.borderTopColor = COLORS.over;
    const others = days
      .map((_, i) => ({ i, rows: rowsByDay[i] ?? [] }))
      .filter((o) => o.i !== dayIdx)
      .map((o) => ({ ...o, b: bestRow(o.rows) }))
      .filter((o) => o.b >= 0 && workable(o.rows[o.b]))
      .sort((a, b) => a.rows[a.b]!.score - b.rows[b.b]!.score);
    const allPast = rows.length > 0 && rows.every((x) => x.past);
    const blocker = commonBlocker(rows);
    const why = allPast ? 'All departures between 06:00 and 15:00 have passed.' : blocker ? `Every departure 06:00–15:00 runs into limits; most often ${blocker}.` : 'No departure 06:00–15:00 stays within your limits.';
    const alt = others[0];
    fill(
      el,
      h('div', { class: 'k' }, `Best departure · ${dayLabel}`),
      h('div', { class: 'headline' }, allPast ? 'No departures left today' : `Nothing works ${dayDate(days[dayIdx]!)}`),
      h('p', null, why),
      alt
        ? h('p', null, 'Best other day: ', h('a', { href: '#', onClick: (e: Event) => { e.preventDefault(); dayIdx = alt.i; selected = null; renderAll(); ctx.scrubber.set(alt.rows[alt.b]!.depart); } }, `${dayHm(alt.rows[alt.b]!.depart)}, back by ${hm(alt.rows[alt.b]!.etas.at(-1)!)}`), ` (${alt.rows[alt.b]!.verdict === 'go' ? 'within limits' : 'near limits'}).`)
        : h('p', { class: 'muted' }, 'No other day in the next three works either.'),
    );
  }

  function cellText(c: Row['cells'][number], exposed: boolean): HTMLElement {
    const cond = c.cond;
    const cur = cond.along != null && Math.abs(cond.along) >= 0.05 ? `${cond.along > 0 ? '+' : '−'}${Math.abs(cond.along).toFixed(1)}` : cond.current != null ? `${tideWord(cond.current)[0]}${Math.abs(cond.current).toFixed(1)}` : '';
    return h(
      'div',
      { style: { lineHeight: '1.15' } },
      h('div', { style: { fontWeight: '700' } }, cond.wind == null ? '–' : `${Math.round(cond.wind)}/${num(cond.gust)}`),
      h('div', { style: { fontSize: '9px', opacity: '.85' } }, exposed && cond.sea != null ? `${cond.sea.toFixed(1)}′ ${cur}` : cur || ' '),
    );
  }

  function cellTitle(row: Row, i: number): string {
    const v = route.visits[i]!;
    const c = row.cells[i]!.cond;
    const parts = [
      `${v.name}${v.dir === 'back' ? ' (return)' : ''} at ${hm(row.etas[i]!)}`,
      `wind ${compass(c.windDir)} ${num(c.wind)} kt, gusts ${num(c.gust)} kt`,
    ];
    if (c.current != null) parts.push(`${tideWord(c.current)} ${Math.abs(c.current).toFixed(1)} kt${c.along != null ? (c.along >= 0 ? ' with you' : ' against you') : ''}`);
    if (c.sea != null) parts.push(`sea ${c.sea.toFixed(1)} ft`);
    parts.push(...row.cells[i]!.reasons);
    return parts.join('\n');
  }

  function renderMatrix(): void {
    const { rows, best, row: sel } = selectedRow();
    if (!winds.length) {
      fill(matrixBox, data.failed.has('wind') ? unavailable('Wind forecast') : h('div', { class: 'skeleton', style: { height: '260px' } }));
      return;
    }
    const head = h(
      'tr',
      null,
      h('th', { class: 'left', style: { width: '42px' } }, 'Leave'),
      route.visits.map((v) => h('th', { title: `${v.name}${v.dir === 'back' ? ' (return)' : ''}`, style: { fontSize: '9px', letterSpacing: '0', padding: '2px 0', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } }, v.dir === 'back' ? `↩${v.name}` : v.name)),
      h('th', { style: { fontSize: '9px', letterSpacing: '0', width: '38px' } }, 'Back'),
    );
    const body = rows.map((r, ri) => {
      const back = r.etas[r.etas.length - 1]!;
      const isSel = sel === r;
      return h(
        'tr',
        { class: isSel ? 'sel' : '', style: { opacity: r.past ? '0.38' : '1', cursor: 'pointer' }, onClick: () => { selected = r.depart; ctx.scrubber.set(r.depart); renderAll(); } },
        h('td', { class: `left mono t-${r.verdict === 'none' ? 'nogo' : r.verdict}`, style: { padding: '3px 2px', fontSize: '11px', whiteSpace: 'nowrap' } }, hm(r.depart), ri === best ? ' ★' : ''),
        r.cells.map((c, i) => h('td', { class: `cell v-${c.verdict}${isSel ? ' sel' : ''}`, title: cellTitle(r, i), style: { padding: '3px 1px', fontSize: '11px' } }, cellText(c, route.visits[i]!.exposed))),
        h('td', { class: `mono v-${r.daylight}`, title: r.daylightReason ?? 'back before sunset', style: { padding: '3px 1px', fontSize: '10px' } }, hm(back)),
      );
    });
    fill(
      matrixBox,
      h('div', { style: { overflowX: 'auto' } }, h('table', { class: 'matrix', style: { tableLayout: 'fixed', fontSize: '11px' } }, h('thead', null, head), h('tbody', null, body))),
      h(
        'div',
        { class: 'legend-row', style: { marginTop: '6px' } },
        h('span', null, h('i', { style: { background: COLORS.go } }), 'within'),
        h('span', null, h('i', { style: { background: COLORS.marginal } }), 'within 15% / chop'),
        h('span', null, h('i', { style: { background: COLORS.over } }), 'over'),
        h('span', null, h('i', { style: { background: COLORS.nogo } }), 'dark'),
      ),
      h('div', { class: 'note' }, 'Cell: wind/gust kt; current kt along your course (+ with you, − against; f/e = flood/ebb where the station has no direction); ′ = sea ft. ★ best. Tap a row to follow it.'),
    );
  }

  function renderStrip(): void {
    const { row } = selectedRow();
    if (!row) {
      fill(stripBox);
      return;
    }
    const { visitStation } = sampler();
    const back = row.etas[row.etas.length - 1]!;
    fill(
      stripBox,
      h('div', { class: 'k' }, `Along the trip · leave ${dayHm(row.depart)} → back ${hm(back)}`),
      strip(row.cells.map((c, i) => ({ verdict: c.verdict, title: cellTitle(row, i), text: route.visits[i]!.name.slice(0, 7) })), 18),
      h(
        'table',
        { class: 'tbl', style: { marginTop: '6px' } },
        h('thead', null, h('tr', null, h('th', null, 'Leg'), h('th', null, 'ETA'), h('th', null, 'Wind'), h('th', null, 'Current'), h('th', null, 'Sea'))),
        h(
          'tbody',
          null,
          row.cells.map((c, i) => {
            const v = route.visits[i]!;
            const st = visitStation[i];
            const cond = c.cond;
            return h(
              'tr',
              null,
              h('td', null, v.name, v.dir === 'back' ? h('span', { class: 'dim' }, ' ↩') : ''),
              h('td', { class: 'mono' }, hm(row.etas[i]!)),
              h('td', { class: 'mono' }, arrow(cond.windDir, 12), ` ${num(cond.wind)} g${num(cond.gust)}`),
              h(
                'td',
                { title: st ? `${st.name} (${st.id})` : 'no current station within 6 km' },
                cond.current == null ? h('span', { class: 'dim' }, st ? '…' : 'n/a') : `${tideWord(cond.current)} ${Math.abs(cond.current).toFixed(1)}${cond.along != null && Math.abs(cond.along) >= 0.3 ? (cond.along > 0 ? ' · with' : ' · against') : ''}`,
                c.chop ? h('span', { class: 't-marginal' }, ' · chop') : '',
              ),
              h('td', { class: 'mono' }, cond.sea != null ? `${cond.sea.toFixed(1)} ft` : h('span', { class: 'dim' }, '–')),
            );
          }),
        ),
      ),
      row.reasons.length ? h('div', { class: 'note' }, 'Limits: ', row.reasons.slice(0, 3).join('; '), '.') : null,
    );
  }

  function renderGates(): void {
    const d0 = days[dayIdx]!;
    const d1 = d0 + 86400_000;
    const ids = tripStations().map((s) => s.id);
    const order = [...GATE_STATIONS, ...ids.filter((id) => !GATE_STATIONS.includes(id))];
    const items = order.map((id) => {
      const st = STATIONS.find((s) => s.id === id)!;
      const ev = data.events.get(id);
      let body: HTMLElement | string;
      if (!ev) body = data.failed.has(`cur:${id}`) ? h('span', { class: 'dim' }, 'unavailable') : h('span', { class: 'skeleton', style: { display: 'inline-block', width: '180px', height: '14px' } });
      else {
        const today = ev.filter((e) => e.time >= d0 + 5 * 3600_000 && e.time < d1 - 2 * 3600_000);
        body = today.length
          ? h(
              'span',
              { class: 'row wrap', style: { gap: '4px 10px' } },
              today.map((e) =>
                h(
                  'span',
                  { class: 'mono small', style: { cursor: 'pointer' }, title: 'Show on the timeline', onClick: () => ctx.scrubber.set(e.time) },
                  h('b', { style: { color: e.type === 'flood' ? COLORS.water : e.type === 'ebb' ? COLORS.marginal : COLORS.muted } }, e.type === 'slack' ? 'slack' : e.type === 'flood' ? 'max flood' : 'max ebb'),
                  ` ${hm(e.time)}${e.type === 'slack' ? '' : ` ${Math.abs(e.speed).toFixed(1)} kt`}`,
                ),
              ),
            )
          : h('span', { class: 'dim' }, 'no events 05:00–22:00');
      }
      return h('tr', null, h('td', { style: { width: '30%' } }, st.name, GATE_STATIONS.includes(id) ? '' : h('span', { class: 'dim' }, ' (route)')), h('td', null, body));
    });
    const tideLine = data.tides
      ? data.tides.filter((t) => t.time >= d0 && t.time < d1).map((t) => `${t.type === 'H' ? 'High' : 'Low'} ${hm(t.time)} ${t.height.toFixed(1)} ft`).join(' · ')
      : null;
    fill(
      gatesBox,
      h('table', { class: 'tbl' }, h('tbody', null, items)),
      h('div', { class: 'note' }, `Tides at ${TIDE_STATION.name} (MLLW): `, tideLine ?? (data.failed.has('tides') ? 'unavailable' : '…')),
    );
  }

  function renderCharts(): void {
    const t = ctx.scrubber.value;
    const d0 = days[dayIdx]!;
    const start = d0 + 4 * 3600_000;
    const end = d0 + 22 * 3600_000;
    const key = trip.stops[trip.key]!;
    const w = winds[trip.key];
    const keySt = stationFor(key)?.st;
    const curve = keySt ? data.curves.get(keySt.id) : undefined;
    const sun = sunTimes(d0);
    const { row } = selectedRow();
    const bands = row ? [{ from: row.depart, to: row.etas[row.etas.length - 1]!, color: COLORS.water }] : [];
    const parts: Array<HTMLElement | SVGElement> = [];
    parts.push(h('div', { class: 'k' }, `Wind at ${key.name} · ${dayDate(d0)}`));
    if (w) {
      const idx = w.times.map((x, i) => (x >= start && x <= end ? i : -1)).filter((i) => i >= 0);
      parts.push(
        timeChart({
          times: idx.map((i) => w.times[i]!),
          series: [
            { values: idx.map((i) => w.gust[i] ?? null), color: COLORS.marginal, label: 'gust', width: 1.2, dash: '3 2' },
            { values: idx.map((i) => w.speed[i] ?? null), color: COLORS.wind, label: 'wind', area: true },
          ],
          arrows: idx.map((i) => w.dir[i] ?? null),
          thresholds: [
            { y: limits.windKt, label: `wind ${limits.windKt}`, color: COLORS.over },
            { y: limits.gustKt, label: `gust ${limits.gustKt}`, color: COLORS.marginal },
          ],
          bands,
          yUnit: 'kt',
          yMin: 0,
          height: 120,
          cursor: t,
          onPick: (tt) => ctx.scrubber.set(tt),
          ariaLabel: `Wind and gusts at ${key.name}`,
        }),
      );
      parts.push(h('div', { class: 'legend-row' }, h('span', null, h('i', { style: { background: COLORS.wind } }), 'wind'), h('span', null, h('i', { style: { background: COLORS.marginal } }), 'gust'), h('span', null, h('i', { style: { background: COLORS.water, opacity: '.4' } }), 'selected trip'), sun.sunset ? h('span', null, `sunset ${hm(sun.sunset)}`) : null));
    } else parts.push(data.failed.has('wind') ? unavailable('Wind') : h('div', { class: 'skeleton', style: { height: '120px' } }));
    parts.push(h('div', { class: 'k' }, `Current at ${keySt?.name ?? key.name} (+ flood, − ebb)`));
    if (curve) {
      const pts = curve.points.filter((p) => p.time >= start && p.time <= end);
      parts.push(
        timeChart({
          times: pts.map((p) => p.time),
          series: [{ values: pts.map((p) => p.speed), color: COLORS.water, area: true }],
          thresholds: [{ y: 0, label: 'slack', color: COLORS.dim }],
          bands,
          yUnit: 'kt',
          height: 100,
          cursor: t,
          onPick: (tt) => ctx.scrubber.set(tt),
          ariaLabel: `Tidal current at ${keySt?.name}`,
        }),
      );
    } else if (!keySt) parts.push(h('div', { class: 'note' }, 'No current station within 6 km of this point.'));
    else parts.push(data.failed.has(`cur:${keySt.id}`) ? unavailable('Current prediction') : h('div', { class: 'skeleton', style: { height: '100px' } }));
    fill(chartBox, ...parts);
  }

  function renderRaw(): void {
    const w0 = winds[0];
    const stations = tripStations();
    const exposed = trip.stops.find((s) => s.exposed);
    fill(
      ctx.panel.raw,
      h('div', { class: 'k' }, 'Wind'),
      h(
        'p',
        { class: 'note' },
        'Open-Meteo forecast at each stop (one request per model for all stops). HRRR 3 km (gfs_hrrr) is used where it has data',
        w0?.hrrrUntil ? `, through ${dayHm(w0.hrrrUntil)}` : data.failed.has('hrrr') ? ' (HRRR request failed)' : '',
        '; the Open-Meteo best_match blend fills in after that',
        data.failed.has('blend') ? ' (blend request failed)' : '',
        '. Values are 10 m wind and gusts in kt, interpolated to each ETA.',
      ),
      h('div', { class: 'k' }, 'Sea'),
      h(
        'p',
        { class: 'note' },
        exposed
          ? `Open-Meteo Marine (default wave-model blend) at ${exposed.name} ${exposed.lat.toFixed(3)}, ${exposed.lon.toFixed(3)}: significant wave height, swell height/period/direction. Sea limit applies only at exposed legs.${data.failed.has('marine') ? ' Request failed.' : ''}`
          : 'This trip has no open-water leg; sea state is not used.',
      ),
      exposed && data.marine ? marineNow() : null,
      h('div', { class: 'k' }, 'Tidal currents · NOAA CO-OPS predictions'),
      h(
        'table',
        { class: 'tbl' },
        h('tbody', null, stations.map((s) => {
          const usedBy = route.visits.filter((v, i) => i === route.visits.findIndex((x) => x.stop === v.stop)).filter((v) => stationFor(v)?.st.id === s.id);
          return h(
            'tr',
            null,
            h('td', null, h('a', { href: currentsPage(s), target: '_blank', rel: 'noopener' }, s.id), ` bin ${s.bin}`),
            h('td', null, s.name, usedBy.length ? h('div', { class: 'dim small' }, 'for ', usedBy.map((v) => `${v.name} (${num(stationFor(v)!.km, 1)} km)`).join(', ')) : null),
          );
        })),
      ),
      h('p', { class: 'note' }, 'Each leg uses the nearest current station within 6 km; ETAs add the current component along each segment to your boat speed.'),
      h('div', { class: 'k' }, 'Tides'),
      h('p', { class: 'note' }, h('a', { href: tidePage(TIDE_STATION.id), target: '_blank', rel: 'noopener' }, `${TIDE_STATION.id} ${TIDE_STATION.name}`), ', high/low predictions, ft above MLLW.'),
      h('div', { class: 'k' }, 'Route'),
      h('p', { class: 'note' }, `Waypoints: ${trip.stops.map((s) => `${s.name} ${s.lat.toFixed(3)}, ${s.lon.toFixed(3)}`).join(' · ')}. Distances are straight lines between waypoints and shape points, ${num(route.totalNm, 1)} nm in all. Daylight: sunrise/sunset from Open-Meteo; back within 30 min after sunset is marginal, later is no-go.`),
    );
  }

  function marineNow(): HTMLElement {
    const m = data.marine!;
    const t = ctx.scrubber.value;
    const v = (k: string) => interp(m.times, m.values[k] ?? [], t);
    return h('p', { class: 'note mono' }, `At ${dayHm(t)}: waves ${num(v('wave_height'), 1)} ft @ ${num(v('wave_period'))} s from ${compass(v('wave_direction'))}; swell ${num(v('swell_wave_height'), 1)} ft @ ${num(v('swell_wave_period'))} s from ${compass(v('swell_wave_direction'))}`);
  }

  // ---------- map ----------
  const routeFC = () => ({
    type: 'FeatureCollection' as const,
    features: [
      {
        type: 'Feature' as const,
        properties: {},
        geometry: { type: 'LineString' as const, coordinates: route.segments.slice(0, trip.outAndBack ? trip.stops.length - 1 : undefined).flatMap((s, i) => s.path.slice(i === 0 ? 0 : 1).map((p) => [p.lon, p.lat])) },
      },
    ],
  });
  ctx.layers.addSource('water-route', { type: 'geojson', data: routeFC() });
  ctx.layers.addLayer({ id: 'water-route-casing', type: 'line', source: 'water-route', paint: { 'line-color': '#0b1019', 'line-width': 6, 'line-opacity': 0.7 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
  ctx.layers.addLayer({ id: 'water-route-line', type: 'line', source: 'water-route', paint: { 'line-color': COLORS.water, 'line-width': 3, 'line-dasharray': [2, 1] }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
  let routeOn = true;
  let stationsOn = true;
  ctx.chips.add('water-route', 'Route', true, (on) => {
    routeOn = on;
    ctx.layers.setVisible('water-route-line', on);
    ctx.layers.setVisible('water-route-casing', on);
    for (const m of legMarkers) m.marker.getElement().style.display = on ? '' : 'none';
  });
  ctx.chips.add('water-stations', 'Current stations', true, (on) => {
    stationsOn = on;
    for (const m of stationMarkers) m.marker.getElement().style.display = on ? '' : 'none';
  });

  let legMarkers: Array<{ marker: maplibregl.Marker; body: HTMLElement; stop: number }> = [];
  let stationMarkers: Array<{ marker: maplibregl.Marker; body: HTMLElement; st: CurrentStation }> = [];

  function drawRoute(): void {
    const src = ctx.map.getSource('water-route') as maplibregl.GeoJSONSource | undefined;
    src?.setData(routeFC() as never);
    for (const m of [...legMarkers, ...stationMarkers]) ctx.layers.removeMarker(m.marker);
    legMarkers = trip.stops.map((s, i) => {
      const body = h('b');
      const el = h('div', { class: 'mk', title: s.name }, h('span', { class: 'dot', style: { background: COLORS.water } }), s.name, body);
      if (!routeOn) el.style.display = 'none';
      return { marker: ctx.layers.marker([s.lon, s.lat], el, { anchor: 'left' }), body, stop: i };
    });
    stationMarkers = tripStations().map((st) => {
      const body = h('span', { class: 'mono' });
      const el = h('div', { class: 'mk', title: `${st.name} (${st.id}) current prediction`, style: { fontSize: '10px', opacity: '.9' } }, h('span', { class: 'dot', style: { background: COLORS.muted, width: '8px', height: '8px' } }), body);
      el.addEventListener('click', () => window.open(currentsPage(st), '_blank', 'noopener'));
      if (!stationsOn) el.style.display = 'none';
      return { marker: ctx.layers.marker([st.lon, st.lat], el, { anchor: 'right' }), body, st };
    });
    const pts = route.segments.flatMap((s) => s.path.map((p) => [p.lon, p.lat] as [number, number]));
    ctx.layers.fit(pts, { maxZoom: 13, padding: 60 });
    updateMarkers();
  }

  function updateMarkers(): void {
    const t = ctx.scrubber.value;
    for (const m of legMarkers) {
      const w = winds[m.stop];
      const st = stationFor(trip.stops[m.stop]!)?.st;
      const cur = currentAt(st, t);
      const ws = w ? interp(w.times, w.speed, t) : null;
      const g = w ? interp(w.times, w.gust, t) : null;
      const d = w ? interpDir(w.times, w.dir, t) : null;
      const v: Verdict = ws == null ? 'none' : ws > limits.windKt || (g ?? 0) > limits.gustKt ? 'over' : ws > limits.windKt * 0.85 || (g ?? 0) > limits.gustKt * 0.85 ? 'marginal' : 'go';
      (m.marker.getElement().querySelector('.dot') as HTMLElement).style.background = verdictColor(v);
      fill(m.body, ws == null ? '' : `${compass(d)} ${Math.round(ws)}g${num(g)}`, cur == null ? '' : ` · ${tideWord(cur)[0]}${Math.abs(cur).toFixed(1)}`);
    }
    for (const m of stationMarkers) {
      const cur = currentAt(m.st, t);
      fill(m.body, m.st.name.split(/[,(]/)[0]!.trim(), cur == null ? '' : ` ${tideWord(cur)} ${Math.abs(cur).toFixed(1)}`);
    }
  }

  // ---------- render orchestration ----------
  function renderAll(): void {
    ctx.panel.setTitle('Departure Planner', trip.name);
    renderTripInfo();
    renderDayChips();
    renderAnswer();
    renderMatrix();
    renderStrip();
    renderGates();
    renderCharts();
    renderRaw();
    updateMarkers();
  }

  ctx.scrubber.onChange(() => {
    renderCharts();
    updateMarkers();
  });

  // ---------- fetching ----------
  const track = async <T>(label: string, failKey: string, fn: () => Promise<T>, metaOf: (r: T) => FetchMeta | FetchMeta[]): Promise<T | null> => {
    const done = ctx.loads.start(label);
    try {
      const r = await fn();
      const m = metaOf(r);
      data.failed.delete(failKey);
      done(m);
      return r;
    } catch (e) {
      if (ctx.signal.aborted) return null;
      data.failed.add(failKey);
      ctx.loads.fail(label, e);
      return null;
    }
  };

  function fetchTrip(): void {
    const my = ++gen;
    const points = trip.stops.map((s) => ({ lat: s.lat, lon: s.lon }));
    data.hrrr = null;
    data.blend = null;
    data.marine = null;
    const stale = () => my !== gen || ctx.signal.aborted;
    const settle = () => {
      if (stale()) return;
      if (data.failed.has('hrrr') && data.failed.has('blend')) data.failed.add('wind');
      else data.failed.delete('wind');
      recompute();
    };
    void track('HRRR wind', 'hrrr', () => forecastMulti({ points, hourly: WIND_VARS, forecastDays: 4, model: 'gfs_hrrr', signal: ctx.signal }), (r) => r[0]!.hourly.meta).then((r) => {
      if (!stale() && r) data.hrrr = r;
      settle();
    });
    void track('Blend wind + sun', 'blend', () => forecastMulti({ points, hourly: WIND_VARS, daily: ['sunrise', 'sunset'], forecastDays: 4, model: 'best_match', signal: ctx.signal }), (r) => r[0]!.hourly.meta).then((r) => {
      if (!stale() && r) data.blend = r;
      settle();
    });
    const exposed = trip.stops.find((s) => s.exposed);
    if (exposed) {
      void track('Marine waves', 'marine', () => marine({ lat: exposed.lat, lon: exposed.lon, hourly: MARINE_VARS, forecastDays: 4, signal: ctx.signal }), (r) => r.meta).then((r) => {
        if (!stale() && r) data.marine = r;
        settle();
      });
    }
    // Currents for any station not yet loaded.
    for (const st of tripStations()) {
      if (data.curves.has(st.id) || data.failed.has(`cur:${st.id}`)) continue;
      const begin = days[0]!;
      void track(
        `Currents ${st.id}`,
        `cur:${st.id}`,
        () => Promise.all([currentCurve({ station: st.id, bin: st.bin, begin, hours: 96, signal: ctx.signal }), currentEvents({ station: st.id, bin: st.bin, begin, hours: 96, signal: ctx.signal })]),
        ([c, e]) => [c.meta, e.meta],
      ).then((r) => {
        if (ctx.signal.aborted) return;
        if (r) {
          const [c, e] = r;
          data.curves.set(st.id, { points: c.points, floodDir: c.floodDir ?? null, ebbDir: c.ebbDir ?? null });
          data.events.set(st.id, e.events);
        }
        if (data.failed.size && [...data.curves.keys()].length === 0 && tripStations().every((s) => data.failed.has(`cur:${s.id}`))) data.failed.add('currents');
        recompute();
      });
    }
  }

  // Tides once.
  void track('Tides 9414290', 'tides', () => tideHiLo({ station: TIDE_STATION.id, begin: days[0]!, hours: 96, signal: ctx.signal }), (r) => r.meta).then((r) => {
    if (ctx.signal.aborted) return;
    if (r) data.tides = r.events;
    renderGates();
  });

  drawRoute();
  fetchTrip();
  recompute();
}

export const water: Workspace = {
  id: 'water',
  name: 'Water · Sail & Boat',
  short: 'Water',
  color: '#38BDF8',
  icon: ICONS.water,
  question: 'When should I leave, and what will it be like out there when I get there?',
  mount,
};
