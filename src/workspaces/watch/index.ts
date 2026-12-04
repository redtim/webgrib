/**
 * Watch · Home & Hazards: "My Places" cards with a now → +12 h strip, a
 * "Coming up" feed across places, and storm detail (rain rate, gusts, alert
 * text, NWS forecast) for the focused place. Radar and warning polygons on
 * the map.
 *
 * Data, all in parallel and rendered as each lands:
 *   one Open-Meteo forecastMulti for every place,
 *   NWS active alerts per place,
 *   CO-OPS high/low tides for each nearby tide station,
 *   NWS official forecast text for the focused place (on focus).
 */

import type maplibregl from 'maplibre-gl';
import type { Workspace, WorkspaceContext } from '../../app/workspace.js';
import { ICONS, h, fill, icon } from '../../app/dom.js';
import { COLORS, timeChart } from '../../app/charts.js';
import { places, type Place } from '../../app/store.js';
import { compass, floorHour, hm, num, secs } from '../../app/format.js';
import { forecastMulti, valueAt } from '../../data/openMeteo.js';
import { alertsAt, officialForecast, type Alert, type ForecastPeriod } from '../../data/nws.js';
import { tideHiLo, type TideEvent } from '../../data/coops.js';
import { radarTileUrl } from '../../data/hazards.js';
import type { FetchMeta } from '../../data/http.js';
import * as R from './rules.js';
import { nearestTown } from './nwsPlace.js';

const HOURLY = [
  'temperature_2m', 'precipitation_probability', 'precipitation', 'rain', 'snowfall',
  'wind_speed_10m', 'wind_gusts_10m', 'wind_direction_10m', 'weather_code',
];
const DAILY = ['temperature_2m_max', 'temperature_2m_min', 'snowfall_sum', 'precipitation_sum'];

const SEV_COLOR: Record<string, string> = {
  Extreme: COLORS.over,
  Severe: COLORS.over,
  Moderate: '#FB923C',
  Minor: COLORS.marginal,
  Unknown: '#94A3B8',
};
const COND_COLOR: Record<R.Condition, string> = {
  severe: COLORS.over,
  alert: '#FB923C',
  hazard: COLORS.marginal,
  wet: COLORS.water,
  ok: COLORS.go,
};
const COND_TEXT: Record<R.Condition, string> = {
  severe: 'severe alert',
  alert: 'alert in effect',
  hazard: 'wind, snow, frost or heat',
  wet: 'rain in next 12 h',
  ok: 'quiet',
};
const KIND_COLOR: Record<R.Kind, string> = { rain: COLORS.water, snow: '#E0E7FF', dry: '#1b2433' };
const EVENT_ICON: Record<R.EventKind, readonly string[]> = {
  alert: ICONS.alert,
  'alert-end': ICONS.alert,
  rain: ICONS.water,
  'rain-peak': ICONS.water,
  gust: ICONS.wind,
  frost: ICONS.snow,
  heat: ICONS.star,
  snow: ICONS.snow,
  tide: ICONS.water,
};

const RADAR_SRC = 'watch-radar';
const RADAR_LAYER = 'watch-radar-layer';
const WARN_SRC = 'watch-warnings';
const WARN_FILL = 'watch-warnings-fill';
const WARN_LINE = 'watch-warnings-line';

interface TideState {
  station: R.TideStation;
  events?: TideEvent[];
  error?: string;
  meta?: FetchMeta;
}

type Officials = { periods: ForecastPeriod[]; office: string; updated: number; meta: FetchMeta };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isAbort = (e: unknown) => (e as Error)?.name === 'AbortError';
const label = (p: Place) => p.label || p.name;

function mount(ctx: WorkspaceContext): () => void {
  // ── State ──
  let list: Place[] = places.list();
  let focusId: string | null = (places.home() ?? list[0])?.id ?? null;
  let editing = false;
  let gen = 0;
  let coordKey = '';
  let forecastMeta: FetchMeta | null = null;
  let forecastErr: string | null = null;
  let forecastPending = false;
  const wx = new Map<string, R.Wx>();
  const alerts = new Map<string, Alert[]>();
  const alertErr = new Map<string, string>();
  const alertMeta = new Map<string, FetchMeta>();
  const tides = new Map<string, TideState>();
  const officials = new Map<string, Officials | { error: string } | 'loading'>();
  const expanded = new Set<string>();
  const markers = new Map<string, { m: maplibregl.Marker; el: HTMLElement }>();

  const now0 = floorHour(Date.now());
  ctx.scrubber.configure({ start: now0, end: now0 + R.LIMITS.horizonH * R.HOUR, stepMs: R.HOUR, value: Date.now() });

  // ── Panel skeleton ──
  const kEl = h('div', { class: 'k' }, 'Next 72 h');
  const headlineEl = h('div', { class: 'headline', style: { fontSize: '20px' } }, h('div', { class: 'skeleton', style: { height: '48px' } }));
  const cardsEl = h('div', { class: 'col', style: { marginTop: '10px' } });
  const feedEl = h('div', { class: 'col', style: { gap: '4px' } });
  fill(ctx.panel.answer, kEl, headlineEl, cardsEl, h('div', { class: 'k' }, 'Coming up'), feedEl);

  const editBtn = h('button', { class: 'btn small', type: 'button', onclick: () => { editing = !editing; editBtn.textContent = editing ? 'Done' : 'Edit places'; renderCards(); } }, 'Edit places');
  const addBtn = h('button', { class: 'btn small', type: 'button', onclick: addCenter }, icon(ICONS.pin, 14), 'Add map center');
  fill(
    ctx.panel.controls,
    h('div', { class: 'row wrap' }, addBtn, editBtn, h('span', { class: 'sp' }),
      h('a', { class: 'small', href: './classic.html', title: 'SF Bay inundation layer in the classic viewer' }, 'SF Bay flooding map →')),
  );

  // ── Map layers ──
  ctx.layers.addSource(RADAR_SRC, { type: 'raster', tiles: [radarTileUrl()], tileSize: 256, attribution: 'NEXRAD via IEM' });
  ctx.layers.addLayer({ id: RADAR_LAYER, type: 'raster', source: RADAR_SRC, paint: { 'raster-opacity': 0.7 } });
  ctx.layers.addSource(WARN_SRC, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  ctx.layers.addLayer({ id: WARN_FILL, type: 'fill', source: WARN_SRC, paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.18 } });
  ctx.layers.addLayer({ id: WARN_LINE, type: 'line', source: WARN_SRC, paint: { 'line-color': ['get', 'color'], 'line-width': 1.5 } });
  ctx.chips.add('watch-radar', 'Radar', true, (on) => ctx.layers.setVisible(RADAR_LAYER, on));
  ctx.chips.add('watch-warnings', 'Warnings', true, (on) => {
    ctx.layers.setVisible(WARN_FILL, on);
    ctx.layers.setVisible(WARN_LINE, on);
  });

  // ── Helpers ──
  const t = () => ctx.scrubber.value;
  const focused = () => list.find((p) => p.id === focusId) ?? null;
  const tideFor = (p: Place) => {
    const near = R.nearestTideStation(p);
    return near ? { near, state: tides.get(near.station.id) } : null;
  };
  const lite = (a: Alert): R.AlertLite => ({ id: a.id, event: a.event, severity: a.severity, onset: a.onset, ends: a.ends });

  function inputs(): R.PlaceInput[] {
    return list.map((p) => {
      const td = tideFor(p);
      return {
        id: p.id,
        label: label(p),
        wx: wx.get(p.id),
        alerts: alerts.get(p.id)?.map(lite),
        tide: td?.state?.events ? { station: td.near.station, highs: td.state.events.filter((e) => e.type === 'H') } : undefined,
      };
    });
  }

  function setFocus(id: string, fly = true) {
    focusId = id;
    const p = focused();
    if (!p) return;
    ctx.panel.setTitle(`Watch · ${label(p)}`, p.name);
    if (fly) ctx.layers.fit([[p.lon, p.lat]], { maxZoom: 10 });
    loadOfficial(p);
    render();
  }

  async function addCenter() {
    const c = ctx.map.getCenter();
    const n = list.filter((p) => p.label?.startsWith('Pinned')).length;
    const p = places.add({ name: `${c.lat.toFixed(3)}, ${c.lng.toFixed(3)}`, label: n ? `Pinned ${n + 1}` : 'Pinned', lat: c.lat, lon: c.lng });
    setFocus(p.id, false);
    try {
      const town = await nearestTown(c.lat, c.lng, ctx.signal);
      if (town && places.list().some((x) => x.id === p.id)) places.update(p.id, { name: town });
    } catch {
      // outside the NWS area or offline: keep the coordinate name
    }
  }

  // ── Loading ──
  function load() {
    const my = ++gen;
    list = places.list();
    coordKey = list.map((p) => `${p.id}:${p.lat},${p.lon}`).join('|');
    forecastErr = null;
    if (list.length === 0) {
      render();
      return;
    }
    forecastPending = true;

    const fDone = ctx.loads.start('Open-Meteo forecast');
    const pts = list.slice();
    forecastMulti({ points: pts.map((p) => ({ lat: p.lat, lon: p.lon })), hourly: HOURLY, daily: DAILY, forecastDays: 4, signal: ctx.signal })
      .then((res) => {
        if (my !== gen) return;
        pts.forEach((p, i) => {
          const r = res[i];
          if (r) wx.set(p.id, { times: r.hourly.times, values: r.hourly.values });
        });
        forecastMeta = res[0]?.hourly.meta ?? null;
        fDone(forecastMeta ?? undefined);
      })
      .catch((e) => {
        if (isAbort(e)) return;
        if (my === gen) forecastErr = errText(e);
        ctx.loads.fail('Open-Meteo forecast', e);
      })
      .finally(() => {
        if (my !== gen) return;
        forecastPending = false;
        render();
      });

    for (const p of pts) {
      const lbl = `NWS alerts · ${label(p)}`;
      const done = ctx.loads.start(lbl);
      alertsAt(p.lat, p.lon, ctx.signal)
        .then((r) => {
          alerts.set(p.id, r.alerts);
          alertErr.delete(p.id);
          alertMeta.set(p.id, r.meta);
          done(r.meta);
        })
        .catch((e) => {
          if (isAbort(e)) return;
          alertErr.set(p.id, errText(e));
          ctx.loads.fail(lbl, e);
        })
        .finally(() => my === gen && render());
    }

    const stations = new Map<string, R.TideStation>();
    for (const p of pts) {
      const near = R.nearestTideStation(p);
      if (near) stations.set(near.station.id, near.station);
    }
    for (const st of stations.values()) {
      if (tides.get(st.id)?.events) continue;
      const lbl = `CO-OPS tides ${st.id}`;
      const done = ctx.loads.start(lbl);
      tides.set(st.id, { station: st });
      tideHiLo({ station: st.id, begin: Date.now() - 12 * R.HOUR, hours: 96, signal: ctx.signal })
        .then((r) => {
          tides.set(st.id, { station: st, events: r.events, meta: r.meta });
          done(r.meta);
        })
        .catch((e) => {
          if (isAbort(e)) return;
          tides.set(st.id, { station: st, error: errText(e) });
          ctx.loads.fail(lbl, e);
        })
        .finally(() => my === gen && render());
    }

    const p = focused();
    if (p) loadOfficial(p);
    render();
  }

  function loadOfficial(p: Place) {
    if (officials.has(p.id)) return;
    officials.set(p.id, 'loading');
    const lbl = `NWS forecast · ${label(p)}`;
    const done = ctx.loads.start(lbl);
    officialForecast(p.lat, p.lon, ctx.signal)
      .then((r) => {
        officials.set(p.id, r);
        done(r.meta);
      })
      .catch((e) => {
        if (isAbort(e)) return;
        officials.set(p.id, { error: errText(e) });
        ctx.loads.fail(lbl, e);
      })
      .finally(() => focusId === p.id && renderWhy());
  }

  // ── Rendering ──
  function render() {
    renderAnswer();
    renderCards();
    renderMarkers();
    renderWarnings();
    renderWhy();
    renderRaw();
  }

  function renderAnswer() {
    const now = Date.now();
    kEl.textContent = `Next ${R.LIMITS.horizonH} h · ${list.length} place${list.length === 1 ? '' : 's'} · ${hm(now)}`;
    if (list.length === 0) {
      fill(headlineEl, 'No places yet.');
      fill(feedEl, h('p', { class: 'note' }, 'Add the map center, or save a place from search or the inspect card.'));
      ctx.panel.answer.style.borderTopColor = COLORS.go;
      return;
    }
    const haveWx = wx.size > 0;
    const anyAlerts = alerts.size > 0;
    if (!haveWx && !anyAlerts && forecastPending) return; // keep skeleton
    const events = R.deriveEvents(inputs(), now);
    const worst = R.worstSeverity(events);
    ctx.panel.answer.style.borderTopColor = worst ? SEV_COLOR[worst]! : COLORS.go;
    const missing: string[] = [];
    if (forecastErr) missing.push('forecast unavailable');
    if (alertErr.size) missing.push(`alerts unavailable for ${alertErr.size} place${alertErr.size === 1 ? '' : 's'}`);
    fill(headlineEl, R.summarize(events, now, list.length));
    if (missing.length) headlineEl.append(h('p', { class: 'note' }, `Partial: ${missing.join('; ')}.`));

    if (events.length === 0) {
      fill(feedEl, h('p', { class: 'note' }, forecastPending ? 'Loading…' : 'Nothing flagged.'));
      return;
    }
    fill(
      feedEl,
      events.map((e) => {
        const color = e.severity !== 'Info' ? SEV_COLOR[e.severity]! : COLORS.muted;
        const first = list.find((p) => e.places.includes(label(p)));
        return h(
          'button',
          {
            type: 'button',
            class: 'row',
            style: { textAlign: 'left', background: 'transparent', border: 0, borderLeft: `3px solid ${color}`, padding: '4px 8px', color: 'inherit', cursor: 'pointer', alignItems: 'flex-start', width: '100%' },
            title: 'Show this place and time',
            onclick: () => {
              if (first) setFocus(first.id);
              if (!e.ongoing) ctx.scrubber.set(Math.max(now0, Math.min(now0 + R.LIMITS.horizonH * R.HOUR, e.time)));
            },
          },
          h('span', { class: 'mono small muted', style: { minWidth: '72px' } }, e.ongoing ? 'Now' : R.when(e.time, now)),
          h('span', { style: { color, flex: 'none', marginTop: '1px' } }, icon(EVENT_ICON[e.kind], 14)),
          h('span', { class: 'small' }, h('b', null, e.places.join(', ')), ' · ', e.text),
        );
      }),
    );
  }

  function renderCards() {
    const at = t();
    const atNow = Math.abs(at - Date.now()) < R.HOUR;
    if (list.length === 0) {
      fill(cardsEl);
      return;
    }
    fill(
      cardsEl,
      list.map((p) => card(p, at, atNow)),
      h('div', { class: 'legend-row' },
        h('span', null, h('i', { style: { background: KIND_COLOR.rain } }), 'rain'),
        h('span', null, h('i', { style: { background: KIND_COLOR.snow } }), 'snow'),
        h('span', null, h('i', { style: { background: KIND_COLOR.dry, border: '1px solid #2a3750' } }), 'dry'),
        h('span', null, atNow ? 'strip: now → +12 h' : `strip from ${R.when(at, Date.now())}`)),
    );
  }

  function card(p: Place, at: number, atNow: boolean): HTMLElement {
    const w = wx.get(p.id);
    const sel = p.id === focusId;
    const body: (Node | string | null)[] = [];

    const head = h('div', { class: 'row', style: { alignItems: 'baseline' } },
      h('b', { class: 'dsp', style: { fontSize: '15px' } }, label(p)),
      p.label ? h('span', { class: 'small muted' }, p.name) : null,
      h('span', { class: 'sp' }),
      w ? h('span', { class: 'big', style: { fontSize: '22px' } }, `${num(valueAt(w, 'temperature_2m', at))}°`) : null,
    );
    body.push(head);

    if (editing) {
      const input = h('input', { value: p.label ?? '', placeholder: 'Label', 'aria-label': `Label for ${p.name}`, style: { flex: 1, minWidth: 0 } }) as HTMLInputElement;
      const commit = () => {
        const v = input.value.trim();
        if (v !== (p.label ?? '')) places.update(p.id, { label: v || undefined });
      };
      input.addEventListener('change', commit);
      input.addEventListener('click', (e) => e.stopPropagation());
      body.push(h('div', { class: 'row', style: { marginTop: '6px' } }, input,
        h('button', { class: 'btn small', type: 'button', onclick: (e: Event) => { e.stopPropagation(); places.remove(p.id); } }, icon(ICONS.close, 12), 'Remove')));
    }

    if (!w) {
      body.push(forecastErr
        ? h('div', { class: 'note' }, 'Forecast unavailable.')
        : h('div', { class: 'skeleton', style: { height: '44px', marginTop: '6px' } }));
    } else {
      const ws = R.mph(valueAt(w, 'wind_speed_10m', at));
      const gs = R.mph(valueAt(w, 'wind_gusts_10m', at));
      const dir = valueAt(w, 'wind_direction_10m', at);
      body.push(h('div', { class: 'small muted' }, `${atNow ? 'Now' : R.when(at, Date.now())} · wind ${compass(dir)} ${num(ws)} G${num(gs)} mph`));
      const cells = R.stripCells(w, at, 13);
      body.push(h('div', { class: 'strip', style: { gridTemplateColumns: `repeat(${cells.length}, minmax(0, 1fr))`, margin: '6px 0 2px' } },
        cells.map((c) => h('div', {
          class: 'strip-cell',
          style: { height: '14px', background: KIND_COLOR[c.kind] },
          title: `${hm(c.start)} ${c.kind}${c.precip ? ` · ${c.precip.toFixed(2)} in` : ''}${c.snow ? ` · snow ${c.snow.toFixed(1)} in` : ''}${c.pop != null ? ` · ${c.pop}%` : ''}`,
        }))));
      const onset = R.rainOnset(w, at, 24);
      const snow = R.total(w, 'snowfall', at, at + R.LIMITS.horizonH * R.HOUR);
      body.push(h('div', { class: 'small' },
        onset == null ? h('span', { class: 't-go' }, 'Dry next 24 h') : h('span', { style: { color: COLORS.water } }, onset <= at ? 'Rain now' : `Rain from ${R.when(onset, Date.now())}`),
        snow >= 0.1 ? h('span', { style: { color: COLORS.snow } }, ` · snow ${snow.toFixed(1)} in next 72 h`) : null,
      ));
    }

    const al = alerts.get(p.id);
    if (al?.length) {
      body.push(h('div', { class: 'row wrap', style: { gap: '4px', marginTop: '6px' } },
        al.map((a) => h('span', { class: 'pill', style: { background: SEV_COLOR[a.severity] ?? SEV_COLOR.Unknown, color: '#0b1019' }, title: a.headline }, a.event))));
    } else if (alertErr.has(p.id)) {
      body.push(h('div', { class: 'note' }, 'NWS alerts unavailable.'));
    }

    const td = tideFor(p);
    if (td?.state?.events) {
      const top = R.highestHigh(td.state.events.filter((e) => e.type === 'H'), at);
      if (top) {
        const over = top.height - td.near.station.mhhw;
        body.push(h('div', { class: 'small muted', style: { marginTop: '4px' } },
          `Highest tide ${top.height.toFixed(1)} ft MLLW ${R.when(top.time, Date.now())} · ${td.near.station.name}`,
          over > 0 ? h('span', { style: { color: COLORS.marginal } }, ` · ${over.toFixed(1)} ft over MHHW`) : null));
      }
    } else if (td?.state?.error) {
      body.push(h('div', { class: 'note' }, 'Tide predictions unavailable.'));
    }

    return h('div', {
      class: 'card',
      role: 'button',
      tabindex: 0,
      'aria-pressed': String(sel),
      style: { cursor: 'pointer', padding: '10px 12px', borderColor: sel ? COLORS.watch : undefined },
      onclick: () => setFocus(p.id),
      onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setFocus(p.id); } },
    }, body);
  }

  function renderMarkers() {
    const at = t();
    const ids = new Set(list.map((p) => p.id));
    for (const [id, mk] of markers) if (!ids.has(id)) { ctx.layers.removeMarker(mk.m); markers.delete(id); }
    for (const p of list) {
      let mk = markers.get(p.id);
      if (!mk) {
        const el = h('div', { class: 'mk', onclick: () => setFocus(p.id, false) });
        mk = { el, m: ctx.layers.marker([p.lon, p.lat], el) };
        markers.set(p.id, mk);
      }
      mk.m.setLngLat([p.lon, p.lat]);
      const w = wx.get(p.id);
      const cond = R.placeCondition(w, alerts.get(p.id)?.map(lite), at);
      mk.el.classList.toggle('sel', p.id === focusId);
      mk.el.title = `${label(p)}: ${COND_TEXT[cond]}`;
      fill(mk.el, h('span', { class: 'dot', style: { background: COND_COLOR[cond] } }), label(p), w ? h('b', null, `${num(valueAt(w, 'temperature_2m', at))}°`) : null);
    }
  }

  function renderWarnings() {
    const seen = new Set<string>();
    const features: GeoJSON.Feature[] = [];
    for (const al of alerts.values()) for (const a of al) {
      if (!a.geometry || seen.has(a.id)) continue;
      seen.add(a.id);
      features.push({ type: 'Feature', geometry: a.geometry, properties: { event: a.event, color: SEV_COLOR[a.severity] ?? SEV_COLOR.Unknown } });
    }
    const src = ctx.map.getSource(WARN_SRC) as maplibregl.GeoJSONSource | undefined;
    src?.setData({ type: 'FeatureCollection', features });
  }

  function renderWhy() {
    const p = focused();
    if (!p) {
      fill(ctx.panel.why, h('p', { class: 'note' }, 'Pick a place to see its detail.'));
      return;
    }
    const parts: (Node | null)[] = [];
    const w = wx.get(p.id);
    const now = Date.now();
    if (w) {
      const idx: number[] = [];
      w.times.forEach((_, i) => {
        const s = R.hourStart(w, i);
        if (s >= floorHour(now) && s <= now + 48 * R.HOUR) idx.push(i);
      });
      const times = idx.map((i) => R.hourStart(w, i));
      const pick = (n: string, f: (v: number | null) => number | null = (v) => v) => idx.map((i) => f(w.values[n]?.[i] ?? null));
      parts.push(h('div', { class: 'k' }, `${label(p)} · rain & snow, in per hour`));
      parts.push(timeChart({
        times,
        series: [
          { values: pick('precipitation'), color: COLORS.water, bars: true, label: 'Precipitation' },
          { values: pick('snowfall'), color: '#E0E7FF', bars: true, label: 'Snowfall', opacity: 0.6 },
        ],
        height: 100, yMin: 0, yUnit: 'in/h', cursor: t(), now: true, onPick: (x) => ctx.scrubber.set(x), ariaLabel: `Hourly rain and snow at ${label(p)}`,
      }));
      parts.push(h('div', { class: 'k' }, 'Wind & gusts, mph'));
      parts.push(timeChart({
        times,
        series: [
          { values: pick('wind_speed_10m', R.mph), color: COLORS.wind, label: 'Wind' },
          { values: pick('wind_gusts_10m', R.mph), color: COLORS.marginal, label: 'Gusts', dash: '3 2' },
        ],
        thresholds: [{ y: R.LIMITS.gustMph, label: `${R.LIMITS.gustMph} mph` }],
        arrows: pick('wind_direction_10m'),
        height: 110, yMin: 0, yUnit: 'mph', cursor: t(), now: true, onPick: (x) => ctx.scrubber.set(x), ariaLabel: `Wind and gusts at ${label(p)}`,
      }));
      parts.push(h('div', { class: 'legend-row' },
        h('span', null, h('i', { style: { background: COLORS.wind } }), 'wind'),
        h('span', null, h('i', { style: { background: COLORS.marginal } }), 'gusts'),
        h('span', null, 'Open-Meteo best match; click a chart to move the time')));
    } else if (forecastErr) {
      parts.push(h('div', { class: 'warn-box' }, 'Forecast unavailable: ', forecastErr));
    } else {
      parts.push(h('div', { class: 'skeleton', style: { height: '200px' } }));
    }

    // Alerts, full text.
    const al = alerts.get(p.id);
    parts.push(h('div', { class: 'k' }, 'NWS alerts'));
    if (alertErr.has(p.id)) parts.push(h('p', { class: 'note' }, 'Alerts unavailable: ', alertErr.get(p.id)!));
    else if (!al) parts.push(h('div', { class: 'skeleton', style: { height: '40px' } }));
    else if (al.length === 0) parts.push(h('p', { class: 'note' }, 'No active alerts here.'));
    else for (const a of al) parts.push(alertCard(a));

    // Official NWS forecast text.
    parts.push(h('div', { class: 'k' }, 'NWS forecast'));
    const off = officials.get(p.id);
    if (!off || off === 'loading') parts.push(h('div', { class: 'skeleton', style: { height: '60px' } }));
    else if ('error' in off) parts.push(h('p', { class: 'note' }, 'NWS forecast unavailable: ', off.error));
    else {
      for (const per of off.periods.filter((x) => x.end > now).slice(0, 3)) {
        parts.push(h('div', { style: { marginBottom: '8px' } },
          h('div', { class: 'small' }, h('b', null, per.name), ' · ', `${per.temperature}°`, per.pop != null ? ` · ${per.pop}% precip` : '', ' · ', per.shortForecast),
          h('div', { class: 'note' }, per.detailedForecast)));
      }
      parts.push(h('p', { class: 'note dim' }, `NWS ${off.office}, issued ${R.when(off.updated, now)}`));
    }
    fill(ctx.panel.why, parts);
  }

  function alertCard(a: Alert): HTMLElement {
    const open = expanded.has(a.id);
    const LIMIT = 320;
    const long = a.description.length > LIMIT;
    const desc = open || !long ? a.description : `${a.description.slice(0, LIMIT).trimEnd()}…`;
    const now = Date.now();
    const span = [a.onset && a.onset > now ? `from ${R.when(a.onset, now)}` : null, a.ends ? `until ${R.when(a.ends, now)}` : null].filter(Boolean).join(' ');
    return h('div', { class: 'card', style: { borderLeft: `3px solid ${SEV_COLOR[a.severity] ?? SEV_COLOR.Unknown}`, marginBottom: '8px' } },
      h('div', { class: 'row wrap' },
        h('span', { class: 'pill', style: { background: SEV_COLOR[a.severity] ?? SEV_COLOR.Unknown, color: '#0b1019' } }, a.severity),
        h('b', null, a.event), span ? h('span', { class: 'small muted' }, span) : null),
      h('div', { class: 'small', style: { margin: '6px 0' } }, a.headline),
      a.description ? h('div', { class: 'note', style: { whiteSpace: 'pre-line' } }, desc) : null,
      long ? h('button', { class: 'btn small ghost', type: 'button', onclick: () => { if (open) expanded.delete(a.id); else expanded.add(a.id); renderWhy(); } }, open ? 'Less' : 'More') : null,
      a.instruction ? h('div', { class: 'small', style: { marginTop: '6px', whiteSpace: 'pre-line' } }, h('b', null, 'What to do: '), a.instruction) : null,
    );
  }

  function renderRaw() {
    const rows: (Node | null)[] = [];
    rows.push(h('div', { class: 'k' }, 'Forecast'));
    rows.push(h('p', { class: 'note' },
      `Open-Meteo best match (NBM/HRRR/GFS blend), ${list.length} places in one request. Units: °F, mph (from kt × 1.15078), in.`,
      forecastMeta ? h('span', null, ' ', h('a', { href: forecastMeta.url, target: '_blank', rel: 'noopener' }, 'request'), ` · ${forecastMeta.cached ? 'cached' : secs(forecastMeta.ms)}`) : null));

    rows.push(h('div', { class: 'k' }, 'NWS alerts'));
    let zoneOnly = 0;
    let polys = 0;
    const tbl = h('table', { class: 'tbl' }, h('tr', null, h('th', null, 'Place'), h('th', null, 'Alerts')));
    const seen = new Set<string>();
    for (const p of list) {
      const al = alerts.get(p.id);
      for (const a of al ?? []) if (!seen.has(a.id)) { seen.add(a.id); if (a.geometry) polys++; else zoneOnly++; }
      tbl.append(h('tr', null, h('td', null, label(p)), h('td', null,
        alertErr.has(p.id) ? `error: ${alertErr.get(p.id)}` : !al ? '…' : al.length === 0 ? 'none'
          : al.map((a) => h('div', null, h('a', { href: a.id, target: '_blank', rel: 'noopener' }, a.event), h('span', { class: 'dim small' }, ` ${a.id.split(':').pop()?.slice(0, 18)}…`))))));
    }
    rows.push(tbl);
    rows.push(h('p', { class: 'note' }, `Warnings layer: ${polys} alert polygon${polys === 1 ? '' : 's'} drawn; ${zoneOnly} zone-based alert${zoneOnly === 1 ? '' : 's'} have no geometry and are not drawn.`));

    rows.push(h('div', { class: 'k' }, 'Tides (NOAA CO-OPS, ft MLLW)'));
    const tt = h('table', { class: 'tbl' }, h('tr', null, h('th', null, 'Place'), h('th', null, 'Station'), h('th', null, 'MHHW')));
    for (const p of list) {
      const near = R.nearestTideStation(p);
      tt.append(h('tr', null, h('td', null, label(p)), h('td', null,
        near ? h('a', { href: `https://tidesandcurrents.noaa.gov/noaatidepredictions.html?id=${near.station.id}`, target: '_blank', rel: 'noopener' }, `${near.station.id} ${near.station.name}`) : 'none within 15 km',
        near ? h('span', { class: 'dim' }, ` · ${near.km.toFixed(1)} km`) : null),
        h('td', null, near ? `${near.station.mhhw.toFixed(2)} ft` : '–')));
    }
    rows.push(tt);
    rows.push(h('p', { class: 'note' }, `Tide events flagged at ≥ ${R.LIMITS.tideFt} ft MLLW and above the station's MHHW (CO-OPS datums, 1983–2001 epoch). No "king tide" label: that is not an official threshold.`));

    rows.push(h('div', { class: 'k' }, 'Map'));
    rows.push(h('p', { class: 'note' }, 'Radar: IEM NEXRAD base reflectivity mosaic, latest frame (does not follow the time scrubber).'));
    const p = focused();
    const off = p ? officials.get(p.id) : undefined;
    if (off && off !== 'loading' && !('error' in off)) {
      rows.push(h('div', { class: 'k' }, 'NWS forecast'));
      rows.push(h('p', { class: 'note' }, `Office ${off.office} · `, h('a', { href: off.meta.url, target: '_blank', rel: 'noopener' }, 'forecast JSON')));
    }
    rows.push(h('div', { class: 'k' }, 'Feed thresholds'));
    rows.push(h('p', { class: 'note' }, `Rain: ≥ ${R.LIMITS.wetIn} in/h or ≥ ${R.LIMITS.wetPop}% · gusts ≥ ${R.LIMITS.gustMph} mph · frost ≤ ${R.LIMITS.frostF}°F · heat ≥ ${R.LIMITS.heatF}°F · snow ≥ ${R.LIMITS.snowDayIn} in/day · heaviest hour shown when ≥ ${R.LIMITS.heavyIn} in.`));
    fill(ctx.panel.raw, rows);
  }

  // ── Wiring ──
  const offScrub = ctx.scrubber.onChange(() => {
    renderCards();
    renderMarkers();
    renderWhy();
  });
  const offPlaces = places.onChange(() => {
    const next = places.list();
    const key = next.map((p) => `${p.id}:${p.lat},${p.lon}`).join('|');
    list = next;
    if (focusId && !list.some((p) => p.id === focusId)) focusId = list[0]?.id ?? null;
    if (key !== coordKey) {
      for (const id of [...wx.keys()]) if (!list.some((p) => p.id === id)) wx.delete(id);
      load();
      ctx.layers.fit(list.map((p) => [p.lon, p.lat]), { maxZoom: 10 });
    } else render();
    const f = focused();
    if (f) ctx.panel.setTitle(`Watch · ${label(f)}`, f.name);
  });

  load();
  if (list.length) ctx.layers.fit(list.map((p) => [p.lon, p.lat]), { maxZoom: 10 });
  const f = focused();
  if (f) ctx.panel.setTitle(`Watch · ${label(f)}`, f.name);

  return () => {
    offPlaces();
    offScrub();
  };
}

export const watch: Workspace = {
  id: 'watch',
  name: 'Watch · Home & Hazards',
  short: 'Watch',
  color: '#FBBF24',
  icon: ICONS.watch,
  question: 'What is coming to the places I care about, and do I need to do anything?',
  mount,
};
