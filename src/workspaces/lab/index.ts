/**
 * Lab · Forecast Workbench: compare the raw guidance at one point.
 *
 * Six deterministic models side by side (Open-Meteo), the GEFS plume, the
 * nearest NWS station's last 48 h scored against each model, and a Skew-T
 * from HRRR/GFS pressure levels. Everything renders as each source lands.
 */

import type { Workspace, WorkspaceContext } from '../../app/workspace.js';
import { ICONS, h, s, fill, icon } from '../../app/dom.js';
import { COLORS, timeChart, type LineSeries } from '../../app/charts.js';
import { dayHm, distanceKm, floorHour, num, pad2 } from '../../app/format.js';
import { load, save } from '../../app/store.js';
import { compareModels, ensemble, indexAt, type EnsembleSeries, type ModelId, type MultiModelSeries } from '../../data/openMeteo.js';
import { recentObservations, type Observation } from '../../data/nws.js';
import type { FetchMeta } from '../../data/http.js';
import {
  LAB_MODELS, VARIABLES, agreement, alignByTime, ensembleAt, ensembleSeries, fmt, fmtDiff, labHash, matchObs, mean,
  modelDef, parseHashPoint, soundingAt, toCsv, varDef, verify,
  type LabModelId, type ModelDef, type VarDef, type VarId,
} from './rules.js';
import { latestRun, nearestStation, soundings, type RunInfo, type SoundingModel, type Soundings, type StationInfo } from './data.js';
import { plumeChart, skewT } from './charts.js';

const HOUR = 3600_000;
const KOAK = { lat: 37.7213, lon: -122.2208, name: 'Oakland airport (KOAK)', named: true };
const ENS_VARS = ['wind_speed_10m', 'temperature_2m'] as const;
const CLASSIC = './classic.html';

interface LabPoint {
  lat: number;
  lon: number;
  name: string;
  /** False for a clicked point still waiting for a place name. */
  named: boolean;
}

type Slot<T> = { status: 'loading' } | { status: 'ok'; value: T } | { status: 'error'; message: string };

/*
 * Shared links carry the point as "#/lab?lat=..&lon=..". The shell rewrites
 * the hash to "#/lab" before mounting, so read it here first: once at load
 * and on every hashchange (this listener is registered before the shell's).
 */
let pendingHashPoint: { lat: number; lon: number } | null = null;
let onHashPoint: ((p: { lat: number; lon: number }) => void) | null = null;
if (typeof window !== 'undefined' && typeof location !== 'undefined') {
  const read = () => (/^#\/?lab(\?|$)/.test(location.hash) ? parseHashPoint(location.hash) : null);
  pendingHashPoint = read();
  window.addEventListener('hashchange', () => {
    const p = read();
    if (!p) return;
    if (onHashPoint) onHashPoint(p);
    else pendingHashPoint = p;
  });
}

const coordName = (lat: number, lon: number) => `${lat.toFixed(3)}, ${lon.toFixed(3)}`;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isAbort = (e: unknown) => (e as Error)?.name === 'AbortError';
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const utcRun = (t: number) => {
  const d = new Date(t);
  return `${pad2(d.getUTCHours())}Z ${d.getUTCDate()} ${MON[d.getUTCMonth()]}`;
};
const utcHm = (t: number) => `${pad2(new Date(t).getUTCHours())}:${pad2(new Date(t).getUTCMinutes())}Z`;

function lineSample(m: Pick<ModelDef, 'color' | 'dash'>, w = 18): SVGSVGElement {
  return s('svg', { width: w, height: 8, viewBox: `0 0 ${w} 8`, 'aria-hidden': 'true', style: { flex: 'none' } },
    s('line', { x1: 0, x2: w, y1: 4, y2: 4, stroke: m.color, 'stroke-width': 2.4, 'stroke-dasharray': m.dash }));
}

function skeleton(height = 80): HTMLElement {
  return h('div', { class: 'skeleton', style: { height: `${height}px` } });
}

function unavailable(what: string, message: string): HTMLElement {
  return h('div', { class: 'warn-box', style: { fontSize: '12px' } }, `${what} unavailable: ${message}`);
}

export const lab: Workspace = {
  id: 'lab',
  name: 'Lab · Forecast Workbench',
  short: 'Lab',
  color: '#F472B6',
  icon: ICONS.lab,
  question: 'Let me see the raw guidance, compare it, and make my own call.',
  mount(ctx: WorkspaceContext) {
    // ── State ──
    const validVar = (v: string): v is VarId => VARIABLES.some((d) => d.id === v);
    const validModel = (m: string): m is LabModelId => LAB_MODELS.some((d) => d.id === m);
    let vars: VarId[] = load<string[]>('lab:vars', ['wind', 'gust', 'temp']).filter(validVar);
    if (!vars.length) vars = ['wind'];
    let models: LabModelId[] = load<string[]>('lab:models', LAB_MODELS.map((m) => m.id)).filter(validModel);
    if (!models.length) models = LAB_MODELS.map((m) => m.id);
    let primary: VarId = load<string>('lab:primary', vars[0]!) as VarId;
    if (!vars.includes(primary)) primary = vars[0]!;

    let point: LabPoint;
    if (pendingHashPoint) {
      point = { ...pendingHashPoint, name: coordName(pendingHashPoint.lat, pendingHashPoint.lon), named: false };
      pendingHashPoint = null;
    } else {
      const saved = load<LabPoint>('lab:point', KOAK);
      point = Number.isFinite(saved?.lat) && Number.isFinite(saved?.lon) ? saved : KOAK;
    }

    let cmp: Slot<MultiModelSeries> = { status: 'loading' };
    let ens: Slot<EnsembleSeries & { stats: Record<string, ReturnType<typeof ensembleSeries>> }> = { status: 'loading' };
    let obs: Slot<{ station: StationInfo; list: Observation[] }> = { status: 'loading' };
    let snd: Slot<Soundings> = { status: 'loading' };
    let station: StationInfo | null = null;
    let pointMetas: FetchMeta[] = [];
    const runs = new Map<string, RunInfo | 'error'>();
    let skewModel: SoundingModel = 'gfs_hrrr';
    let obsAligned: { wind: (number | null)[]; temp: (number | null)[]; gust: (number | null)[] } | null = null;
    let seq = 0;
    let pointAbort: AbortController | null = null;
    const markers: ReturnType<typeof ctx.layers.marker>[] = [];

    // ── Panel skeleton ──
    const pointLabel = h('div', { style: { minWidth: '0' } });
    const homeBtn = h('button', { class: 'btn small', onclick: () => setPoint({ lat: ctx.home.lat, lon: ctx.home.lon, name: ctx.home.name, named: true }, true) }, icon(ICONS.pin, 13), 'Use home');
    const csvBtn = h('button', { class: 'btn small', onclick: () => exportCsv(), disabled: true }, 'Export CSV');
    const linkBtn = h('button', { class: 'btn small', onclick: () => void copyLink() }, 'Copy link');
    const linkNote = h('div', { class: 'note' });
    const varChips = h('div', { class: 'row wrap', role: 'group', 'aria-label': 'Variables' });
    const modelChips = h('div', { class: 'row wrap', role: 'group', 'aria-label': 'Models' });
    fill(
      ctx.panel.controls,
      h('div', { class: 'row' }, icon(ICONS.pin, 15, COLORS.lab), pointLabel, h('div', { class: 'sp' }), homeBtn),
      h('div', { class: 'note' }, 'Click the map to move the point.'),
      varChips,
      modelChips,
      h('div', { class: 'row wrap' }, csvBtn, linkBtn),
      linkNote,
    );

    const legend = h('div', { class: 'legend-row' });
    const tableEl = h('div');
    const chartsEl = h('div');
    const plumeEl = h('div');
    const skewEl = h('div');
    const verifEl = h('div');
    fill(ctx.panel.why, legend, tableEl, chartsEl, plumeEl, verifEl, skewEl);

    // ── Controls ──
    function renderChips(): void {
      fill(
        varChips,
        VARIABLES.map((d) =>
          h('button', {
            class: `chip${vars.includes(d.id) ? ' on' : ''}`,
            'aria-pressed': String(vars.includes(d.id)),
            onclick: () => {
              if (vars.includes(d.id)) {
                if (vars.length === 1) return;
                vars = vars.filter((v) => v !== d.id);
              } else vars = VARIABLES.filter((x) => x.id === d.id || vars.includes(x.id)).map((x) => x.id);
              if (!vars.includes(primary)) primary = vars[0]!;
              save('lab:vars', vars);
              save('lab:primary', primary);
              renderChips();
              renderView();
            },
          }, d.label),
        ),
      );
      fill(
        modelChips,
        LAB_MODELS.map((m) =>
          h('button', {
            class: `chip${models.includes(m.id) ? ' on' : ''}`,
            'aria-pressed': String(models.includes(m.id)),
            onclick: () => {
              if (models.includes(m.id)) {
                if (models.length === 1) return;
                models = models.filter((x) => x !== m.id);
              } else models = LAB_MODELS.filter((x) => x.id === m.id || models.includes(x.id)).map((x) => x.id);
              save('lab:models', models);
              renderChips();
              renderView();
            },
          }, lineSample(m, 14), m.label),
        ),
      );
      fill(
        legend,
        models.map((id) => h('span', { class: 'row', style: { gap: '4px' } }, lineSample(modelDef(id)), modelDef(id).label)),
        obs.status === 'ok' ? h('span', { class: 'row', style: { gap: '4px' } }, lineSample({ color: '#FFFFFF' }), `Obs ${obs.value.station.id}`) : null,
      );
    }

    function renderPointLabel(): void {
      fill(pointLabel, h('strong', null, point.name), h('div', { class: 'note mono' }, coordName(point.lat, point.lon)));
      ctx.panel.setTitle('Lab · Forecast Workbench', `${point.name} · ${coordName(point.lat, point.lon)}`);
    }

    // ── Time helpers ──
    /** Index into the comparison times for the cursor, or -1 when out of range. */
    function cursorIndex(times: number[]): number {
      const i = indexAt(times, ctx.scrubber.value);
      return i >= 0 && Math.abs(times[i]! - ctx.scrubber.value) <= HOUR ? i : -1;
    }

    function ensIndex(t: number): number {
      if (ens.status !== 'ok') return -1;
      const i = indexAt(ens.value.times, t);
      return i >= 0 && ens.value.times[i] === t ? i : -1;
    }

    // ── Answer ──
    function renderAnswer(): void {
      const def = varDef(primary);
      const box = ctx.panel.answer;
      box.style.borderTopColor = '';
      if (cmp.status === 'loading') return fill(box, h('div', { class: 'k' }, def.label), skeleton(56));
      if (cmp.status === 'error') return fill(box, unavailable('Model comparison', cmp.message));
      const c = cmp.value;
      const i = cursorIndex(c.times);
      if (i < 0) return fill(box, h('div', { class: 'k' }, def.label), h('div', { class: 'headline' }, 'Outside the forecast range'), h('p', null, 'Move the time slider into the shaded model period.'));
      const t = c.times[i]!;
      const a = agreement(models.map((m) => ({ label: modelDef(m).label, value: c.models[m]?.[def.key]?.[i] ?? null })), def);
      box.style.borderTopColor = a.kind === 'agree' ? COLORS.go : a.kind === 'split' ? COLORS.marginal : COLORS.nogo;

      let gefs: string;
      const ei = ensIndex(t);
      if (!(ENS_VARS as readonly string[]).includes(def.key)) gefs = 'GEFS spread is shown for wind and temperature only.';
      else if (ens.status === 'loading') gefs = 'GEFS spread loading…';
      else if (ens.status === 'error') gefs = `GEFS unavailable: ${ens.message}`;
      else if (ei < 0) gefs = 'GEFS does not cover this hour.';
      else {
        const st = ensembleAt(ens.value.members[def.key] ?? [], ei);
        gefs = st
          ? `GEFS 10–90th percentile ${num(st.p10, def.digits)}–${fmt(st.p90, def)}, mean ${fmt(st.mean, def)} (${st.n} members).`
          : 'GEFS has no value at this hour.';
      }
      let observed: string | null = null;
      if (obsAligned && obs.status === 'ok' && (def.id === 'wind' || def.id === 'temp' || def.id === 'gust')) {
        const o = obsAligned[def.id][i];
        if (o != null) observed = `Observed at ${obs.value.station.id}: ${fmt(o, def)}.`;
      }
      fill(
        box,
        h('div', { class: 'k' }, `${def.label} · ${dayHm(t)}`),
        h('div', { class: 'headline' }, a.text),
        h('p', null, gefs, observed ? ` ${observed}` : ''),
        h('p', { class: 'note' }, `“Agree” = all ${a.n} shown models within ${fmt(def.tol, def)} of each other.`),
      );
    }

    // ── Why: values table ──
    function renderTable(): void {
      const def = varDef(primary);
      if (cmp.status !== 'ok') return fill(tableEl, cmp.status === 'loading' ? skeleton(120) : null);
      const c = cmp.value;
      const i = cursorIndex(c.times);
      if (i < 0) return fill(tableEl);
      const t = c.times[i]!;
      const vals = models.map((m) => ({ m, v: c.models[m]?.[def.key]?.[i] ?? null }));
      const ei = ensIndex(t);
      const st = ens.status === 'ok' && ei >= 0 && (ENS_VARS as readonly string[]).includes(def.key) ? ensembleAt(ens.value.members[def.key] ?? [], ei) : null;
      const ref = st ? st.mean : mean(vals.map((x) => x.v));
      const refLabel = st ? 'Δ GEFS mean' : 'Δ model mean';
      const o = obsAligned && (def.id === 'wind' || def.id === 'temp' || def.id === 'gust') ? obsAligned[def.id][i] : null;
      fill(
        tableEl,
        h('div', { class: 'k' }, `${def.label} at ${dayHm(t)}`),
        h('table', { class: 'tbl' },
          h('thead', null, h('tr', null, h('th', null, 'Model'), h('th', null, 'Value'), h('th', null, refLabel))),
          h('tbody', null,
            vals.map(({ m, v }) => h('tr', null,
              h('td', null, h('span', { class: 'row', style: { gap: '6px' } }, lineSample(modelDef(m)), modelDef(m).label)),
              h('td', { class: 'mono' }, fmt(v, def)),
              h('td', { class: 'mono' }, v == null || ref == null ? '–' : fmtDiff(v - ref, def)))),
            st ? h('tr', null, h('td', null, `GEFS mean (${st.n})`), h('td', { class: 'mono' }, fmt(st.mean, def)), h('td', { class: 'mono muted' }, `10–90%: ${num(st.p10, def.digits)}–${num(st.p90, def.digits)}`)) : null,
            o != null && obs.status === 'ok' ? h('tr', null, h('td', null, `Observed ${obs.value.station.id}`), h('td', { class: 'mono' }, fmt(o, def)), h('td', { class: 'mono' }, ref == null ? '–' : fmtDiff(o - ref, def))) : null,
          ),
        ),
      );
    }

    // ── Why: meteograms ──
    function renderCharts(): void {
      if (cmp.status === 'loading') return fill(chartsEl, vars.map(() => skeleton(110)));
      if (cmp.status === 'error') return fill(chartsEl);
      const c = cmp.value;
      const pick = (t: number) => ctx.scrubber.set(t);
      fill(
        chartsEl,
        vars.map((id) => {
          const def = varDef(id);
          const series: LineSeries[] = models.map((m) => ({ values: c.models[m]?.[def.key] ?? [], color: modelDef(m).color, dash: modelDef(m).dash, label: modelDef(m).label, width: 1.6 }));
          if (obsAligned && (id === 'wind' || id === 'temp' || id === 'gust')) series.push({ values: obsAligned[id], color: '#FFFFFF', width: 2.2, label: 'Observed' });
          const missing = models.filter((m) => !(c.models[m]?.[def.key] ?? []).some((v) => v != null)).map((m) => modelDef(m).label);
          const bounded = id === 'cloud' ? { yMin: 0, yMax: 100 } : id === 'precip' || id === 'cape' ? { yMin: 0 } : {};
          return h('div', null,
            h('button', {
              class: 'k',
              style: { background: 'none', border: '0', padding: '0', cursor: 'pointer', color: id === primary ? COLORS.lab : undefined },
              title: 'Use this variable for the answer and table',
              onclick: () => {
                primary = id;
                save('lab:primary', primary);
                renderView();
              },
            }, id === primary ? `${def.label} ★` : def.label),
            timeChart({ times: c.times, series, cursor: ctx.scrubber.value, now: true, onPick: pick, yUnit: def.unit, height: 110, ariaLabel: `${def.label} by model`, ...bounded }),
            missing.length ? h('div', { class: 'note' }, `No ${def.label.toLowerCase()} from ${missing.join(', ')}.`) : null,
          );
        }),
      );
    }

    // ── Why: GEFS plumes ──
    function renderPlumes(): void {
      if (ens.status === 'loading') return fill(plumeEl, h('div', { class: 'k' }, 'GEFS plume'), skeleton(130));
      if (ens.status === 'error') return fill(plumeEl, h('div', { class: 'k' }, 'GEFS plume'), unavailable('GEFS ensemble', ens.message));
      const e = ens.value;
      const pick = (t: number) => ctx.scrubber.set(t);
      fill(
        plumeEl,
        ENS_VARS.map((key) => {
          const def = VARIABLES.find((v) => v.key === key)!;
          const st = e.stats[key]!;
          return h('div', null,
            h('div', { class: 'k' }, `GEFS plume · ${def.label} (${(e.members[key] ?? []).length} members)`),
            plumeChart({ times: e.times, members: e.members[key] ?? [], mean: st.mean, p10: st.p10, p90: st.p90, color: COLORS.lab, unit: def.unit, cursor: ctx.scrubber.value, onPick: pick, ariaLabel: `GEFS ${def.label} plume` }),
          );
        }),
        h('div', { class: 'note' }, 'Thin lines: members · bold: mean · band: 10–90th percentile.'),
      );
    }

    // ── Why: verification ──
    function renderVerification(): void {
      const head = h('div', { class: 'k' }, 'Verification vs station');
      if (obs.status === 'loading' || cmp.status === 'loading') return fill(verifEl, head, skeleton(100));
      if (obs.status === 'error') return fill(verifEl, head, unavailable('Station observations', obs.message));
      if (cmp.status === 'error' || !obsAligned) return fill(verifEl);
      const c = cmp.value;
      const to = Date.now();
      const from = to - 48 * HOUR;
      const wDef = varDef('wind');
      const tDef = varDef('temp');
      const rows = models.map((m) => ({
        m,
        w: verify(c.times, c.models[m]?.wind_speed_10m ?? [], obsAligned!.wind, from, to),
        t: verify(c.times, c.models[m]?.temperature_2m ?? [], obsAligned!.temp, from, to),
      }));
      const nMax = Math.max(0, ...rows.map((r) => Math.max(r.w.n, r.t.n)));
      const st = obs.value.station;
      fill(
        verifEl,
        h('div', { class: 'k' }, `Verification vs ${st.id} · last 48 h, n = ${nMax} h`),
        h('table', { class: 'tbl' },
          h('thead', null, h('tr', null, h('th', null, 'Model'), h('th', null, 'Wind MAE'), h('th', null, 'Bias'), h('th', null, 'Temp MAE'), h('th', null, 'Bias'), h('th', null, 'n'))),
          h('tbody', null, rows.map((r) => h('tr', null,
            h('td', null, h('span', { class: 'row', style: { gap: '6px' } }, lineSample(modelDef(r.m), 12), modelDef(r.m).label)),
            h('td', { class: 'mono' }, fmt(r.w.mae, { ...wDef, digits: 1 })),
            h('td', { class: 'mono' }, fmtDiff(r.w.bias, { ...wDef, digits: 1 })),
            h('td', { class: 'mono' }, fmt(r.t.mae, { ...tDef, digits: 1 })),
            h('td', { class: 'mono' }, fmtDiff(r.t.bias, { ...tDef, digits: 1 })),
            h('td', { class: 'mono' }, r.w.n === r.t.n ? String(r.w.n) : `${r.w.n}/${r.t.n}`),
          ))),
        ),
        h('p', { class: 'note' },
          `Hourly model values vs the ${st.id} report nearest each hour (±15 min). Bias = model − observed. `,
          'Past hours from Open-Meteo are each model’s short-range forecasts/analyses for that hour (from the runs made just before it), ',
          'not forecasts issued 2 days ago — this measures near-term fit at this point, not day-3 skill.'),
      );
    }

    // ── Why: Skew-T ──
    function renderSkew(): void {
      const head = h('div', { class: 'k' }, 'Sounding (Skew-T)');
      if (snd.status === 'loading') return fill(skewEl, head, skeleton(200));
      if (snd.status === 'error') return fill(skewEl, head, unavailable('Pressure-level sounding', snd.message));
      const sd = snd.value;
      const i = indexAt(sd.times, ctx.scrubber.value);
      const t = sd.times[i];
      const profile = (m: SoundingModel) => (i < 0 ? [] : soundingAt(sd.models[m], i, sd.models[m].surface_pressure?.[i] ?? null));
      let model = skewModel;
      let levels = profile(model);
      let fellBack = false;
      if (levels.length < 3 && model === 'gfs_hrrr') {
        model = 'gfs_global';
        levels = profile(model);
        fellBack = true;
      }
      const label = model === 'gfs_hrrr' ? 'HRRR' : 'GFS';
      const toggle = h('div', { class: 'row' },
        (['gfs_hrrr', 'gfs_global'] as const).map((m) => h('button', {
          class: `chip${skewModel === m ? ' on' : ''}`,
          'aria-pressed': String(skewModel === m),
          onclick: () => {
            skewModel = m;
            renderSkew();
          },
        }, m === 'gfs_hrrr' ? 'HRRR' : 'GFS')));
      if (t == null || levels.length < 3) return fill(skewEl, head, toggle, h('p', { class: 'note' }, 'No sounding at this time.'));
      fill(
        skewEl,
        head,
        toggle,
        skewT(levels, `${label} sounding at ${dayHm(t)}`),
        h('p', { class: 'note' },
          `${label} at ${dayHm(t)}${fellBack ? ' (HRRR has no data at this hour)' : ''}: `,
          h('span', { style: { color: COLORS.over } }, 'temperature'), ', ', h('span', { style: { color: COLORS.go } }, 'dew point'),
          `, ${levels.length} pressure levels from ${levels[0]!.p} to ${levels[levels.length - 1]!.p} hPa (Open-Meteo); dashed lines are dry adiabats.`),
      );
    }

    // ── Raw ──
    function renderRaw(): void {
      const link = (href: string, text: string) => h('a', { href, target: '_blank', rel: 'noopener' }, text);
      const urls = pointMetas.map((m) => h('li', null, h('div', null, m.source), h('a', { class: 'mono', href: m.url, target: '_blank', rel: 'noopener', style: { wordBreak: 'break-all', fontSize: '11px' } }, m.url)));
      const runRows = [...LAB_MODELS.map((m) => ({ label: m.label, metaId: m.metaId })), { label: 'GEFS', metaId: 'ncep_gefs025' }].map(({ label, metaId }) => {
        const r = metaId ? runs.get(metaId) : undefined;
        const txt = !metaId ? 'seamless blend (HRDPS/RDPS/GDPS); run not reported' : r === undefined ? 'loading…' : r === 'error' ? 'unavailable' : `${utcRun(r.init)} run · in at ${utcHm(r.available)}`;
        return h('tr', null, h('td', null, label + (metaId === 'dwd_icon' ? ' (global)' : '')), h('td', { class: 'mono' }, txt));
      });
      const elev = cmp.status === 'ok' && cmp.value.elevation != null ? ` · grid elevation ${num(cmp.value.elevation)} m` : '';
      fill(
        ctx.panel.raw,
        h('div', { class: 'k' }, 'Point'),
        h('p', { class: 'mono' }, `${point.lat.toFixed(4)}, ${point.lon.toFixed(4)}${elev}`),
        h('div', { class: 'k' }, 'Latest model runs'),
        h('table', { class: 'tbl' }, h('tbody', null, runRows)),
        h('p', { class: 'note' }, 'Open-Meteo stitches each series from the newest run of each model; the HRRR line ends ~48 h out. GFS is the pure GFS (gfs_global): Open-Meteo’s “GFS seamless” is HRRR for its first two days over the US.'),
        h('div', { class: 'k' }, 'Station'),
        station
          ? h('p', null, `${station.id} · ${station.name} · ${num(distanceKm(point, station), 1)} km from the point · `,
            link(`https://www.weather.gov/wrh/timeseries?site=${station.id}`, 'NWS time series'), ' · ',
            link(`https://api.weather.gov/stations/${station.id}/observations`, 'API'))
          : h('p', { class: 'note' }, obs.status === 'error' ? `No station: ${obs.message}` : 'Looking up…'),
        h('div', { class: 'k' }, 'Exact requests for this point'),
        urls.length ? h('ul', { style: { paddingLeft: '16px', margin: '0' } }, urls) : h('p', { class: 'note' }, 'Loading…'),
        h('div', { class: 'k' }, 'Full map workbench'),
        h('p', null, h('a', { href: CLASSIC }, 'Open full map workbench (GRIB decode, all HRRR/RRFS/GEFS fields) →')),
      );
    }

    function renderView(): void {
      renderAnswer();
      renderTable();
      renderCharts();
      renderPlumes();
      renderVerification();
      renderSkew();
      renderChips();
      csvBtn.disabled = cmp.status !== 'ok';
    }

    // ── Actions ──
    function exportCsv(): void {
      if (cmp.status !== 'ok') return;
      const c = cmp.value;
      const csv = toCsv(c.times, models.map(modelDef), vars.map(varDef), c.models);
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      const a = h('a', { href: url, download: `spyglass-lab_${point.lat.toFixed(3)}_${point.lon.toFixed(3)}.csv` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }

    async function copyLink(): Promise<void> {
      const url = `${location.origin}${location.pathname}${labHash(point.lat, point.lon)}`;
      try {
        await navigator.clipboard.writeText(url);
        fill(linkNote, 'Link copied.');
      } catch {
        fill(linkNote, 'Copy this link: ', h('span', { class: 'mono', style: { userSelect: 'all', wordBreak: 'break-all' } }, url));
      }
    }

    // ── Map ──
    function placeMarkers(): void {
      for (const m of markers.splice(0)) ctx.layers.removeMarker(m);
      markers.push(ctx.layers.marker([point.lon, point.lat], h('div', { class: 'mk sel' }, h('span', { class: 'dot', style: { background: COLORS.lab } }), point.name)));
      if (station && distanceKm(point, station) > 0.3) {
        markers.push(ctx.layers.marker([station.lon, station.lat], h('div', { class: 'mk' }, h('span', { class: 'dot', style: { background: '#FFFFFF' } }), station.id), { anchor: 'top' }));
      }
    }

    // ── Loading ──
    function setPoint(p: LabPoint, fit: boolean): void {
      point = p;
      save('lab:point', point);
      try {
        history.replaceState(null, '', labHash(point.lat, point.lon));
      } catch {
        // history unavailable: the link button still works
      }
      fill(linkNote);
      loadPoint(fit);
    }

    function loadPoint(fit: boolean): void {
      const my = ++seq;
      pointAbort?.abort();
      const ac = new AbortController();
      pointAbort = ac;
      const signal = ac.signal;
      const { lat, lon } = point;
      cmp = { status: 'loading' };
      ens = { status: 'loading' };
      obs = { status: 'loading' };
      snd = { status: 'loading' };
      station = null;
      obsAligned = null;
      pointMetas = [];
      renderPointLabel();
      placeMarkers();
      if (fit) ctx.layers.fit([[lon, lat]], { maxZoom: 9 });
      renderView();
      renderRaw();

      const live = () => my === seq && !signal.aborted;
      const alignObs = () => {
        if (cmp.status !== 'ok' || obs.status !== 'ok') return;
        const times = cmp.value.times;
        const list = obs.value.list;
        obsAligned = {
          wind: matchObs(times, list.map((o) => ({ time: o.time, value: o.windSpeed }))),
          gust: matchObs(times, list.map((o) => ({ time: o.time, value: o.windGust }))),
          temp: matchObs(times, list.map((o) => ({ time: o.time, value: o.temperature }))),
        };
      };
      const fail = (label: string, e: unknown) => {
        if (isAbort(e) || !live()) return null;
        ctx.loads.fail(label, e);
        return errMsg(e);
      };

      // 1. Six models, all variables, one request (~0.1 s). Fetch all six so chip toggles are instant.
      void (async () => {
        const done = ctx.loads.start('Model compare');
        try {
          const r = await compareModels({ lat, lon, hourly: VARIABLES.map((v) => v.key), pastDays: 2, forecastDays: 7, models: LAB_MODELS.map((m) => m.id) as unknown as ModelId[], signal });
          if (!live()) return;
          done(r.meta);
          cmp = { status: 'ok', value: r };
          pointMetas.push(r.meta);
          if (r.times.length) {
            const now = floorHour(Date.now());
            const v = ctx.scrubber.value;
            const start = r.times[0]!;
            const end = r.times[r.times.length - 1]!;
            ctx.scrubber.configure({ start, end, stepMs: HOUR, value: v >= start && v <= end ? floorHour(v) : now });
          }
          alignObs();
          renderView();
          renderRaw();
        } catch (e) {
          const m = fail('Model compare', e);
          if (m == null) return;
          cmp = { status: 'error', message: m };
          renderView();
        }
      })();

      // 2. GEFS members for wind and temperature.
      void (async () => {
        const done = ctx.loads.start('GEFS ensemble');
        try {
          const r = await ensemble({ lat, lon, hourly: [...ENS_VARS], forecastDays: 7, model: 'gfs025', signal });
          if (!live()) return;
          done(r.meta);
          const stats: Record<string, ReturnType<typeof ensembleSeries>> = {};
          for (const k of ENS_VARS) stats[k] = ensembleSeries(r.members[k] ?? [], r.times.length);
          ens = { status: 'ok', value: { ...r, stats } };
          pointMetas.push(r.meta);
          renderAnswer();
          renderTable();
          renderPlumes();
          renderRaw();
        } catch (e) {
          const m = fail('GEFS ensemble', e);
          if (m == null) return;
          ens = { status: 'error', message: m };
          renderAnswer();
          renderPlumes();
        }
      })();

      // 3. Nearest NWS station, then its last 48 h.
      void (async () => {
        const done = ctx.loads.start('Station obs');
        try {
          const ns = await nearestStation(lat, lon, signal);
          if (!live()) return;
          station = ns.station;
          pointMetas.push(...ns.metas);
          if (!point.named && ns.station.city) {
            point = { ...point, name: `Near ${ns.station.city}`, named: true };
            save('lab:point', point);
            renderPointLabel();
          }
          placeMarkers();
          const list = await recentObservations(ns.station.id, 50, signal);
          if (!live()) return;
          done(ns.metas);
          obs = { status: 'ok', value: { station: ns.station, list } };
          pointMetas.push({ source: 'NWS observations', url: `https://api.weather.gov/stations/${ns.station.id}/observations`, ms: 0, cached: false });
          alignObs();
          renderView();
          renderRaw();
        } catch (e) {
          const m = fail('Station obs', e);
          if (m == null) return;
          obs = { status: 'error', message: m };
          renderVerification();
          renderRaw();
        }
      })();

      // 4. Pressure-level soundings (HRRR + GFS) for the Skew-T.
      void (async () => {
        const done = ctx.loads.start('Soundings');
        try {
          const r = await soundings(lat, lon, signal);
          if (!live()) return;
          done(r.meta);
          snd = { status: 'ok', value: r };
          pointMetas.push(r.meta);
          renderSkew();
          renderRaw();
        } catch (e) {
          const m = fail('Soundings', e);
          if (m == null) return;
          snd = { status: 'error', message: m };
          renderSkew();
        }
      })();
    }

    // Model run times (Raw only), once per visit.
    void (async () => {
      const ids = [...LAB_MODELS.map((m) => m.metaId).filter((x): x is string => !!x), 'ncep_gefs025'];
      const done = ctx.loads.start('Model runs');
      const res = await Promise.allSettled(ids.map((id) => latestRun(id, ctx.signal)));
      if (ctx.signal.aborted) return;
      const metas: FetchMeta[] = [];
      res.forEach((r, k) => {
        runs.set(ids[k]!, r.status === 'fulfilled' ? r.value : 'error');
        if (r.status === 'fulfilled') metas.push(r.value.meta);
      });
      done(metas);
      renderRaw();
    })();

    // ── Wiring ──
    ctx.scrubber.configure({ start: floorHour(Date.now()) - 48 * HOUR, end: floorHour(Date.now()) + 7 * 24 * HOUR, stepMs: HOUR, value: floorHour(Date.now()) });
    const offScrub = ctx.scrubber.onChange(() => {
      renderAnswer();
      renderTable();
      renderCharts();
      renderPlumes();
      renderSkew();
    });
    ctx.setMapClick(({ lat, lon }) => {
      setPoint({ lat, lon, name: coordName(lat, lon), named: false }, false);
      return true;
    });
    onHashPoint = (p) => setPoint({ ...p, name: coordName(p.lat, p.lon), named: false }, true);

    renderChips();
    setPoint(point, true);

    return () => {
      offScrub();
      onHashPoint = null;
      pointAbort?.abort();
    };
  },
};
