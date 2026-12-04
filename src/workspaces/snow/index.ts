/**
 * Snow · Ski & Ride: a Pow Day Finder. A 7-day × resort grid scored on new
 * snow since last chair, lift-stopping ridge wind and visibility at 10:00;
 * storm totals by elevation and the snow line; the avalanche center's danger;
 * Caltrans chain controls on the approach.
 *
 * Data, all in parallel and rendered as each lands:
 *   ONE Open-Meteo forecastMulti (base + summit point per resort, elevation-downscaled),
 *   avalanche.org danger polygons,
 *   Caltrans chain controls for districts 3, 9 and 10.
 */

import type { Workspace } from '../../app/workspace.js';
import { ICONS, h, fill, icon } from '../../app/dom.js';
import { COLORS, timeChart } from '../../app/charts.js';
import { load, save } from '../../app/store.js';
import { day, dayDate, dayHm, num, startOfDay } from '../../app/format.js';
import { forecastMulti, type ForecastResult } from '../../data/openMeteo.js';
import { DANGER_LABELS, avalancheZones, radarTileUrl, zoneAt, type AvalancheZone } from '../../data/hazards.js';
import { RESORTS, ftToM, type Resort } from './resorts.js';
import { BAND_LABELS, DANGER_COLORS, zoneForecast, type ZoneForecast } from './avyForecast.js';
import { chainControls, chainUrl, summarizeRoute, type ChainStation, type District } from './chains.js';
import * as R from './rules.js';

const HOURLY = [
  'snowfall', 'temperature_2m', 'wind_speed_10m', 'wind_gusts_10m', 'visibility',
  'freezing_level_height', 'precipitation', 'weather_code',
];
const HOUR = 3600_000;
const TAG_CLASS: Record<R.Tag, string> = { pow: 'v-go', good: 'v-marginal', meh: 'v-none' };
const TAG_COLOR: Record<R.Tag, string> = { pow: COLORS.go, good: COLORS.marginal, meh: COLORS.nogo };
const BASE_COLOR = '#7DD3FC';
const GUST_COLOR = '#FB923C';
const AVY_LINK = 'https://avalanche.org/';
const ft = (v: number) => `${Math.round(v).toLocaleString('en-US')} ft`;

interface State {
  factors: R.Factors;
  summits: R.PointSeries[] | null;
  bases: R.PointSeries[] | null;
  raw: ForecastResult[] | null;
  forecastErr: string | null;
  days: number[];
  scores: R.DayScore[][];
  sel: { resort: number; day: number } | null;
  avy: { zones: AvalancheZone[]; byResort: number[]; ids: Array<{ center: string; zone: string | number } | null> } | null;
  /** Zone forecasts by "center/zone": the forecast, an error, or 'loading'. */
  zoneFc: Map<string, ZoneForecast | { error: string } | 'loading'>;
  avyErr: string | null;
  chains: Map<District, ChainStation[]>;
  chainErr: Map<District, string>;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isAbort = (e: unknown) => (e as Error)?.name === 'AbortError';
const unavailable = (what: string, why?: string | null) =>
  h('div', { class: 'warn-box small' }, `${what} unavailable${why ? ` (${why})` : ''}. The rest of the view still works.`);
const skeleton = (px: number) => h('div', { class: 'skeleton', style: { height: `${px}px` } });

export const snow: Workspace = {
  id: 'snow',
  name: 'Snow · Ski & Ride',
  short: 'Snow',
  color: '#A5B4FC',
  icon: ICONS.snow,
  question: 'Where and when is the good snow, and can I get there safely?',
  mount(ctx) {
    const st: State = {
      factors: { ...R.ALL_FACTORS, ...load<Partial<R.Factors>>('snow:factors', {}) },
      summits: null,
      bases: null,
      raw: null,
      forecastErr: null,
      days: [],
      scores: [],
      sel: null,
      avy: null,
      zoneFc: new Map(),
      avyErr: null,
      chains: new Map(),
      chainErr: new Map(),
    };

    // ── Controls: which factors count ──
    const factorChip = (key: keyof R.Factors, label: string) => {
      const btn = h('button', { class: `chip${st.factors[key] ? ' on' : ''}`, 'aria-pressed': String(st.factors[key]) }, label);
      btn.addEventListener('click', () => {
        st.factors = { ...st.factors, [key]: !st.factors[key] };
        btn.classList.toggle('on', st.factors[key]);
        btn.setAttribute('aria-pressed', String(st.factors[key]));
        save('snow:factors', st.factors);
        rescore();
        renderAll();
      });
      return btn;
    };
    fill(
      ctx.panel.controls,
      h('div', { class: 'row wrap' },
        h('span', { class: 'small muted' }, 'Score on'),
        factorChip('fresh', 'Fresh overnight'),
        factorChip('wind', 'Wind holds'),
        factorChip('vis', 'Visibility'),
      ),
    );

    // ── Map: radar (off), avalanche danger (on), resort markers ──
    const firstSymbol = ctx.map.getStyle()?.layers?.find((l) => l.type === 'symbol')?.id;
    let avyOn = true;
    try {
      ctx.layers.addSource('snow-radar', { type: 'raster', tiles: [radarTileUrl()], tileSize: 256, attribution: 'NEXRAD via IEM' });
      ctx.layers.addLayer({ id: 'snow-radar', type: 'raster', source: 'snow-radar', paint: { 'raster-opacity': 0.7 }, layout: { visibility: 'none' } }, firstSymbol);
    } catch (e) {
      console.warn('Snow: radar layer unavailable', e); // the map style failed; the panel still works
    }
    ctx.chips.add('snow-avy', 'Avalanche danger', true, (on) => {
      avyOn = on;
      ctx.layers.setVisible('snow-avy-fill', on);
      ctx.layers.setVisible('snow-avy-line', on);
    });
    ctx.chips.add('snow-radar', 'Radar', false, (on) => {
      ctx.layers.setVisible('snow-radar', on);
    });

    const markerEls = RESORTS.map((r, i) => {
      const el = h('div', { class: 'mk', title: `${r.name}: next 48 h summit snow` },
        h('span', { class: 'dot', style: { background: COLORS.nogo } }), r.short, h('b', null, '…'));
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        select(i, st.sel?.day ?? st.days[0] ?? startOfDay(Date.now()));
      });
      ctx.layers.marker([r.lon, r.lat], el);
      return el;
    });
    ctx.layers.fit(RESORTS.map((r) => [r.lon, r.lat] as [number, number]), { maxZoom: 9 });

    // ── Selection and time ──
    function select(resort: number, d: number): void {
      st.sel = { resort, day: d };
      ctx.scrubber.set(R.atHour(d, 9));
      renderAll();
    }

    ctx.scrubber.onChange((t) => {
      const d = startOfDay(t);
      if (st.sel && st.days.includes(d) && d !== st.sel.day) st.sel = { ...st.sel, day: d };
      renderWhy();
      renderMarkers();
    });

    function rescore(): void {
      if (!st.summits) return;
      st.scores = st.summits.map((p) => st.days.map((d) => R.scoreDay(p, d, st.factors)));
    }

    // ── Rendering ──
    const answerBox = ctx.panel.answer;
    function renderAnswer(): void {
      if (st.forecastErr) {
        answerBox.style.borderTopColor = COLORS.over;
        fill(answerBox, h('div', { class: 'k' }, 'Pow day'), h('div', { class: 'headline' }, 'Forecast unavailable'),
          h('p', null, `${st.forecastErr}. Avalanche danger and chain controls still load below.`));
        return;
      }
      if (!st.summits) {
        fill(answerBox, h('div', { class: 'k' }, 'Best day'), skeleton(30), skeleton(16));
        return;
      }
      const now = Date.now();
      const pick = R.bestPick(st.scores, now);
      if (pick && pick.score.tag !== 'meh') {
        const r = RESORTS[pick.resort]!;
        const s = pick.score;
        answerBox.style.borderTopColor = TAG_COLOR[s.tag];
        const powDays = st.scores.flat().filter((x) => x.tag === 'pow' && R.atHour(x.day, 12) >= now).length;
        fill(
          answerBox,
          h('div', { class: 'k' }, `Best day · ${R.TAG_LABEL[s.tag]}`),
          h('div', { class: 'headline' }, `${dayDate(s.day)} at ${r.name}${R.snowHeadline(s) ? ` · ${R.snowHeadline(s)}` : ''}`),
          h('p', null, capital(R.reasons(s, st.factors).join(' · ')) + '.'),
          h('p', { class: 'small muted' },
            powDays > 1 ? `${powDays} Pow resort-days in the next week. ` : '',
            'Tap a cell in the grid to see that day.'),
        );
        return;
      }
      answerBox.style.borderTopColor = COLORS.nogo;
      const next = st.summits ? R.nextNotableSnow(st.summits, now) : null;
      fill(
        answerBox,
        h('div', { class: 'k' }, 'Best day'),
        h('div', { class: 'headline' }, st.factors.fresh ? 'No powder day in the next 7 days' : 'No good lift day in the next 7 days'),
        h('p', null, next
          ? `Next notable snowfall: ${dayDate(next.day)}, about ${R.inchText(next.inches)} at the summit of ${RESORTS[next.resort]!.name}.`
          : 'No snowfall of 2" or more in the 7-day forecast at any of these resorts.'),
      );
    }

    function renderGrid(): HTMLElement {
      if (st.forecastErr) return unavailable('Pow grid', st.forecastErr);
      if (!st.summits) return skeleton(220);
      const sel = st.sel;
      const table = h('table', { class: 'matrix', 'aria-label': 'New snow and pow score by resort and day' },
        h('thead', null, h('tr', null, h('th', { class: 'left' }, ''), st.days.map((d) => h('th', null, day(d), h('br'), String(new Date(d).getDate()))))),
        h('tbody', null, RESORTS.map((r, ri) =>
          h('tr', { class: sel?.resort === ri ? 'sel' : '' },
            h('td', { class: 'left small' }, r.short),
            st.days.map((d, di) => {
              const s = st.scores[ri]?.[di];
              if (!s) return h('td', { class: 'v-none' }, '–');
              const td = h('td', {
                class: `cell ${TAG_CLASS[s.tag]}${sel && sel.resort === ri && sel.day === d ? ' sel' : ''}`,
                title: `${r.name} ${dayDate(d)} · ${R.TAG_LABEL[s.tag]}: ${R.reasons(s, st.factors).join('; ')}`,
                role: 'button',
                tabindex: 0,
              }, s.fresh.hours ? R.inchText(s.fresh.depth) : '–');
              const go = () => select(ri, d);
              td.addEventListener('click', go);
              td.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  go();
                }
              });
              return td;
            }),
          ),
        )),
      );
      return h('div', null,
        table,
        h('div', { class: 'legend-row', style: { marginTop: '6px' } },
          h('span', null, h('i', { style: { background: COLORS.go } }), `Pow ≥ ${R.POW_IN}" & lifts run`),
          h('span', null, h('i', { style: { background: COLORS.marginal } }), `Good ≥ ${R.GOOD_IN}" or bluebird`),
          h('span', null, h('i', { style: { background: '#1b2433' } }), 'Meh'),
        ),
        h('p', { class: 'note' },
          'Cell = new snow since last chair: summit snowfall 16:00 the day before → 09:00, at a snow ratio estimated from temperature. ',
          st.factors.wind ? `Gusts ≥ ${R.HOLD_MPH} mph 09–13 drop one level, ≥ ${R.UPPER_HOLD_MPH} mph two. ` : '',
          st.factors.vis ? `Visibility under ${R.POOR_VIS_MI} mi at 10:00 drops one. ` : '',
          st.factors.fresh ? '' : 'Fresh snow is not counted: every day starts as Good. ',
        ),
      );
    }

    function windowIdx(times: number[], from: number, to: number): [number, number] {
      let a = times.findIndex((t) => t >= from);
      if (a < 0) a = times.length;
      let b = times.length;
      for (let i = a; i < times.length; i++) if (times[i]! > to) { b = i; break; }
      return [a, b];
    }

    function renderDetail(): Element[] {
      if (!st.summits || !st.bases || !st.sel) return st.forecastErr ? [] : [skeleton(160)];
      const { resort: ri, day: d } = st.sel;
      const r = RESORTS[ri]!;
      const sum = st.summits[ri]!;
      const base = st.bases[ri]!;
      const s = st.scores[ri]?.[st.days.indexOf(d)] ?? R.scoreDay(sum, d, st.factors);
      const from = startOfDay(d - 12 * HOUR);
      const to = startOfDay(d + 36 * HOUR);
      const [a, b] = windowIdx(sum.times, from, to);
      const times = sum.times.slice(a, b);
      const cursor = ctx.scrubber.value;
      const onPick = (t: number) => ctx.scrubber.set(t);
      const nine = R.atHour(d, 9);
      const at = (p: R.PointSeries, arr: (number | null)[], t: number) => {
        const i = p.times.indexOf(t);
        return i < 0 ? null : (arr[i] ?? null);
      };
      const temp9 = at(sum, sum.temp, nine);
      const fz9 = at(sum, sum.freezingFt, nine);
      const sDepth = R.depthSeries(sum).slice(a, b);
      const bDepth = R.depthSeries(base).slice(a, b);
      const line = R.snowLine(sum.freezingFt).slice(a, b);
      const lastChair = { from: R.atHour(from, 16), to: nine, color: COLORS.snow };
      const lifts = { from: nine, to: R.atHour(d, 13), color: COLORS.marginal };

      const stats = h('div', { class: 'stat-grid' },
        stat(s.fresh.hours ? R.inchText(s.fresh.depth) : '–', `fresh since 16:00${s.fresh.ratio ? ` · ≈${Math.round(s.fresh.ratio)}:1` : ''}`),
        stat(s.gustMax == null ? '–' : `${Math.round(s.gustMax)} mph`, 'ridge gust 09–13', s.hold === 'upper' ? COLORS.over : s.hold === 'holds' ? COLORS.marginal : undefined),
        stat(s.visAt10 == null ? '–' : s.visAt10 >= 10 ? '10+ mi' : `${s.visAt10.toFixed(1)} mi`, 'visibility 10:00', s.visPoor ? COLORS.over : undefined),
        stat(temp9 == null ? '–' : `${Math.round(temp9)}°F`, 'summit temp 09:00'),
        stat(fz9 == null ? '–' : ft(Math.max(0, fz9 - R.SNOW_LINE_BELOW_FZ_FT)), 'snow line 09:00'),
        stat(R.inchText(s.storm48), 'summit, 48 h to 09:00'),
      );

      return [
        h('div', { class: 'k' }, `${r.name} · ${dayDate(d)} · ${R.TAG_LABEL[s.tag]}`),
        h('p', { class: 'small', style: { margin: '0 0 8px' } }, capital(R.reasons(s, st.factors).join(' · ')) + '.'),
        stats,
        h('div', { class: 'k' }, 'Snowfall by hour (in, est.)'),
        timeChart({
          times, cursor, onPick, now: true, height: 110, yMin: 0, yUnit: 'in',
          bands: [lastChair],
          series: [
            { values: sDepth, color: COLORS.snow, bars: true, label: 'Summit' },
            { values: bDepth, color: BASE_COLOR, bars: true, opacity: 0.75, label: 'Base' },
          ],
          ariaLabel: 'Hourly snowfall at summit and base',
        }),
        h('div', { class: 'legend-row' },
          h('span', null, h('i', { style: { background: COLORS.snow } }), `Summit ${ft(r.summitFt)}`),
          h('span', null, h('i', { style: { background: BASE_COLOR } }), `Base ${ft(r.baseFt)}`),
          h('span', null, h('i', { style: { background: COLORS.snow, opacity: '0.3' } }), 'Since last chair'),
        ),
        h('div', { class: 'k' }, 'Snow line vs the mountain (ft)'),
        timeChart({
          times, cursor, onPick, now: true, height: 110, yUnit: 'ft',
          series: [{ values: line, color: COLORS.marginal, label: 'Snow line' }],
          thresholds: [
            { y: r.summitFt, label: `Summit ${ft(r.summitFt)}`, color: COLORS.snow },
            { y: r.baseFt, label: `Base ${ft(r.baseFt)}`, color: BASE_COLOR },
          ],
          ariaLabel: 'Snow line against base and summit elevations',
        }),
        h('p', { class: 'note' }, `Snow line ≈ freezing level − ${R.SNOW_LINE_BELOW_FZ_FT.toLocaleString('en-US')} ft. Below the base line it snows top to bottom; above the summit line it rains.`),
        h('div', { class: 'k' }, 'Ridge wind (mph)'),
        timeChart({
          times, cursor, onPick, now: true, height: 110, yMin: 0, yUnit: 'mph',
          bands: [lifts],
          series: [
            { values: sum.wind.slice(a, b), color: COLORS.wind, label: 'Wind' },
            { values: sum.gust.slice(a, b), color: GUST_COLOR, dash: '4 3', label: 'Gust' },
          ],
          thresholds: [
            { y: R.HOLD_MPH, label: `Holds ${R.HOLD_MPH}`, color: COLORS.marginal },
            { y: R.UPPER_HOLD_MPH, label: `Upper lifts ${R.UPPER_HOLD_MPH}`, color: COLORS.over },
          ],
          ariaLabel: 'Summit wind and gusts',
        }),
        h('div', { class: 'legend-row' },
          h('span', null, h('i', { style: { background: COLORS.wind } }), 'Wind 10 m'),
          h('span', null, h('i', { style: { background: GUST_COLOR } }), 'Gust'),
          h('span', null, h('i', { style: { background: COLORS.marginal, opacity: '0.3' } }), 'Lifts 09–13'),
        ),
        h('div', { class: 'k' }, 'Summit temperature (°F)'),
        timeChart({
          times, cursor, onPick, now: true, height: 90, yUnit: '°F',
          series: [{ values: sum.temp.slice(a, b), color: COLORS.text, label: 'Summit' }, { values: base.temp.slice(a, b), color: BASE_COLOR, width: 1.2, label: 'Base' }],
          thresholds: [{ y: 32, label: '32°', color: COLORS.water }],
          ariaLabel: 'Summit and base temperature',
        }),
        h('p', { class: 'note' }, `Cursor ${dayHm(cursor)}. Click a chart to move the time.`),
      ];
    }

    function renderTotals(): HTMLElement {
      if (st.forecastErr) return unavailable('Storm totals', st.forecastErr);
      if (!st.summits || !st.bases) return skeleton(140);
      const now = Date.now();
      const to = now + 72 * HOUR;
      return h('div', null,
        h('table', { class: 'tbl' },
          h('thead', null, h('tr', null, h('th', null, 'Resort'), h('th', null, 'Base'), h('th', null, 'Summit'), h('th', null, 'Water'))),
          h('tbody', null, RESORTS.map((r, i) => {
            const b = R.totalBetween(st.bases![i]!, now, to);
            const s = R.totalBetween(st.summits![i]!, now, to);
            const tr = h('tr', { class: `clickable${st.sel?.resort === i ? ' sel' : ''}` },
              h('td', null, r.short),
              h('td', { class: 'mono' }, R.inchText(b.depth)),
              h('td', { class: 'mono' }, R.inchText(s.depth)),
              h('td', { class: 'mono' }, `${s.water.toFixed(2)} in`),
            );
            tr.addEventListener('click', () => select(i, st.sel?.day ?? st.days[0]!));
            return tr;
          })),
        ),
        h('p', { class: 'note' }, 'Next 72 h. Snow at base and summit elevations at the estimated ratio; water = all precipitation (rain + snow) at the summit, liquid inches.'),
      );
    }

    function renderAvalanche(): HTMLElement {
      if (st.avyErr) return unavailable('Avalanche danger', st.avyErr);
      if (!st.avy) return skeleton(70);
      const ri = st.sel?.resort ?? 0;
      const zi = st.avy.byResort[ri] ?? -1;
      const z = zi >= 0 ? st.avy.zones[zi] : undefined;
      if (!z) return h('p', { class: 'note' }, `No avalanche center zone covers ${RESORTS[ri]!.name}.`);
      return h('div', { class: 'card' },
        h('div', { class: 'row' },
          h('span', { class: 'pill', style: { background: z.color || '#243044', color: '#0B1019' } }, z.dangerLabel),
          h('b', null, z.name), h('span', { class: 'sp' }), h('span', { class: 'small muted' }, z.center),
        ),
        z.warning ? h('div', { class: 'warn-box small', style: { marginTop: '8px' } }, icon(ICONS.alert, 14), ` ${z.warning}`) : null,
        z.travelAdvice ? h('p', { class: 'small', style: { margin: '8px 0 4px' } }, z.travelAdvice) : null,
        h('p', { class: 'note', style: { margin: '4px 0' } },
          h('strong', null, "The avalanche center's forecast is the authority. "),
          'Ratings cover backcountry terrain outside ski area boundaries; read the full forecast before leaving the resort.'),
        renderZoneForecast(st.avy.ids[ri] ?? null),
        z.link ? h('a', { class: 'btn small', href: z.link, target: '_blank', rel: 'noopener' }, 'Read the forecast ', icon(ICONS.external, 12)) : null,
      );
    }

    /** Danger by elevation, problems and bottom line; fetched once per zone on demand. */
    function renderZoneForecast(id: { center: string; zone: string | number } | null): HTMLElement | null {
      if (!id) return null;
      const key = `${id.center}/${id.zone}`;
      const fc = st.zoneFc.get(key);
      if (fc === undefined) {
        st.zoneFc.set(key, 'loading');
        const label = `Avalanche forecast ${id.center}`;
        const done = ctx.loads.start(label);
        zoneForecast(id.center, id.zone, ctx.signal).then(
          ({ forecast, meta }) => {
            st.zoneFc.set(key, forecast);
            done(meta);
            renderWhy();
          },
          (e) => {
            if (isAbort(e)) return;
            st.zoneFc.set(key, { error: errText(e) });
            ctx.loads.fail(label, e);
            renderWhy();
          },
        );
      }
      if (fc === undefined || fc === 'loading') return skeleton(60);
      if ('error' in fc) return unavailable('Danger by elevation', fc.error);
      const days = fc.danger.filter((x) => x.day === 'current' || x.day === 'tomorrow');
      const bottom = fc.bottomLineHtml ? new DOMParser().parseFromString(fc.bottomLineHtml, 'text/html').body.textContent?.trim() : '';
      const cell = (v: number) => h('td', { style: { background: DANGER_COLORS[v], color: v >= 4 ? '#fff' : '#0B1019', fontWeight: '600' } }, `${v || '–'} ${DANGER_LABELS[v] ?? ''}`);
      return h('div', { style: { marginTop: '8px' } },
        days.length
          ? h('table', { class: 'matrix' },
            h('thead', null, h('tr', null, h('th', { class: 'left' }, ''), days.map((x) => h('th', null, x.day === 'current' ? 'Today' : 'Tomorrow')))),
            h('tbody', null, (['upper', 'middle', 'lower'] as const).map((band) =>
              h('tr', null, h('td', { class: 'left small' }, BAND_LABELS[band]), days.map((x) => cell(x[band]))))),
          )
          : null,
        fc.problems.length ? h('p', { class: 'small', style: { margin: '6px 0 0' } }, h('span', { class: 'muted' }, 'Problems: '), fc.problems.join(', ')) : null,
        bottom ? h('p', { class: 'small', style: { margin: '6px 0 0' } }, bottom.length > 420 ? `${bottom.slice(0, 420)}…` : bottom) : null,
        fc.published ? h('p', { class: 'note', style: { margin: '4px 0' } }, `Issued ${dayHm(fc.published)}${fc.expires ? ` · expires ${dayHm(fc.expires)}` : ''}`) : null,
      );
    }

    function renderChains(): HTMLElement {
      const ri = st.sel?.resort ?? 0;
      const r = RESORTS[ri]!;
      const rows = r.routes.map((route) => {
        const err = st.chainErr.get(route.district);
        if (err) return unavailable(`${route.route} chain controls`, err);
        const stations = st.chains.get(route.district);
        if (!stations) return skeleton(28);
        const sm = summarizeRoute(stations, route);
        if (sm.stations === 0) return h('p', { class: 'note' }, `${route.route}: no Caltrans chain-control stations reported on this stretch.`);
        const color = sm.rank >= 3 ? COLORS.over : sm.rank >= 1 ? COLORS.marginal : COLORS.go;
        return h('div', { style: { margin: '4px 0 8px' } },
          h('div', { class: 'row' }, h('b', null, route.route), h('span', { style: { color, fontWeight: '600' } }, sm.label)),
          sm.controls.length
            ? h('ul', { class: 'small', style: { margin: '4px 0 0', paddingLeft: '18px' } },
              sm.controls.slice(0, 6).map((c) => h('li', null, `${c.name}${c.direction ? ` (${c.direction.toLowerCase()})` : ''}: ${c.status}`, c.since ? h('span', { class: 'dim' }, ` since ${c.since}`) : null)))
            : null,
        );
      });
      return h('div', null,
        rows,
        r.routeNote ? h('p', { class: 'note' }, r.routeNote) : null,
        h('p', { class: 'note' }, 'Current Caltrans status on the approach, not a forecast. ',
          h('a', { href: 'https://roads.dot.ca.gov/', target: '_blank', rel: 'noopener' }, 'Caltrans QuickMap & road info')),
      );
    }

    function renderWhy(): void {
      const r = st.sel ? RESORTS[st.sel.resort] : undefined;
      if (r && st.sel) ctx.panel.setTitle(snow.name, `${r.name} · ${dayDate(st.sel.day)} — ${snow.question}`);
      fill(
        ctx.panel.why,
        h('div', { class: 'k' }, 'Pow grid · next 7 days'),
        renderGrid(),
        renderDetail(),
        h('div', { class: 'k' }, 'Storm totals'),
        renderTotals(),
        h('div', { class: 'k' }, `Avalanche center${r ? ` · ${r.name}` : ''}`),
        renderAvalanche(),
        h('div', { class: 'k' }, `Getting there · chain controls${r ? ` · ${r.name}` : ''}`),
        renderChains(),
      );
    }

    function renderMarkers(): void {
      const now = Date.now();
      RESORTS.forEach((r, i) => {
        const el = markerEls[i]!;
        el.classList.toggle('sel', st.sel?.resort === i);
        const dot = el.querySelector('.dot') as HTMLElement | null;
        const b = el.querySelector('b');
        if (!st.summits) {
          if (b) b.textContent = st.forecastErr ? '–' : '…';
          return;
        }
        const next48 = R.totalBetween(st.summits[i]!, now, now + 48 * HOUR).depth;
        if (b) b.textContent = R.inchText(next48);
        const di = st.sel ? st.days.indexOf(st.sel.day) : 0;
        const s = st.scores[i]?.[Math.max(0, di)];
        if (dot) dot.style.background = s ? TAG_COLOR[s.tag] : COLORS.nogo;
        el.title = `${r.name}: ${R.inchText(next48)} at the summit in the next 48 h${s ? ` · ${dayDate(s.day)} ${R.TAG_LABEL[s.tag]}` : ''}`;
      });
    }

    function renderRaw(): void {
      const rows = RESORTS.map((r, i) => {
        const bs = st.raw?.[2 * i]?.hourly.elevation;
        const ss = st.raw?.[2 * i + 1]?.hourly.elevation;
        const modelSum = st.raw?.[2 * i + 1]?.daily.values.snowfall_sum?.reduce<number>((acc, v) => acc + (v ?? 0), 0);
        return h('tr', null,
          h('td', null, r.name),
          h('td', { class: 'mono' }, `${num(r.lat, 3)}, ${num(r.lon, 3)}`),
          h('td', { class: 'mono' }, `${ft(r.baseFt)}${bs != null ? ` (${Math.round(bs)} m)` : ''}`),
          h('td', { class: 'mono' }, `${ft(r.summitFt)}${ss != null ? ` (${Math.round(ss)} m)` : ''}`),
          h('td', { class: 'mono' }, modelSum == null ? '–' : `${modelSum.toFixed(1)} in`),
        );
      });
      fill(
        ctx.panel.raw,
        h('div', { class: 'k' }, 'Model'),
        h('p', { class: 'note' },
          'Open-Meteo best_match (its blend of NOAA HRRR/NBM/GFS and ECMWF for this area), hourly, 1 past day + 7 forecast days, in ONE request with two points per resort. ',
          'Each point passes an elevation (base or summit), so Open-Meteo re-downscales temperature, and with it rain/snow and snowfall, from the model grid cell to that height with a lapse rate. Wind and visibility are the grid cell’s.'),
        h('p', { class: 'note' },
          `Open-Meteo snowfall uses a fixed 7:1 snow-to-water ratio. This view re-estimates depth per hour as water × a temperature ratio: ${R.RATIO_RULE}. `,
          'Wind converted from knots (× 1.151). Visibility and freezing level as answered (ft).'),
        h('table', { class: 'tbl' },
          h('thead', null, h('tr', null, h('th', null, 'Resort'), h('th', null, 'Lat, lon'), h('th', null, 'Base'), h('th', null, 'Summit'), h('th', null, 'Model snow 7 d'))),
          h('tbody', null, rows),
        ),
        h('p', { class: 'note' }, 'Model snow 7 d = Open-Meteo daily snowfall_sum at the summit (7:1, UTC days, includes the past day).'),
        h('div', { class: 'k' }, 'Sources'),
        h('ul', { class: 'small', style: { paddingLeft: '18px', margin: '0' } },
          h('li', null, h('a', { href: 'https://open-meteo.com/en/docs', target: '_blank', rel: 'noopener' }, 'Open-Meteo forecast API'), ' (best_match, elevation downscaling)'),
          h('li', null, h('a', { href: AVY_LINK, target: '_blank', rel: 'noopener' }, 'avalanche.org'), ' danger map layer (api.avalanche.org/v2/public/products/map-layer)'),
          ...([3, 10, 9] as District[]).map((dd) => h('li', null, h('a', { href: chainUrl(dd), target: '_blank', rel: 'noopener' }, `Caltrans chain controls D${dd}`), ' (CWWP2)')),
          h('li', null, h('a', { href: 'https://mesonet.agron.iastate.edu/ogc/', target: '_blank', rel: 'noopener' }, 'IEM NEXRAD mosaic'), ' radar tiles'),
        ),
      );
    }

    function renderAll(): void {
      renderAnswer();
      renderWhy();
      renderMarkers();
      renderRaw();
    }

    renderAll();

    // ── Loads, all in parallel ──
    const forecastP = (async () => {
      const done = ctx.loads.start('Snow forecast');
      try {
        const res = await forecastMulti({
          points: RESORTS.flatMap((r: Resort) => [
            { lat: r.lat, lon: r.lon, elevation: ftToM(r.baseFt) },
            { lat: r.lat, lon: r.lon, elevation: ftToM(r.summitFt) },
          ]),
          hourly: HOURLY,
          daily: ['snowfall_sum'],
          forecastDays: 7,
          pastDays: 1,
          model: 'best_match',
          signal: ctx.signal,
        });
        if (res.length < RESORTS.length * 2) throw new Error('Open-Meteo answered fewer points than asked');
        st.raw = res;
        st.bases = RESORTS.map((_, i) => R.toPointSeries(res[2 * i]!.hourly));
        st.summits = RESORTS.map((_, i) => R.toPointSeries(res[2 * i + 1]!.hourly));
        const now = Date.now();
        st.days = R.forecastDays(st.summits[0]!.times, now);
        rescore();
        const pick = R.bestPick(st.scores, now);
        st.sel = pick ? { resort: pick.resort, day: pick.score.day } : { resort: 0, day: st.days[0] ?? startOfDay(now) };
        const times = st.summits[0]!.times;
        ctx.scrubber.configure({ start: startOfDay(now), end: times[times.length - 1]!, stepMs: HOUR, value: Math.max(now, R.atHour(st.sel.day, 9)) });
        done(res[0]!.hourly.meta);
      } catch (e) {
        if (isAbort(e)) return;
        st.forecastErr = errText(e);
        ctx.loads.fail('Snow forecast', e);
      }
      renderAll();
    })();

    const avyP = (async () => {
      const done = ctx.loads.start('Avalanche danger');
      try {
        const { geojson, zones, meta } = await avalancheZones(ctx.signal);
        const byResort = RESORTS.map((r) => zoneAt(geojson, r.lon, r.lat));
        const ids = byResort.map((zi) => {
          const f = zi >= 0 ? geojson.features[zi] : undefined;
          const center = (f?.properties as { center_id?: string } | null)?.center_id;
          return f && center && f.id != null ? { center, zone: f.id } : null;
        });
        st.avy = { zones, byResort, ids };
        try {
          ctx.layers.addSource('snow-avy', { type: 'geojson', data: geojson });
          const vis = avyOn ? 'visible' : 'none';
          ctx.layers.addLayer({
            id: 'snow-avy-fill', type: 'fill', source: 'snow-avy',
            paint: { 'fill-color': ['coalesce', ['get', 'color'], '#64748B'], 'fill-opacity': 0.35 },
            layout: { visibility: vis },
          }, firstSymbol);
          ctx.layers.addLayer({
            id: 'snow-avy-line', type: 'line', source: 'snow-avy',
            paint: { 'line-color': ['coalesce', ['get', 'color'], '#64748B'], 'line-width': 1.2, 'line-opacity': 0.9 },
            layout: { visibility: vis },
          }, firstSymbol);
        } catch (err) {
          console.warn('Snow: avalanche map layer unavailable', err);
        }
        done(meta);
      } catch (e) {
        if (isAbort(e)) return;
        st.avyErr = errText(e);
        ctx.loads.fail('Avalanche danger', e);
      }
      renderWhy();
    })();

    const districts = [...new Set(RESORTS.flatMap((r) => r.routes.map((x) => x.district)))];
    const chainP = districts.map(async (dd) => {
      const label = `Caltrans chains D${dd}`;
      const done = ctx.loads.start(label);
      try {
        const { stations, meta } = await chainControls(dd, ctx.signal);
        st.chains.set(dd, stations);
        done(meta);
      } catch (e) {
        if (isAbort(e)) return;
        st.chainErr.set(dd, errText(e));
        ctx.loads.fail(label, e);
      }
      renderWhy();
    });

    void Promise.allSettled([forecastP, avyP, ...chainP]);
  },
};

function stat(value: string, label: string, color?: string): HTMLElement {
  return h('div', { class: 'stat' }, h('b', { style: color ? { color } : null }, value), h('span', null, label));
}

function capital(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}
