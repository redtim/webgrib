/**
 * Trail · Hike, Ride, Camp — the Ride Window.
 *
 * Pick a route and activity; for every start time 06:00–15:00 on a day the
 * workspace walks the route at your pace and takes the forecast at each
 * waypoint for the hour you get there. Verdicts (rules.ts) pick the best
 * start. A wetness estimate for seven Bay Area trail areas comes from 72 h of
 * rain and a simple drying model.
 */

import type maplibregl from 'maplibre-gl';
import type { Workspace, WorkspaceContext } from '../../app/workspace.js';
import { ICONS, h, fill } from '../../app/dom.js';
import { COLORS, verdictColor, type Verdict } from '../../app/charts.js';
import { hm, dayDate, dayHm, duration, inches, startOfDay } from '../../app/format.js';
import { load, save } from '../../app/store.js';
import { radarTileUrl } from '../../data/hazards.js';
import type { ForecastResult } from '../../data/openMeteo.js';
import { ROUTES, ACTIVITIES, AREAS, type ActivityId, type RouteDef } from './routes.js';
import {
  buildStops, routeStats, stopMinutes, evaluateStart, startTimes, pickBest, advise, issuesAt, worstVerdict,
  wetnessSummary, WET, LIMITS, type StartEval, type WetSummary, type RouteStop,
} from './rules.js';
import { routeForecast, areaForecast, airQuality, makeSampler, makeSunFor, ROUTE_HOURLY, AREA_HOURLY, type AqSeries } from './data.js';
import { routeChart } from './chart.js';

const START_HOURS = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

interface Prefs {
  route: string;
  activity: ActivityId;
  pace: Partial<Record<ActivityId, number>>;
}

const DEFAULT_PREFS: Prefs = { route: ROUTES[0]!.id, activity: 'mtb', pace: {} };

const wetColor = (st: WetSummary['state']) => (st === 'Dry' ? COLORS.go : st === 'Tacky' ? COLORS.marginal : COLORS.over);
const VERDICT_WORD: Record<Verdict, string> = { go: 'Go', marginal: 'Marginal', over: 'No-go', nogo: 'No-go', none: 'No data' };

function mount(ctx: WorkspaceContext): () => void {
  const prefs: Prefs = { ...DEFAULT_PREFS, ...load<Partial<Prefs>>('trail:prefs', {}) };
  if (!ROUTES.some((r) => r.id === prefs.route)) prefs.route = ROUTES[0]!.id;
  if (!ACTIVITIES.some((a) => a.id === prefs.activity)) prefs.activity = 'mtb';
  const persist = () => save('trail:prefs', prefs);

  const now = Date.now();
  const days = [0, 1, 2].map((k) => {
    const d = new Date(startOfDay(now));
    d.setDate(d.getDate() + k);
    return d.getTime();
  });

  const st = {
    route: ROUTES.find((r) => r.id === prefs.route)!,
    stops: [] as RouteStop[],
    fc: null as ForecastResult[] | null,
    fcError: false,
    aq: null as AqSeries[] | null,
    aqState: 'loading' as 'loading' | 'ok' | 'fail',
    areas: null as WetSummary[] | null,
    areaTimes: [] as number[],
    areaError: false,
    evals: [] as StartEval[][],
    day: 0,
    startIdx: -1,
    token: 0,
    wetOn: true,
  };

  const activity = () => ACTIVITIES.find((a) => a.id === prefs.activity)!;
  const pace = () => prefs.pace[prefs.activity] ?? activity().paceMph;

  // ------------------------------------------------------------- map layers
  ctx.layers.addSource('trail-radar', { type: 'raster', tiles: [radarTileUrl()], tileSize: 256, attribution: 'NEXRAD via IEM' });
  ctx.layers.addLayer({ id: 'trail-radar', type: 'raster', source: 'trail-radar', paint: { 'raster-opacity': 0.7 } });
  ctx.chips.add('trail-radar', 'Radar', true, (on) => ctx.layers.setVisible('trail-radar', on));
  ctx.chips.add('trail-wet', 'Wetness', true, (on) => {
    st.wetOn = on;
    for (const m of areaMarkers) m.getElement().style.display = on ? '' : 'none';
  });
  ctx.layers.addSource('trail-route', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  ctx.layers.addLayer({ id: 'trail-route-casing', type: 'line', source: 'trail-route', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#0b1019', 'line-width': 7, 'line-opacity': 0.8 } });
  ctx.layers.addLayer({ id: 'trail-route', type: 'line', source: 'trail-route', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': COLORS.trail, 'line-width': 3.5 } });

  let wpMarkers: Array<{ m: maplibregl.Marker; el: HTMLElement; pi: number }> = [];
  let areaMarkers: maplibregl.Marker[] = [];

  function drawRoute(r: RouteDef): void {
    const coords = st.stops.map((s) => [s.lon, s.lat] as [number, number]);
    (ctx.map.getSource('trail-route') as maplibregl.GeoJSONSource | undefined)?.setData({
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates: coords },
    });
    for (const w of wpMarkers) ctx.layers.removeMarker(w.m);
    wpMarkers = r.waypoints.map((w, pi) => {
      const el = h('div', { class: 'mk' });
      const m = ctx.layers.marker([w.lon, w.lat], el);
      return { m, el, pi };
    });
    updateWaypointMarkers();
    ctx.layers.fit(coords, { maxZoom: 13, padding: 60 });
  }

  function updateWaypointMarkers(): void {
    const t = ctx.scrubber.value;
    const sample = st.fc ? makeSampler(st.fc, st.aq) : null;
    const sunFor = makeSunFor(st.fc?.[0]);
    for (const w of wpMarkers) {
      const wp = st.route.waypoints[w.pi]!;
      const c = sample?.(w.pi, t) ?? null;
      const v: Verdict = c ? worstVerdict(issuesAt(c, t, wp.name, !!wp.exposed, sunFor(t))) : 'none';
      fill(
        w.el,
        h('span', { class: 'dot', style: { background: verdictColor(v) } }),
        wp.name + (wp.exposed ? ' ▲' : ''),
        c ? h('b', null, `${Math.round(c.tempF!)}° · G${c.gustMph == null ? '–' : Math.round(c.gustMph)}`) : null,
      );
      w.el.title = c ? `${wp.name} at ${dayHm(t)}: ${Math.round(c.tempF!)}°F, gusts ${Math.round(c.gustMph ?? 0)} mph, ${Math.round(c.pop ?? 0)}% rain` : wp.name;
    }
  }

  function drawAreas(): void {
    for (const m of areaMarkers) ctx.layers.removeMarker(m);
    areaMarkers = [];
    if (!st.areas) return;
    AREAS.forEach((a, i) => {
      const w = st.areas![i];
      if (!w) return;
      const el = h('div', { class: 'mk', title: `${a.name}: ${w.state}, ${inches(w.rain72)} in 72 h` }, h('span', { class: 'dot', style: { background: wetColor(w.state) } }), a.name, h('b', null, w.state));
      if (!st.wetOn) el.style.display = 'none';
      areaMarkers.push(ctx.layers.marker([a.lon, a.lat], el));
    });
  }

  // ------------------------------------------------------------- scrubber
  ctx.scrubber.configure({ start: days[0]!, end: days[2]! + 23 * 3600_000, stepMs: 3600_000, value: Math.max(days[0]!, Math.floor(now / 3600_000) * 3600_000) });
  const offScrub = ctx.scrubber.onChange(() => {
    updateWaypointMarkers();
    renderChart();
  });

  // ------------------------------------------------------------- panel skeleton
  const controlsBox = h('div', { class: 'col' });
  const startsBox = h('div', { class: 'col' });
  ctx.panel.controls.append(controlsBox, startsBox);
  const issuesBox = h('div');
  const chartBox = h('div');
  const statsBox = h('div');
  const wetBox = h('div');
  ctx.panel.why.append(issuesBox, chartBox, statsBox, wetBox);
  const rawBox = h('div');
  ctx.panel.raw.append(rawBox);

  function renderControls(): void {
    const stats = routeStats(st.stops);
    const mins = stopMinutes(st.stops, activity(), pace());
    const exposed = st.route.waypoints.filter((w) => w.exposed).map((w) => w.name);
    const sel = h(
      'select',
      {
        'aria-label': 'Route',
        style: { width: '100%' },
        onChange: (e: Event) => {
          prefs.route = (e.target as HTMLSelectElement).value;
          persist();
          loadRoute();
        },
      },
      ROUTES.map((r) => h('option', { value: r.id, selected: r.id === st.route.id }, r.name)),
    );
    const paceInput = h('input', {
      type: 'number',
      min: 0.5,
      max: 25,
      step: 0.1,
      value: pace().toFixed(1),
      onChange: (e: Event) => {
        const v = Number((e.target as HTMLInputElement).value);
        if (!Number.isFinite(v) || v < 0.5 || v > 25) return;
        prefs.pace[prefs.activity] = v;
        persist();
        recompute();
      },
    });
    fill(
      controlsBox,
      sel,
      h(
        'div',
        { class: 'row wrap' },
        ACTIVITIES.map((a) =>
          h('button', {
            class: 'chip',
            'aria-pressed': String(a.id === prefs.activity),
            onClick: () => {
              prefs.activity = a.id;
              persist();
              recompute();
            },
          }, a.label),
        ),
        h('span', { class: 'sp' }),
        h('label', { class: 'field' }, 'Pace on flat, mph', paceInput),
      ),
      h(
        'div',
        { class: 'note' },
        `${stats.miles.toFixed(1)} mi · ${Math.round(stats.gainFt).toLocaleString('en-US')} ft climb · ~${duration(mins[mins.length - 1]!)} ${activity().label}`,
        exposed.length ? ` · exposed: ${exposed.join(', ')}` : '',
      ),
    );
  }

  function renderStarts(): void {
    const dayChips = h(
      'div',
      { class: 'row wrap' },
      days.map((d, i) => {
        const ev = st.evals[i];
        const bi = ev ? pickBest(ev) : -1;
        const v: Verdict = bi >= 0 ? ev![bi]!.verdict : 'none';
        return h(
          'button',
          {
            class: 'chip',
            'aria-pressed': String(i === st.day),
            onClick: () => {
              st.day = i;
              st.startIdx = -1;
              renderAll(true);
            },
          },
          h('span', { style: { width: '8px', height: '8px', borderRadius: '50%', background: verdictColor(v), display: 'inline-block' } }),
          i === 0 ? `Today ${dayDate(d).split(' ')[1]}` : dayDate(d),
        );
      }),
    );
    const ev = st.evals[st.day];
    if (!ev) {
      fill(startsBox, dayChips, h('div', { class: 'skeleton', style: { height: '34px' } }));
      return;
    }
    const best = pickBest(ev);
    const sel = selected();
    const chips = h(
      'div',
      { class: 'row wrap', style: { gap: '4px' } },
      ev.map((e, i) =>
        h(
          'button',
          {
            class: 'chip',
            'aria-pressed': String(i === st.startIdx || (st.startIdx < 0 && i === best)),
            disabled: e.past,
            title: `${hm(e.start)}: ${e.past ? 'already past' : e.label}`,
            style: { opacity: e.past ? '0.35' : '1', padding: '0 8px' },
            onClick: () => {
              st.startIdx = i;
              ctx.scrubber.set(e.start);
              renderAll(false);
            },
          },
          h('span', { style: { width: '8px', height: '8px', borderRadius: '50%', background: e.past ? '#243044' : verdictColor(e.verdict), display: 'inline-block' } }),
          hm(e.start).replace(':00', ''),
          i === best ? '★' : '',
        ),
      ),
    );
    fill(
      startsBox,
      dayChips,
      h('div', { class: 'k', style: { margin: '4px 0 0' } }, 'Start at'),
      chips,
      sel ? h('div', { class: 'small' }, h('span', { class: `pill v-${sel.verdict}` }, sel.past ? 'Past' : sel.label), ` ${hm(sel.start)} → ${hm(sel.end)}`) : null,
    );
  }

  function selected(): StartEval | null {
    const ev = st.evals[st.day];
    if (!ev) return null;
    const i = st.startIdx >= 0 ? st.startIdx : pickBest(ev);
    return i >= 0 ? ev[i]! : null;
  }

  function routeWet(): WetSummary | null {
    const i = AREAS.findIndex((a) => a.id === st.route.areaId);
    return i >= 0 ? (st.areas?.[i] ?? null) : null;
  }

  function renderAnswer(): void {
    const a = ctx.panel.answer;
    if (st.fcError && !st.fc) {
      a.style.borderTopColor = COLORS.nogo;
      fill(a, h('div', { class: 'k' }, 'Ride window'), h('div', { class: 'headline' }, 'Forecast unavailable'), h('p', null, 'The route forecast did not load. Trail wetness below still works.'));
      return;
    }
    if (!st.fc) {
      fill(a, h('div', { class: 'skeleton', style: { height: '80px' } }));
      return;
    }
    const adv = advise(st.evals, st.day);
    a.style.borderTopColor = adv.verdict === 'go' ? COLORS.go : adv.verdict === 'marginal' ? COLORS.marginal : adv.verdict === 'none' ? COLORS.nogo : COLORS.over;
    const wet = routeWet();
    const wetLine = wet
      ? `Trail (${AREAS.find((x) => x.id === st.route.areaId)!.name}): ${wet.state.toLowerCase()} — ${inches(wet.rain72)} in the last 72 h${wet.dryBy ? `, dry by ~${dayHm(wet.dryBy)}` : wet.wetThrough ? ', wet through the forecast' : ''}.`
      : null;
    fill(
      a,
      h('div', { class: 'k' }, `Ride window · ${dayDate(days[st.day]!)} · ${VERDICT_WORD[adv.verdict]}`),
      h('div', { class: 'headline' }, adv.headline),
      h('p', null, adv.reason),
      wetLine ? h('p', { class: 'small' }, wetLine) : null,
      adv.betterDay >= 0
        ? h('button', { class: 'btn small', style: { marginTop: '8px' }, onClick: () => { st.day = adv.betterDay; st.startIdx = -1; renderAll(true); } }, `Show ${dayDate(days[adv.betterDay]!)}`)
        : null,
    );
  }

  function renderIssues(): void {
    const sel = selected();
    if (!sel) {
      fill(issuesBox, st.fc ? null : h('div', { class: 'skeleton', style: { height: '40px' } }));
      return;
    }
    const seen = new Set<string>();
    const list = sel.issues.filter((i) => {
      const key = `${i.code}|${i.where}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 5);
    fill(
      issuesBox,
      h('div', { class: 'k' }, `Start ${dayHm(sel.start)} — ${sel.label}`),
      list.length
        ? h('table', { class: 'tbl' }, list.map((i) =>
            h('tr', null,
              h('td', { class: 'mono' }, hm(i.t)),
              h('td', null, i.where + (i.exposed ? ' ▲' : '')),
              h('td', null, h('span', { class: `pill v-${i.verdict}` }, i.label), ' ', h('span', { class: 'muted' }, i.detail)),
            )))
        : h('div', { class: 'note' }, 'Nothing flagged along the route for this start.'),
      sel.incomplete ? h('div', { class: 'note' }, 'Part of this ride runs past the end of the forecast.') : null,
    );
  }

  function renderChart(): void {
    const sel = selected();
    if (!sel) {
      fill(chartBox, st.fc ? null : h('div', { class: 'skeleton', style: { height: '170px' } }));
      return;
    }
    fill(
      chartBox,
      h('div', { class: 'k' }, `Along the route at ${pace().toFixed(1)} mph`),
      routeChart({ samples: sel.samples, stops: st.stops, cursor: ctx.scrubber.value, onPick: (t) => ctx.scrubber.set(Math.round(t / 3600_000) * 3600_000) }),
    );
  }

  function renderStats(): void {
    const sel = selected();
    if (!sel) {
      fill(statsBox);
      return;
    }
    const sunFor = makeSunFor(st.fc?.[0]);
    const sun = sunFor(sel.start);
    const cs = sel.samples.filter((p) => p.c);
    const lightning = sel.issues.find((i) => i.code === 'lightning');
    const maxCape = Math.max(0, ...cs.map((p) => p.c!.cape ?? 0));
    const aqis = cs.map((p) => p.c!.aqi).filter((v): v is number => v != null);
    const ridge = cs.filter((p) => p.exposed && p.c!.gustMph != null);
    const top = ridge.reduce<(typeof ridge)[number] | null>((b, p) => (!b || p.c!.gustMph! > b.c!.gustMph! ? p : b), null);
    const temps = cs.map((p) => p.c!.tempF!).filter((v) => v != null);
    const pops = cs.map((p) => p.c!.pop ?? 0);
    const stat = (value: string, label: string, color?: string) => h('div', { class: 'stat' }, h('b', { style: color ? { color } : null }, value), h('span', null, label));
    fill(
      statsBox,
      h('div', { class: 'k' }, 'On the route'),
      h(
        'div',
        { class: 'stat-grid' },
        stat(lightning ? 'Risk' : 'None', lightning ? `Lightning · ${lightning.detail}` : `Lightning · max CAPE ${Math.round(maxCape)} J/kg`, lightning ? COLORS.over : undefined),
        stat(
          aqis.length ? `AQI ${Math.round(Math.max(...aqis))}` : '–',
          st.aqState === 'loading' ? 'Air quality loading…' : st.aqState === 'fail' ? 'Air quality unavailable' : 'Air quality (max, US AQI)',
          aqis.length && Math.max(...aqis) > LIMITS.aqiMarginal ? COLORS.marginal : undefined,
        ),
        stat(sun ? `${hm(sun.rise)} / ${hm(sun.set)}` : '–', 'Sunrise / sunset'),
        stat(top ? `${Math.round(top.c!.gustMph!)} mph` : '–', top ? `Max ridge gust · ${st.stops[top.stop]!.name} ${hm(top.t)}` : 'Max ridge gust', top && top.c!.gustMph! >= LIMITS.gustMarginal ? COLORS.marginal : undefined),
        stat(temps.length ? `${Math.round(Math.min(...temps))}–${Math.round(Math.max(...temps))}°` : '–', 'Temperature on route'),
        stat(`${Math.round(Math.max(0, ...pops))}%`, 'Max rain chance'),
      ),
    );
  }

  function renderWetness(): void {
    if (st.areaError && !st.areas) {
      fill(wetBox, h('div', { class: 'k' }, 'Trail wetness'), h('div', { class: 'note' }, 'Trail wetness unavailable: the area forecast did not load.'));
      return;
    }
    if (!st.areas) {
      fill(wetBox, h('div', { class: 'k' }, 'Trail wetness'), h('div', { class: 'skeleton', style: { height: '120px' } }));
      return;
    }
    fill(
      wetBox,
      h('div', { class: 'k' }, 'Trail wetness (estimate)'),
      h(
        'table',
        { class: 'tbl' },
        h('tr', null, h('th', null, 'Area'), h('th', null, '72 h rain'), h('th', null, 'State'), h('th', null, 'Outlook')),
        AREAS.map((a, i) => {
          const w = st.areas![i]!;
          const outlook = w.state === 'Dry'
            ? (w.nextRain ? `rain ~${dayHm(w.nextRain)}` : 'dry')
            : w.dryBy ? `dry by ~${dayHm(w.dryBy)}` : 'wet through forecast';
          return h(
            'tr',
            { class: a.id === st.route.areaId ? 'sel' : null },
            h('td', null, a.name),
            h('td', { class: 'mono' }, inches(w.rain72)),
            h('td', null, h('span', { class: 'pill', style: { background: wetColor(w.state), color: '#0b1019' } }, w.state)),
            h('td', { class: 'small' }, outlook, w.rainAhead >= 0.01 ? h('span', { class: 'muted' }, ` · ${inches(w.rainAhead)} ahead`) : null),
          );
        }),
      ),
      h('div', { class: 'note' }, 'From rain, sun, wind and warmth only (see Raw). No soil, shade or drainage detail; check the park for closures.'),
    );
  }

  function renderRaw(): void {
    const fcMeta = st.fc?.[0]?.hourly.meta;
    fill(
      rawBox,
      h('div', { class: 'k' }, 'Sources'),
      h(
        'ul',
        { class: 'note', style: { paddingLeft: '16px', margin: 0 } },
        h('li', null, `Route: Open-Meteo forecast, best_match blend (HRRR/NBM/GFS over the US), hourly ${ROUTE_HOURLY.join(', ')}; daily sunrise, sunset. Temperatures downscaled to each waypoint's elevation.`),
        h('li', null, 'Air quality: Open-Meteo air-quality API (CAMS), hourly US AQI at each waypoint.'),
        h('li', null, `Wetness: Open-Meteo forecast for ${AREAS.length} trail areas, hourly ${AREA_HOURLY.join(', ')}, 3 days back + 3 ahead.`),
        h('li', null, 'Radar: NEXRAD base reflectivity mosaic tiles from the Iowa Environmental Mesonet.'),
        fcMeta ? h('li', null, h('a', { href: fcMeta.url, target: '_blank', rel: 'noopener' }, 'Route forecast request (JSON)')) : null,
      ),
      h('div', { class: 'k' }, 'Timing'),
      h('p', { class: 'note' }, `Leg time = trail miles ÷ pace + ${activity().minPer1000ft} min per 1,000 ft climbed (${activity().label}). Trail miles = straight-line legs × ${st.route.trailFactor} for switchbacks; not a GPS track. Conditions are taken at every waypoint and every 30 min between, at the hour you get there.`),
      h('table', { class: 'tbl' },
        h('tr', null, h('th', null, 'Waypoint'), h('th', null, 'mi'), h('th', null, 'ft'), h('th', null, 'lat, lon')),
        st.stops.map((s) => h('tr', null, h('td', null, s.name + (s.exposed ? ' ▲' : '')), h('td', { class: 'mono' }, s.mi.toFixed(1)), h('td', { class: 'mono' }, s.elevFt.toLocaleString('en-US')), h('td', { class: 'mono' }, `${s.lat.toFixed(4)}, ${s.lon.toFixed(4)}`)))),
      h('div', { class: 'k' }, 'Verdict rules'),
      h('p', { class: 'note' }, `No-go: rain chance ≥ ${LIMITS.popNoGo}% or ≥ ${LIMITS.precipNoGo} in/h anywhere; gusts ≥ ${LIMITS.gustOver} mph on an exposed (▲) point; CAPE ≥ ${LIMITS.capeLightning} J/kg with rain chance ≥ ${LIMITS.capePop}% (lightning); AQI > ${LIMITS.aqiOver}. Marginal: rain chance ${LIMITS.popMarginal}–${LIMITS.popNoGo}%; ridge gusts ≥ ${LIMITS.gustMarginal} mph; ≥ ${LIMITS.heatF}°F; more than ${LIMITS.twilightMin} min before sunrise or after sunset; AQI > ${LIMITS.aqiMarginal}; muddy trail at the start. The best start has the mildest verdict, then the fewest flagged points, then the most comfortable temperature, wind and rain odds.`),
      h('div', { class: 'k' }, 'Wetness model'),
      h('p', { class: 'note' }, `A bucket of water on the trail, in inches: each hour W = W × (1 − ${WET.DRAIN}) + rain − ${WET.EVAP} × ET₀. ET₀ (FAO reference evapotranspiration) rises with sun, wind, warmth and dry air, so the trail dries faster on sunny, breezy, warm days; the ${WET.DRAIN * 100}%/h term is soaking in and run-off (half-life ≈ 23 h). Dry < ${WET.TACKY} in ≤ Tacky < ${WET.MUDDY} in ≤ Muddy. It starts dry 3 days back, so older rain is ignored, and forecast rain is included in “dry by”. It knows nothing about soil type, shade or drainage.`),
    );
  }

  let lastStart = -1;
  function renderAll(_reset?: boolean): void {
    renderStarts();
    renderAnswer();
    renderIssues();
    const sel = selected();
    // Jump the timeline to the start when the chosen start changes, not on every data refresh.
    if (sel && sel.start !== lastStart) {
      lastStart = sel.start;
      ctx.scrubber.set(sel.start);
    }
    renderChart();
    renderStats();
    ctx.panel.setTitle('Trail', `${st.route.name} · ${dayDate(days[st.day]!)}`);
  }

  function recompute(): void {
    renderControls();
    renderRaw();
    if (!st.fc) {
      st.evals = [];
      renderAll(false);
      return;
    }
    const minutes = stopMinutes(st.stops, activity(), pace());
    const sample = makeSampler(st.fc, st.aq);
    const sunFor = makeSunFor(st.fc[0]);
    const wet = routeWet();
    const wetAt = wet
      ? (t: number) => {
          if (!st.areaTimes.length || t < st.areaTimes[0]! || t > st.areaTimes[st.areaTimes.length - 1]!) return null;
          const i = st.areaTimes.findIndex((x) => x >= t);
          return wet.track[i] ?? null;
        }
      : undefined;
    st.evals = days.map((d) => startTimes(d, START_HOURS).map((s) => evaluateStart(s, { stops: st.stops, minutes, sample, sunFor, wetAt })));
    const firstUsable = st.evals.findIndex((ev) => pickBest(ev) >= 0);
    if (pickBest(st.evals[st.day]!) < 0 && st.startIdx < 0 && firstUsable >= 0 && st.day === 0) st.day = firstUsable;
    renderAll(true);
    updateWaypointMarkers();
  }

  // ------------------------------------------------------------- loading
  async function loadRoute(): Promise<void> {
    const token = ++st.token;
    st.route = ROUTES.find((r) => r.id === prefs.route)!;
    st.stops = buildStops(st.route);
    st.fc = null;
    st.fcError = false;
    st.aq = null;
    st.aqState = 'loading';
    st.startIdx = -1;
    drawRoute(st.route);
    recompute();
    const fcP = (async () => {
      const done = ctx.loads.start('Route forecast');
      try {
        const fc = await routeForecast(st.route.waypoints, ctx.signal);
        if (token !== st.token) return;
        done(fc[0]?.hourly.meta);
        st.fc = fc;
      } catch (e) {
        if (token !== st.token) return;
        st.fcError = true;
        ctx.loads.fail('Route forecast', e);
      }
      recompute();
    })();
    const aqP = (async () => {
      const done = ctx.loads.start('Air quality');
      try {
        const r = await airQuality(st.route.waypoints, ctx.signal);
        if (token !== st.token) return;
        done(r.meta);
        st.aq = r.series;
        st.aqState = 'ok';
      } catch (e) {
        if (token !== st.token) return;
        st.aqState = 'fail';
        ctx.loads.fail('Air quality', e);
      }
      await fcP;
      if (token === st.token) recompute();
    })();
    await Promise.allSettled([fcP, aqP]);
  }

  async function loadAreas(): Promise<void> {
    const done = ctx.loads.start('Trail areas');
    try {
      const res = await areaForecast(AREAS, ctx.signal);
      done(res[0]?.hourly.meta);
      const t = Date.now();
      st.areaTimes = res[0]?.hourly.times ?? [];
      st.areas = res.map((r) => wetnessSummary(r.hourly.times, r.hourly.values.precipitation ?? [], r.hourly.values.et0_fao_evapotranspiration ?? [], t));
    } catch (e) {
      st.areaError = true;
      ctx.loads.fail('Trail areas', e);
    }
    renderWetness();
    drawAreas();
    recompute();
  }

  renderWetness();
  void loadRoute();
  void loadAreas();

  return () => {
    offScrub();
  };
}

export const trail: Workspace = {
  id: 'trail',
  name: 'Trail · Hike, Ride, Camp',
  short: 'Trail',
  color: '#A3E635',
  icon: ICONS.trail,
  question: 'Will my route be dry, safe and pleasant for the hours I am on it?',
  mount,
};
