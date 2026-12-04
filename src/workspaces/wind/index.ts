/**
 * Wind & Wave · Sessions — a Spot Board with a light "live wind" check.
 *
 * Rows are spots, columns are 09/12/15/18 h for three days, each cell the
 * 3-hour mean wind coloured by the rider's range and the spot's direction
 * window. HRRR (48 h) is the primary model; NBM fills the days beyond it and
 * is the second opinion for "do the models agree?". The selected spot gets
 * session windows, peak, gust factor, kite size, live observations vs the
 * forecast and, at Crissy, the Golden Gate ebb.
 */

import type { Workspace, WorkspaceContext } from '../../app/workspace.js';
import { ICONS, h, fill } from '../../app/dom.js';
import { COLORS, arrow, timeChart, verdictColor } from '../../app/charts.js';
import { compass, dayDate, dayHm, duration, hm, hourOf, kt, num, relative, roughDriveMin, startOfDay } from '../../app/format.js';
import { load, save } from '../../app/store.js';
import { forecastMulti, type ForecastResult } from '../../data/openMeteo.js';
import { recentObservations, type Observation } from '../../data/nws.js';
import { currentEvents, type CurrentEvent } from '../../data/coops.js';
import type { FetchMeta } from '../../data/http.js';
import {
  AGREE_KT, CLEAN_GUST_FACTOR, MARGINAL_DEG, MARGINAL_KT,
  bestBet, cellAverage, ebbPeriods, forecastBias, gustFactor, interpAt, isDaylight, kiteSize, mean, meanDirection,
  mergeSeries, modelAgreement, nextGo, overlap, sessions, verdict, windAgainstEbb,
  type Candidate, type Session, type Sport, type WindSeries, type WindVerdict,
} from './rules.js';
import { SPOTS, type Spot } from './spots.js';

const H = 3600_000;
const SLOTS = [9, 12, 15, 18];
const VARS = ['wind_speed_10m', 'wind_gusts_10m', 'wind_direction_10m', 'temperature_2m'];
const SPORTS: Array<{ id: Sport; label: string }> = [
  { id: 'kite', label: 'Kite' },
  { id: 'wing', label: 'Wing' },
  { id: 'windsurf', label: 'Windsurf' },
];
const DRIVES = [30, 45, 60, 90, 120, 180, 100000];

interface Prefs {
  sports: Sport[];
  min: number;
  max: number;
  weightKg: number;
  maxDriveMin: number;
}
const DEFAULTS: Prefs = { sports: ['kite', 'wing', 'windsurf'], min: 14, max: 28, weightKg: 85, maxDriveMin: 90 };

type Loadable<T> = { state: 'loading' } | { state: 'ok'; value: T } | { state: 'error'; message: string };

interface ModelRun {
  series: WindSeries[];
  rises: number[][];
  sets: number[][];
  meta: FetchMeta;
}

interface ObsResult {
  station: { id: string; name: string };
  obs: Observation[];
}

/** Local midnight `i` days after the day containing t (DST-safe). */
function dayStart(t: number, i = 0): number {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + i).getTime();
}
function atHour(day0: number, hour: number): number {
  const d = new Date(day0);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour).getTime();
}
const fmtDay = (t: number) => (dayStart(t) === dayStart(Date.now()) ? 'Today' : dayDate(t));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isAbort = (e: unknown) => (e as Error)?.name === 'AbortError';
const drive = (min: number) => `~${duration(min)}`;
const dirText = (d: number | null) => (d == null ? '–' : `${compass(d)} ${Math.round(d)}°`);

function toRun(results: ForecastResult[]): ModelRun {
  return {
    series: results.map((r) => ({
      times: r.hourly.times,
      speed: r.hourly.values.wind_speed_10m ?? r.hourly.times.map(() => null),
      gust: r.hourly.values.wind_gusts_10m ?? r.hourly.times.map(() => null),
      dir: r.hourly.values.wind_direction_10m ?? r.hourly.times.map(() => null),
    })),
    rises: results.map((r) => (r.daily.values.sunrise ?? []).filter((x): x is number => x != null).map((x) => x * 1000)),
    sets: results.map((r) => (r.daily.values.sunset ?? []).filter((x): x is number => x != null).map((x) => x * 1000)),
    meta: results[0]!.hourly.meta,
  };
}

export const wind: Workspace = {
  id: 'wind',
  name: 'Wind & Wave · Sessions',
  short: 'Wind & Wave',
  color: '#2DD4BF',
  icon: ICONS.wind,
  question: 'Is it on at my spot, when, and is it worth the drive?',
  mount(ctx) {
    return mountWind(ctx);
  },
};

function mountWind(ctx: WorkspaceContext): () => void {
  const prefs: Prefs = { ...DEFAULTS, ...load<Partial<Prefs>>('wind:prefs', {}) };
  const now0 = Date.now();
  const firstDay = dayStart(now0, hourOf(now0) >= 18 ? 1 : 0);
  const days = [0, 1, 2].map((i) => dayStart(firstDay, i));
  const boardEnd = dayStart(firstDay, 3) - 1;

  let hrrr: Loadable<ModelRun> = { state: 'loading' };
  let nbm: Loadable<ModelRun> = { state: 'loading' };
  let merged: WindSeries[] | null = null;
  const obs = new Map<string, Loadable<ObsResult>>();
  let currents: Loadable<CurrentEvent[]> | null = null;
  let sel: { spot: string; day: number } | null = null;
  let userPicked = false;

  const driveMin = new Map(SPOTS.map((s) => [s.id, roughDriveMin(ctx.home, s)]));
  const spotIndex = new Map(SPOTS.map((s, i) => [s.id, i]));
  const visibleSpots = () => SPOTS.filter((s) => s.sports.some((x) => prefs.sports.includes(x)));
  const range = () => ({ min: prefs.min, max: prefs.max });

  // ── Layout ──
  const boardEl = h('div', null, h('div', { class: 'skeleton', style: { height: '190px' } }));
  const detailEl = h('div', null);
  const rawEl = h('div', null);
  fill(ctx.panel.why, boardEl, detailEl);
  fill(ctx.panel.raw, rawEl);
  fill(ctx.panel.answer, h('div', { class: 'k' }, 'Best bet'), h('div', { class: 'skeleton', style: { height: '56px' } }));
  ctx.panel.open('why');
  renderControls();

  ctx.scrubber.configure({ start: days[0]!, end: boardEnd, stepMs: H, value: Math.max(days[0]!, now0) });

  // ── Map markers ──
  const markerEls = new Map<string, HTMLElement>();
  for (const s of SPOTS) {
    const el = h('div', { class: 'mk', role: 'button', tabindex: 0, title: s.name });
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      select(s.id, dayStart(ctx.scrubber.value));
    });
    markerEls.set(s.id, el);
    ctx.layers.marker([s.lon, s.lat], el);
  }
  ctx.layers.fit(SPOTS.map((s) => [s.lon, s.lat] as [number, number]), { maxZoom: 10, padding: 60 });

  const offScrub = ctx.scrubber.onChange((t) => {
    const d = dayStart(t);
    if (sel && d !== sel.day && days.includes(d)) sel = { ...sel, day: d };
    renderBoard();
    renderDetail();
    renderMarkers();
  });

  // ── Data ──
  const points = SPOTS.map((s) => ({ lat: s.lat, lon: s.lon }));
  void loadModel('HRRR wind', 'gfs_hrrr', 3).then((r) => {
    hrrr = r;
    update();
  });
  void loadModel('NBM wind', 'ncep_nbm_conus', 7).then((r) => {
    nbm = r;
    update();
  });
  renderRaw();
  renderMarkers();

  async function loadModel(label: string, model: 'gfs_hrrr' | 'ncep_nbm_conus', forecastDays: number): Promise<Loadable<ModelRun>> {
    const done = ctx.loads.start(label);
    try {
      const res = await forecastMulti({ points, hourly: VARS, daily: ['sunrise', 'sunset'], pastDays: 1, forecastDays, model, signal: ctx.signal });
      const run = toRun(res);
      done(run.meta);
      return { state: 'ok', value: run };
    } catch (e) {
      if (!isAbort(e)) ctx.loads.fail(label, e);
      return { state: 'error', message: errMsg(e) };
    }
  }

  function loadObs(spot: Spot): void {
    if (obs.has(spot.id)) return;
    obs.set(spot.id, { state: 'loading' });
    void (async () => {
      let last = 'no station reported wind';
      for (const st of spot.stations) {
        const label = `Obs ${st.id}`;
        const done = ctx.loads.start(label);
        try {
          const list = await recentObservations(st.id, 7, ctx.signal);
          done();
          if (list.some((o) => o.windSpeed != null)) {
            obs.set(spot.id, { state: 'ok', value: { station: st, obs: list } });
            renderDetail();
            return;
          }
          last = `${st.id} reported no wind`;
        } catch (e) {
          if (isAbort(e)) return;
          ctx.loads.fail(label, e);
          last = errMsg(e);
        }
      }
      obs.set(spot.id, { state: 'error', message: last });
      renderDetail();
    })();
  }

  function loadCurrents(id: string): void {
    if (currents) return;
    currents = { state: 'loading' };
    const done = ctx.loads.start('Golden Gate current');
    currentEvents({ station: id, begin: days[0]! - 12 * H, hours: 108, signal: ctx.signal })
      .then((r) => {
        done(r.meta);
        currents = { state: 'ok', value: r.events };
        renderDetail();
      })
      .catch((e) => {
        if (isAbort(e)) return;
        ctx.loads.fail('Golden Gate current', e);
        currents = { state: 'error', message: errMsg(e) };
        renderDetail();
      });
  }

  // ── Derived ──
  function seriesFor(i: number): WindSeries | null {
    return merged?.[i] ?? null;
  }
  function runOf(l: Loadable<ModelRun>): ModelRun | null {
    return l.state === 'ok' ? l.value : null;
  }
  function daylightFn(i: number): (t: number) => boolean {
    const run = runOf(nbm) ?? runOf(hrrr);
    const rises = run?.rises[i] ?? [];
    const sets = run?.sets[i] ?? [];
    if (!rises.length || !sets.length) return () => true;
    return (t) => isDaylight(t, rises, sets);
  }
  function spotSessions(i: number, from: number, to: number): Session[] {
    const s = seriesFor(i);
    return s ? sessions(s, range(), SPOTS[i]!.window, from, to, { keep: daylightFn(i) }) : [];
  }
  function agreement(i: number, from: number, to: number) {
    return modelAgreement(runOf(hrrr)?.series[i] ?? null, runOf(nbm)?.series[i] ?? null, from, to);
  }
  function candidates(from: number, to: number): Candidate[] {
    const out: Candidate[] = [];
    for (const s of visibleSpots()) {
      const i = spotIndex.get(s.id)!;
      for (const ses of spotSessions(i, from, to)) out.push({ spotId: s.id, session: ses, driveMin: driveMin.get(s.id)!, agree: agreement(i, ses.start, ses.end).agree });
    }
    return out;
  }
  function verdictAt(i: number, t: number): { v: WindVerdict; speed: number | null; gust: number | null; dir: number | null; src: string | null } {
    const s = seriesFor(i);
    const k = s ? s.times.indexOf(Math.round(t / H) * H) : -1;
    if (!s || k < 0) return { v: 'none', speed: null, gust: null, dir: null, src: null };
    return { v: verdict(s.speed[k], s.dir[k], range(), SPOTS[i]!.window), speed: s.speed[k] ?? null, gust: s.gust[k] ?? null, dir: s.dir[k] ?? null, src: s.src?.[k] ?? null };
  }

  function update(): void {
    const a = runOf(hrrr);
    const b = runOf(nbm);
    merged = a || b ? SPOTS.map((_, i) => mergeSeries(a?.series[i] ?? null, b?.series[i] ?? null)) : null;
    if (!userPicked && merged) {
      const best = bestBet(candidates(Date.now(), boardEnd), prefs.maxDriveMin, Date.now());
      const first = visibleSpots()[0] ?? SPOTS[0]!;
      sel = best ? { spot: best.spotId, day: dayStart(best.session.start) } : { spot: first.id, day: days[0]! };
      if (best && hrrr.state !== 'loading' && nbm.state !== 'loading') ctx.scrubber.set(best.session.peakTime);
    }
    renderAnswer();
    renderBoard();
    renderDetail();
    renderMarkers();
    renderRaw();
  }

  function select(spotId: string, day: number, t?: number): void {
    userPicked = true;
    sel = { spot: spotId, day: days.includes(day) ? day : days[0]! };
    if (t != null) ctx.scrubber.set(t);
    else if (dayStart(ctx.scrubber.value) !== sel.day) ctx.scrubber.set(atHour(sel.day, 12));
    renderBoard();
    renderDetail();
    renderMarkers();
  }

  // ── Controls ──
  function renderControls(): void {
    const chips = h(
      'div',
      { class: 'row wrap' },
      SPORTS.map((sp) => {
        const on = prefs.sports.includes(sp.id);
        return h(
          'button',
          {
            class: `chip${on ? ' on' : ''}`,
            'aria-pressed': String(on),
            onclick: () => {
              const next = on ? prefs.sports.filter((x) => x !== sp.id) : [...prefs.sports, sp.id];
              if (!next.length) return;
              prefs.sports = next;
              commit();
            },
          },
          sp.label,
        );
      }),
    );
    const numField = (label: string, key: 'min' | 'max' | 'weightKg', min: number, max: number) => {
      const input = h('input', { type: 'number', min, max, step: 1, value: prefs[key], 'aria-label': label });
      input.addEventListener('change', () => {
        const v = Number(input.value);
        if (!Number.isFinite(v) || v < min || v > max) {
          input.value = String(prefs[key]);
          return;
        }
        prefs[key] = Math.round(v);
        if (prefs.min >= prefs.max) {
          if (key === 'min') prefs.max = prefs.min + 1;
          else prefs.min = Math.max(0, prefs.max - 1);
        }
        commit();
      });
      return h('label', { class: 'field' }, label, input);
    };
    const driveSel = h(
      'select',
      { 'aria-label': 'Max drive' },
      DRIVES.map((d) => h('option', { value: d, selected: d === prefs.maxDriveMin }, d >= 100000 ? 'Any' : duration(d))),
    );
    driveSel.addEventListener('change', () => {
      prefs.maxDriveMin = Number(driveSel.value);
      commit();
    });
    const kiteOn = prefs.sports.includes('kite');
    fill(
      ctx.panel.controls,
      chips,
      h(
        'div',
        { class: 'row wrap', style: { alignItems: 'flex-end' } },
        numField('Min kt', 'min', 0, 60),
        numField('Max kt', 'max', 1, 70),
        kiteOn ? numField('Rider kg', 'weightKg', 30, 160) : null,
        h('label', { class: 'field' }, `Max drive from ${ctx.home.name}`, driveSel),
      ),
    );
  }

  function commit(): void {
    save('wind:prefs', prefs);
    renderControls();
    update();
  }

  // ── Answer ──
  function renderAnswer(): void {
    const a = ctx.panel.answer;
    if (!merged) {
      if (hrrr.state === 'error' && nbm.state === 'error') {
        a.style.borderTopColor = COLORS.nogo;
        fill(a, h('div', { class: 'k' }, 'Best bet'), h('div', { class: 'headline' }, 'Forecast unavailable'), h('p', null, `HRRR: ${hrrr.message}. NBM: ${nbm.message}.`));
      }
      return;
    }
    const now = Date.now();
    const board = candidates(now, boardEnd);
    const best = bestBet(board, prefs.maxDriveMin, now);
    const pending = hrrr.state === 'loading' || nbm.state === 'loading' ? h('p', { class: 'note' }, 'Still loading the other model…') : null;
    if (best) {
      const s = SPOTS[spotIndex.get(best.spotId)!]!;
      const i = spotIndex.get(best.spotId)!;
      const ag = agreement(i, best.session.start, best.session.end);
      const gf = gustFactor(best.session.meanGust, best.session.meanSpeed);
      a.style.borderTopColor = COLORS.go;
      fill(
        a,
        h('div', { class: 'k' }, 'Best bet'),
        h('div', { class: 'headline' }, `${s.name}, ${fmtDay(best.session.start)} ${hm(best.session.start)}–${hm(best.session.end)}`),
        h(
          'p',
          null,
          `Peak ${kt(best.session.peak)} at ${hm(best.session.peakTime)} from ${dirText(best.session.peakDir)}, ` +
            `gust factor ${num(gf.factor, 1)}${gf.label ? ` (${gf.label})` : ''}. ` +
            agreeText(ag) +
            ` ${drive(best.driveMin)} drive.`,
        ),
        pending,
      );
      return;
    }
    // Nothing on the board within the drive limit: say what is on further out or further away.
    const later = nextGo(candidates(now, Infinity), prefs.maxDriveMin, now);
    const farther = bestBet(board, Infinity, now);
    a.style.borderTopColor = COLORS.marginal;
    const lines: string[] = [];
    if (later) {
      const s = SPOTS[spotIndex.get(later.spotId)!]!;
      lines.push(`Next go window: ${s.name}, ${dayHm(later.session.start)}–${hm(later.session.end)}, peak ${kt(later.session.peak)} (${srcAt(spotIndex.get(later.spotId)!, later.session.start)}).`);
    } else {
      const lastT = merged[0]?.times.at(-1);
      lines.push(`No go window at your spots through ${lastT ? dayDate(lastT) : 'the forecast'} for ${prefs.min}–${prefs.max} kt.`);
    }
    if (farther) {
      const s = SPOTS[spotIndex.get(farther.spotId)!]!;
      lines.push(`${s.name} is on ${fmtDay(farther.session.start)} ${hm(farther.session.start)}–${hm(farther.session.end)}, but it is a ${drive(farther.driveMin)} drive.`);
    }
    fill(a, h('div', { class: 'k' }, 'Best bet'), h('div', { class: 'headline' }, farther ? `Nothing on within ${duration(prefs.maxDriveMin)}` : 'Nothing on in the next 3 days'), ...lines.map((l) => h('p', null, l)), pending);
  }

  function srcAt(i: number, t: number): string {
    const ser = seriesFor(i);
    const k = ser ? ser.times.indexOf(t) : -1;
    return (k >= 0 ? ser?.src?.[k] : null) === 'NBM' ? 'NBM only' : 'HRRR';
  }

  function agreeText(ag: ReturnType<typeof modelAgreement>): string {
    if (ag.agree == null) return ag.b != null ? `NBM only (beyond HRRR's 48 h), ${kt(ag.b)} mean.` : '';
    return `HRRR ${num(ag.a)} kt vs NBM ${num(ag.b)} kt mean: models ${ag.agree ? 'agree' : 'disagree'}.`;
  }

  // ── Board ──
  function renderBoard(): void {
    if (!merged) {
      if (hrrr.state === 'error' && nbm.state === 'error') fill(boardEl, h('div', { class: 'error-box' }, 'Wind forecasts unavailable right now.'));
      return;
    }
    const scrubT = ctx.scrubber.value;
    const head1 = h('tr', null, h('th', { class: 'left' }, ''), days.map((d) => h('th', { colspan: SLOTS.length }, fmtDay(d))));
    const head2 = h('tr', null, h('th', { class: 'left' }, 'Spot'), days.flatMap(() => SLOTS.map((hr) => h('th', null, String(hr).padStart(2, '0')))));
    const rows = visibleSpots().map((s) => {
      const i = spotIndex.get(s.id)!;
      const ser = seriesFor(i)!;
      const dm = driveMin.get(s.id)!;
      const far = dm > prefs.maxDriveMin;
      const isSel = sel?.spot === s.id;
      const nameCell = h(
        'td',
        { class: 'left', style: { cursor: 'pointer', whiteSpace: 'nowrap' }, onclick: () => select(s.id, sel?.day ?? days[0]!) },
        h('div', null, ctx.isPhone ? s.short : s.name),
        h('div', { class: 'small dim' }, `${drive(dm)}${far ? ' · far' : ''}`),
      );
      const cells = days.flatMap((d) =>
        SLOTS.map((hr) => {
          const t = atHour(d, hr);
          const c = cellAverage(ser, t);
          const v = verdict(c.speed, c.dir, range(), s.window);
          const k = ser.times.indexOf(t);
          const src = k >= 0 ? ser.src?.[k] : null;
          const chosen = isSel && sel!.day === d && Math.abs(scrubT - t) <= 1.5 * H;
          return h(
            'td',
            {
              class: `cell v-${v}${chosen ? ' sel' : ''}`,
              title: `${s.name} · ${dayHm(t)} (3 h mean): ${kt(c.speed)} G ${num(c.gust)} from ${dirText(c.dir)}${src ? ` · ${src}` : ''}`,
              onclick: () => select(s.id, d, t),
            },
            c.speed == null ? '–' : num(c.speed),
          );
        }),
      );
      return h('tr', { class: isSel ? 'sel' : undefined, style: { opacity: far ? '0.55' : undefined } }, nameCell, cells);
    });
    const loadingNote = hrrr.state === 'loading' || nbm.state === 'loading' ? h('div', { class: 'note' }, `Loading ${hrrr.state === 'loading' ? 'HRRR' : 'NBM'}…`) : null;
    const failNote =
      hrrr.state === 'error' ? h('div', { class: 'warn-box small' }, `HRRR unavailable (${hrrr.message}); showing NBM only.`) :
      nbm.state === 'error' ? h('div', { class: 'warn-box small' }, `NBM unavailable (${nbm.message}); day 3 and the model check are missing.`) : null;
    fill(
      boardEl,
      h('div', { class: 'k' }, `Avg wind kt · your range ${prefs.min}–${prefs.max}`),
      h('div', { style: { overflowX: 'auto' } }, h('table', { class: 'matrix', style: { fontSize: ctx.isPhone ? '11px' : '12px' } }, h('thead', null, head1, head2), h('tbody', null, rows))),
      h(
        'div',
        { class: 'legend-row', style: { marginTop: '6px' } },
        legend('go', 'Go'),
        legend('marginal', 'Marginal'),
        legend('over', 'Over max'),
        legend('nogo', 'No'),
      ),
      loadingNote,
      failNote,
    );
  }

  function legend(v: WindVerdict, label: string): HTMLElement {
    return h('span', null, h('i', { style: { background: verdictColor(v) } }), label);
  }

  // ── Map markers ──
  function renderMarkers(): void {
    const t = ctx.scrubber.value;
    const vis = new Set(visibleSpots().map((s) => s.id));
    SPOTS.forEach((s, i) => {
      const el = markerEls.get(s.id)!;
      el.style.display = vis.has(s.id) ? '' : 'none';
      el.classList.toggle('sel', sel?.spot === s.id);
      const a = verdictAt(i, t);
      el.title = `${s.name} · ${dayHm(t)}: ${kt(a.speed)} from ${dirText(a.dir)}`;
      fill(
        el,
        h('span', { class: 'dot', style: { background: verdictColor(a.v) } }),
        arrow(a.dir, 14, COLORS.text),
        ctx.isPhone ? s.short : s.name,
        h('b', null, a.speed == null ? '–' : kt(a.speed)),
      );
    });
  }

  // ── Detail ──
  function renderDetail(): void {
    if (!sel) {
      fill(detailEl, merged ? null : h('div', { class: 'skeleton', style: { height: '160px', marginTop: '12px' } }));
      return;
    }
    const s = SPOTS[spotIndex.get(sel.spot)!]!;
    const i = spotIndex.get(s.id)!;
    const ser = seriesFor(i);
    const d0 = sel.day;
    const dm = driveMin.get(s.id)!;
    ctx.panel.setTitle(`${s.name} · ${fmtDay(d0)}`, `${s.sports.map((x) => SPORTS.find((y) => y.id === x)!.label).join(' · ')} · ${drive(dm)} from ${ctx.home.name}`);
    loadObs(s);
    if (s.current) loadCurrents(s.current.id);
    if (!ser) {
      fill(detailEl, h('div', { class: 'skeleton', style: { height: '160px', marginTop: '12px' } }));
      return;
    }
    const keep = daylightFn(i);
    const from = atHour(d0, 6);
    const to = atHour(d0, 21);
    const daySes = spotSessions(i, d0, dayStart(d0, 1) - 1);
    // Peak over daylight hours of the day
    let pk = -1;
    ser.times.forEach((t, k) => {
      if (t < d0 || t >= dayStart(d0, 1) || !keep(t) || ser.speed[k] == null) return;
      if (pk < 0 || ser.speed[k]! > ser.speed[pk]!) pk = k;
    });
    const peak = pk >= 0 ? { speed: ser.speed[pk]!, gust: ser.gust[pk] ?? null, t: ser.times[pk]!, dir: ser.dir[pk] ?? null } : null;
    const gf = daySes[0] ? gustFactor(daySes[0].meanGust, daySes[0].meanSpeed) : gustFactor(peak?.gust, peak?.speed);

    const onText = daySes.length ? daySes.map((x) => `${hm(x.start)}–${hm(x.end)}`).join(', ') : 'No go window';
    const stats = h(
      'div',
      { class: 'stat-grid' },
      h('div', { class: 'stat' }, h('b', { class: daySes.length ? 't-go' : 't-nogo' }, daySes.length ? `On ${onText}` : 'Not on'), h('span', null, `≥ 2 h in range & window, daylight`)),
      h('div', { class: 'stat' }, h('b', null, peak ? kt(peak.speed) : '–'), h('span', null, peak ? `peak ${hm(peak.t)} · ${dirText(peak.dir)}` : 'peak')),
      h(
        'div',
        { class: 'stat' },
        h('b', { class: gf.label === 'clean' ? 't-go' : gf.label ? 't-marginal' : undefined }, num(gf.factor, 2)),
        h('span', null, `gust factor${gf.label ? ` · ${gf.label}` : ''}`),
      ),
    );

    // Wind vs range chart for the day
    const ci: number[] = [];
    ser.times.forEach((t, k) => {
      if (t >= from && t <= to) ci.push(k);
    });
    const times = ci.map((k) => ser.times[k]!);
    const nbmS = runOf(nbm)?.series[i];
    const hrrrS = runOf(hrrr)?.series[i];
    const second = nbmS && hrrrS && ci.some((k) => ser.src?.[k] === 'HRRR') ? times.map((t) => interpAt(nbmS.times, nbmS.speed, t)) : null;
    const chart = timeChart({
      times,
      series: [
        { values: ci.map((k) => ser.gust[k] ?? null), color: COLORS.muted, dash: '3 3', width: 1.2, label: 'Gust' },
        ...(second ? [{ values: second, color: COLORS.snow, width: 1.2, opacity: 0.8, label: 'NBM' }] : []),
        { values: ci.map((k) => ser.speed[k] ?? null), color: COLORS.wind, width: 2.2, label: 'Wind' },
      ],
      thresholds: [
        { y: prefs.min, label: `${prefs.min}`, color: COLORS.go },
        { y: prefs.max, label: `${prefs.max}`, color: COLORS.over },
      ],
      bands: daySes.map((x) => ({ from: x.start - H / 2, to: x.end + H / 2, color: COLORS.go })),
      arrows: ci.map((k) => ser.dir[k] ?? null),
      yMin: 0,
      yUnit: 'kt',
      cursor: ctx.scrubber.value,
      now: true,
      height: 130,
      onPick: (t) => ctx.scrubber.set(t),
      ariaLabel: `Wind and gust at ${s.name}, ${fmtDay(d0)}`,
    });
    const chartLegend = h(
      'div',
      { class: 'legend-row' },
      h('span', null, h('i', { style: { background: COLORS.wind } }), 'Wind'),
      h('span', null, h('i', { style: { background: COLORS.muted } }), 'Gust'),
      second ? h('span', null, h('i', { style: { background: COLORS.snow } }), 'NBM') : null,
      h('span', null, h('i', { style: { background: COLORS.go, opacity: '0.4' } }), 'On'),
    );

    // Models line
    const agFrom = daySes[0]?.start ?? atHour(d0, 11);
    const agTo = daySes[daySes.length - 1]?.end ?? atHour(d0, 18);
    const ag = agreement(i, agFrom, agTo);
    const agLine = h(
      'p',
      { class: 'small' },
      h('b', { class: ag.agree === true ? 't-go' : ag.agree === false ? 't-marginal' : undefined }, ag.agree == null ? 'One model' : ag.agree ? 'Models agree' : 'Models disagree'),
      ` · ${hm(agFrom)}–${hm(agTo)} mean: `,
      ag.agree == null ? (ag.b != null ? `NBM ${kt(ag.b)} (beyond HRRR's 48 h)` : ag.a != null ? `HRRR ${kt(ag.a)} (NBM unavailable)` : 'no data') : `HRRR ${kt(ag.a)} · NBM ${kt(ag.b)} (Δ ${num(Math.abs(ag.diff!))} kt; agree ≤ ${AGREE_KT})`,
    );

    // Kite size
    let kite: HTMLElement | null = null;
    if (prefs.sports.includes('kite') && s.sports.includes('kite')) {
      const base = daySes[0] ? daySes[0].meanSpeed : peak?.speed;
      const top = daySes[0] ? daySes[0].peak : null;
      if (base != null && base >= prefs.min - MARGINAL_KT) {
        const k1 = kiteSize(prefs.weightKg, base);
        const k2 = top != null ? kiteSize(prefs.weightKg, top) : null;
        const sz = (k: ReturnType<typeof kiteSize>) => (k.size ? `${k.size} m` : k.reason === 'too light' ? 'too light' : 'smaller than 5 m');
        kite = h(
          'p',
          { class: 'small' },
          h('b', null, `Kite ${sz(k1)}`),
          ` at ${kt(base)}${daySes[0] ? ' (session mean)' : ' (peak)'}`,
          k2 && k2.size !== k1.size ? `, ${sz(k2)} at the ${kt(top)} peak` : '',
          h('span', { class: 'dim' }, ` · rule of thumb: m² ≈ 2.2 × ${prefs.weightKg} kg ÷ kt`),
        );
      }
    }

    fill(
      detailEl,
      h('div', { class: 'k' }, `${s.name} · ${fmtDay(d0)}`),
      stats,
      h('div', { class: 'k' }, 'Wind vs your range'),
      chart,
      chartLegend,
      agLine,
      kite,
      h('p', { class: 'small muted' }, `Direction window ${s.window[0]}–${s.window[1]}° (${s.windowText}).`),
      s.current ? currentsBlock(s, d0, daySes) : null,
      liveBlock(s, i),
    );
  }

  function currentsBlock(s: Spot, d0: number, daySes: Session[]): HTMLElement {
    const head = h('div', { class: 'k' }, `${s.current!.name} current · ${fmtDay(d0)}`);
    if (!currents || currents.state === 'loading') return h('div', null, head, h('div', { class: 'skeleton', style: { height: '36px' } }));
    if (currents.state === 'error') return h('div', null, head, h('p', { class: 'note' }, `Current predictions unavailable (${currents.message}).`));
    const d1 = dayStart(d0, 1);
    const ev = currents.value.filter((e) => e.time >= d0 && e.time < d1);
    const list = ev.map((e) => (e.type === 'slack' ? `slack ${hm(e.time)}` : `max ${e.type} ${num(Math.abs(e.speed), 1)} kt ${hm(e.time)}`)).join(' · ');
    // Ebb against the westerly during the session (or the 11–19 h afternoon when nothing is on).
    const ser = seriesFor(spotIndex.get(s.id)!);
    const spans = daySes.length ? daySes.map((x) => [x.start, x.end + H] as [number, number]) : [[atHour(d0, 11), atHour(d0, 19)] as [number, number]];
    const notes: string[] = [];
    for (const p of ebbPeriods(currents.value)) {
      for (const [a, b] of spans) {
        const o = overlap(p.start, p.end, a, b);
        if (!o || !ser) continue;
        const idx = ser.times.map((t, k) => (t >= o[0] - H / 2 && t <= o[1] + H / 2 ? k : -1)).filter((k) => k >= 0);
        const dir = meanDirection(idx.map((k) => ser.dir[k] ?? null), idx.map((k) => ser.speed[k] ?? null));
        const spd = mean(idx.map((k) => ser.speed[k]));
        const ebbDir = currents.value[0]?.ebbDir ?? 239;
        if (dir != null && spd != null && spd >= 8 && windAgainstEbb(dir, ebbDir)) {
          notes.push(`Ebb (max ${num(p.peak, 1)} kt ${hm(p.peakTime)}) against a ${compass(dir)} ${num(spd)} kt wind ${hm(o[0])}–${hm(o[1])} → expect steep chop.`);
        }
      }
    }
    return h(
      'div',
      null,
      head,
      h('p', { class: 'small' }, list || 'No events listed for this day.'),
      notes.length ? notes.map((n) => h('p', { class: 'small t-marginal' }, n)) : h('p', { class: 'small dim' }, daySes.length ? 'No ebb against the wind during the session.' : 'No ebb against a westerly this afternoon.'),
    );
  }

  function liveBlock(s: Spot, i: number): HTMLElement {
    const o = obs.get(s.id);
    const head = h('div', { class: 'k' }, 'Live now');
    if (!o || o.state === 'loading') return h('div', null, head, h('div', { class: 'skeleton', style: { height: '60px' } }));
    if (o.state === 'error') return h('div', null, head, h('p', { class: 'note' }, `Observations unavailable (${o.message}).`));
    const ser = seriesFor(i);
    const { station, obs: list } = o.value;
    const withWind = list.filter((x) => x.windSpeed != null).sort((a, b) => a.time - b.time);
    const latest = withWind[withWind.length - 1]!;
    const fc = ser ? interpAt(ser.times, ser.speed, latest.time) : null;
    const since = Date.now() - 6 * H;
    const recent = withWind.filter((x) => x.time >= since);
    const bias = ser ? forecastBias(recent.map((x) => ({ time: x.time, speed: x.windSpeed })), ser) : { bias: null, n: 0 };
    const diff = fc != null ? latest.windSpeed! - fc : null;
    const sign = (v: number) => `${v >= 0 ? '+' : '−'}${num(Math.abs(v))}`;
    const chartTimes = recent.map((x) => x.time);
    const chart =
      chartTimes.length >= 2 && ser
        ? timeChart({
            times: chartTimes,
            series: [
              { values: recent.map((x) => x.windGust), color: COLORS.muted, dash: '3 3', width: 1 },
              { values: chartTimes.map((t) => interpAt(ser.times, ser.speed, t)), color: COLORS.snow, dash: '5 3', width: 1.5 },
              { values: recent.map((x) => x.windSpeed), color: COLORS.wind, width: 2 },
            ],
            thresholds: [{ y: prefs.min, color: COLORS.go }],
            yMin: 0,
            yUnit: 'kt',
            height: 100,
            ariaLabel: `Observed vs forecast wind at ${station.id}, last 6 hours`,
          })
        : null;
    return h(
      'div',
      null,
      head,
      h(
        'p',
        { class: 'small' },
        h('b', null, `${kt(latest.windSpeed)}${latest.windGust != null ? ` G ${num(latest.windGust)}` : ''} ${dirText(latest.windDir)}`),
        ` at ${station.name} (${station.id}), ${hm(latest.time)} (${relative(latest.time)}).`,
        fc != null ? ` Forecast for then ${kt(fc)} → ${sign(diff!)} kt.` : '',
      ),
      bias.bias != null
        ? h('p', { class: 'small' }, `Last 6 h: running ${sign(bias.bias)} kt vs forecast (mean of ${bias.n} obs)${Math.abs(bias.bias) >= 2 ? ` — ${bias.bias > 0 ? 'stronger' : 'lighter'} than modelled here today.` : '.'}`)
        : null,
      chart,
      chart
        ? h(
            'div',
            { class: 'legend-row' },
            h('span', null, h('i', { style: { background: COLORS.wind } }), 'Observed'),
            h('span', null, h('i', { style: { background: COLORS.muted } }), 'Obs gust'),
            h('span', null, h('i', { style: { background: COLORS.snow } }), 'Forecast'),
          )
        : null,
      h('p', { class: 'note' }, `Station is ${station.id === s.stations[0]!.id ? 'the closest reliable one to the launch' : 'a fallback; the closest did not report wind'}; airport and pole sensors read differently from the beach.`),
    );
  }

  // ── Raw ──
  function renderRaw(): void {
    const link = (url: string, text: string) => h('a', { href: url, target: '_blank', rel: 'noopener' }, text);
    const metaLine = (name: string, l: Loadable<ModelRun>) =>
      h('tr', null, h('td', null, name), h('td', null, l.state === 'ok' ? link(l.value.meta.url, 'request') : l.state === 'error' ? `failed: ${l.message}` : 'loading…'));
    fill(
      rawEl,
      h('div', { class: 'k' }, 'Models'),
      h(
        'table',
        { class: 'tbl' },
        h('tr', null, h('th', null, 'Model'), h('th', null, 'Data')),
        metaLine('HRRR 3 km (Open-Meteo gfs_hrrr) — primary, 48 h', hrrr),
        metaLine('NBM 2.5 km (Open-Meteo ncep_nbm_conus) — beyond 48 h and second opinion', nbm),
      ),
      h('div', { class: 'k' }, 'Stations'),
      h(
        'table',
        { class: 'tbl' },
        h('tr', null, h('th', null, 'Spot'), h('th', null, 'Window'), h('th', null, 'Obs stations')),
        SPOTS.map((s) =>
          h(
            'tr',
            null,
            h('td', null, s.name, h('div', { class: 'dim small' }, `${s.lat.toFixed(3)}, ${s.lon.toFixed(3)}`)),
            h('td', null, `${s.window[0]}–${s.window[1]}°`),
            h(
              'td',
              null,
              s.stations.map((st, k) => h('span', null, k ? ', ' : '', link(`https://www.weather.gov/wrh/timeseries?site=${st.id}`, st.id))),
              s.current ? h('div', null, 'Current: ', link(`https://tidesandcurrents.noaa.gov/noaacurrents/predictions.html?id=${s.current.id}`, s.current.id)) : null,
            ),
          ),
        ),
      ),
      h('div', { class: 'k' }, 'Rules'),
      h(
        'ul',
        { class: 'note', style: { paddingLeft: '18px', margin: 0 } },
        h('li', null, 'Board cell = mean of the 3 hours centred on 09/12/15/18 h (direction: speed-weighted circular mean). HRRR where it has data, NBM after.'),
        h('li', null, `Go = speed within your range and direction inside the spot's window. Marginal = within ${MARGINAL_KT} kt below the range, or direction within ${MARGINAL_DEG}° of the window. Over = above your max. Otherwise no.`),
        h('li', null, 'Session = 2 or more consecutive go hours between sunrise and sunset (Open-Meteo sun times).'),
        h('li', null, `Best bet = the longest session in the 3 days that has not ended, within your max drive; sessions where HRRR and NBM differ by more than ${AGREE_KT} kt count 70 %. Ties go to the earliest.`),
        h('li', null, `Gust factor = gust ÷ wind; under ${CLEAN_GUST_FACTOR} is clean.`),
        h('li', null, 'Kite size = 2.2 × rider kg ÷ wind kt, rounded to a common size (5–17 m). A rule of thumb for twin-tips; boards, skill and kite model change it.'),
        h('li', null, 'Drive times are straight-line distance × 1.35 at 72 km/h, not routed — hence "~".'),
        h('li', null, 'Live: latest NWS observation with a wind reading; bias = mean (observed − forecast) over the last 6 h, forecast interpolated to each observation time.'),
        h('li', null, 'Crissy: an ebb at the Golden Gate (flowing ~239°) against a wind of 8 kt or more blowing the other way (> 120° apart) makes steep chop.'),
      ),
    );
  }

  return () => {
    offScrub();
  };
}
