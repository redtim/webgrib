/**
 * The shared frame every workspace lives in: top bar with workspace tabs and
 * place search, one MapLibre map, the answer panel (Answer → Why → Raw), the
 * layer chips, the time scrubber and the tap-anywhere inspect card.
 */

import maplibregl from 'maplibre-gl';
import { h, fill, icon, ICONS } from './dom.js';
import { dayHm, dayDate, startOfDay, floorHour, secs, compass, num, relative } from './format.js';
import { places, load, save, type Place } from './store.js';
import { fallBackIfStyleFails } from '../radar/basemap.js';
import { geocode, forecast, indexAt } from '../data/openMeteo.js';
import { timeChart, COLORS } from './charts.js';
import type { FetchMeta } from '../data/http.js';
import type {
  Workspace,
  WorkspaceContext,
  WorkspaceId,
  Scrubber,
  AnswerPanel,
  LayerChips,
  MapLayers,
  LoadTracker,
} from './workspace.js';

const PHONE = window.matchMedia('(max-width: 760px)');

// ── Scrubber ──────────────────────────────────────────────────────────────

class TimeScrubber implements Scrubber {
  readonly root: HTMLElement;
  private input: HTMLInputElement;
  private label: HTMLElement;
  private days: HTMLElement;
  private nowMark: HTMLElement;
  private playBtn: HTMLButtonElement;
  private start = floorHour(Date.now());
  private end = this.start + 72 * 3600_000;
  private step = 3600_000;
  private current = this.start;
  private listeners = new Set<(t: number) => void>();
  private timer: number | null = null;

  constructor() {
    this.playBtn = h('button', { class: 'btn icon play', 'aria-label': 'Play', onclick: () => this.toggle() }, icon(ICONS.play, 14));
    this.input = h('input', { type: 'range', min: 0, max: 1, step: 1, value: 0, 'aria-label': 'Forecast time' });
    this.input.addEventListener('input', () => this.set(this.start + Number(this.input.value) * this.step));
    this.days = h('div', { class: 'scrub-days', 'aria-hidden': 'true' });
    this.nowMark = h('div', { class: 'scrub-now', title: 'Now' });
    this.label = h('div', { class: 'scrub-label mono' });
    const nowBtn = h('button', { class: 'btn small', onclick: () => this.set(Date.now()) }, 'Now');
    this.root = h(
      'div',
      { class: 'scrubber card' },
      this.playBtn,
      h('div', { class: 'scrub-track' }, this.days, this.input, this.nowMark),
      this.label,
      nowBtn,
    );
    this.layout();
  }

  get value(): number {
    return this.current;
  }

  configure(o: { start: number; end: number; stepMs?: number; value?: number }): void {
    this.step = o.stepMs ?? 3600_000;
    this.start = Math.floor(o.start / this.step) * this.step;
    this.end = Math.max(this.start + this.step, o.end);
    this.layout();
    this.set(o.value ?? Math.max(this.start, Math.min(this.end, Date.now())), true);
  }

  set(t: number, force = false): void {
    const clamped = Math.max(this.start, Math.min(this.end, t));
    const snapped = this.start + Math.round((clamped - this.start) / this.step) * this.step;
    this.input.value = String(Math.round((snapped - this.start) / this.step));
    this.label.textContent = dayHm(snapped);
    if (snapped === this.current && !force) return;
    this.current = snapped;
    for (const fn of this.listeners) fn(snapped);
  }

  onChange(fn: (t: number) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  setVisible(visible: boolean): void {
    this.root.hidden = !visible;
    if (!visible) this.stop();
  }

  clearListeners(): void {
    this.listeners.clear();
    this.stop();
  }

  private layout(): void {
    const n = Math.round((this.end - this.start) / this.step);
    this.input.max = String(n);
    const span = this.end - this.start;
    const pct = (t: number) => ((t - this.start) / span) * 100;
    const labels: HTMLElement[] = [];
    for (let d = startOfDay(this.start); d < this.end; d += 86400_000) {
      const from = Math.max(d, this.start);
      const to = Math.min(d + 86400_000, this.end);
      const w = pct(to) - pct(from);
      if (w < 2.5) continue;
      // Narrow days (long spans, phones) show just the date number.
      const text = w < 12 || (PHONE.matches && w < 20) ? String(new Date(d).getDate()) : dayDate(d);
      labels.push(h('div', { class: 'scrub-day', style: { left: `${pct(from)}%`, width: `${w}%` }, title: dayDate(d) }, text));
    }
    fill(this.days, labels);
    const now = Date.now();
    this.nowMark.hidden = now < this.start || now > this.end;
    this.nowMark.style.left = `${pct(now)}%`;
  }

  private toggle(): void {
    if (this.timer != null) return this.stop();
    if (this.current >= this.end) this.set(this.start);
    this.timer = window.setInterval(() => {
      if (this.current >= this.end) return this.stop();
      this.set(this.current + this.step);
    }, 700);
    fill(this.playBtn, icon(ICONS.pause, 14));
    this.playBtn.setAttribute('aria-label', 'Pause');
  }

  private stop(): void {
    if (this.timer != null) clearInterval(this.timer);
    this.timer = null;
    fill(this.playBtn, icon(ICONS.play, 14));
    this.playBtn.setAttribute('aria-label', 'Play');
  }
}

// ── Shell ────────────────────────────────────────────────────────────────

export class Shell {
  private map!: maplibregl.Map;
  private mapReady: Promise<void>;
  private scrubber = new TimeScrubber();
  private tabs = new Map<WorkspaceId, HTMLElement>();
  private panelEl!: HTMLElement;
  private panel!: AnswerPanel & { reset(): void; rawLog: HTMLElement; status: HTMLElement };
  private chipsEl!: HTMLElement;
  private inspectEl!: HTMLElement;
  private active: { id: WorkspaceId; abort: AbortController; cleanup?: () => void; markers: maplibregl.Marker[]; layers: string[]; sources: string[] } | null = null;
  private mapClick: ((p: { lat: number; lon: number }) => boolean) | null = null;
  private mountSeq = 0;
  private inspectAbort: AbortController | null = null;
  private inspectMarker: maplibregl.Marker | null = null;

  constructor(
    private root: HTMLElement,
    private workspaces: Workspace[],
  ) {
    this.build();
    this.mapReady = new Promise((resolve) => {
      if (this.map.isStyleLoaded()) resolve();
      else this.map.once('style.load', () => resolve());
    });
    window.addEventListener('hashchange', () => void this.route());
    void this.route();
  }

  // ── Layout ──

  private build(): void {
    const brand = h('a', { class: 'brand', href: '#/' + (load<string>('workspace', 'water')) }, h('span', { class: 'brand-mark' }, icon(ICONS.water, 15, '#0B1019')), h('span', { class: 'dsp' }, 'Spyglass'));
    const nav = h('nav', { class: 'ws-tabs', 'aria-label': 'Workspaces' });
    for (const ws of this.workspaces) {
      const a = h('a', { class: 'ws-tab', href: `#/${ws.id}`, style: { '--ws': ws.color } as unknown as Record<string, string> }, icon(ws.icon, 15), h('span', null, ws.short));
      this.tabs.set(ws.id, a);
      nav.append(a);
    }
    const search = this.buildSearch();
    const classic = h('a', { class: 'btn small ghost', href: './classic.html', title: 'The original full map viewer' }, 'Full map', icon(ICONS.external, 13));
    const top = h('header', { class: 'topbar' }, brand, nav, h('div', { class: 'sp' }), search, classic);

    const mapEl = h('div', { id: 'map', class: 'map' });
    this.chipsEl = h('div', { class: 'chips', role: 'group', 'aria-label': 'Map layers' });
    this.inspectEl = h('div', { class: 'inspect card', hidden: true, role: 'dialog', 'aria-label': 'Point forecast' });
    this.panelEl = this.buildPanel();

    const stage = h('main', { class: 'stage' }, mapEl, this.chipsEl, this.inspectEl, this.panelEl, this.scrubber.root);
    fill(this.root, top, stage);

    this.map = new maplibregl.Map({
      container: mapEl,
      style: 'https://tiles.openfreemap.org/styles/dark',
      center: [-122.35, 37.8],
      zoom: 9,
      attributionControl: { compact: true },
    });
    this.map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    fallBackIfStyleFails(
      { on: (type, fn) => void this.map.on(type, fn), setStyle: (st) => void this.map.setStyle(st, { diff: false }) },
      { version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#0D1522' } }] },
      () => this.toast('Base map unavailable; data still loads.'),
      10_000,
    );
    this.map.on('click', (e) => {
      const p = { lat: e.lngLat.lat, lon: e.lngLat.lng };
      if (this.mapClick?.(p)) return;
      void this.inspect(p);
    });
  }

  private buildPanel(): HTMLElement {
    const title = h('h1', { class: 'dsp panel-title' });
    const subtitle = h('p', { class: 'panel-sub' });
    const status = h('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
    const controls = h('div', { class: 'panel-controls' });
    const answer = h('section', { class: 'level answer', 'aria-label': 'Answer' });
    const whyBody = h('div', { class: 'level-body' });
    const rawBody = h('div', { class: 'level-body' });
    const rawLog = h('div', { class: 'raw-log' });
    const why = h('details', { class: 'level why', open: true }, h('summary', null, h('span', { class: 'lvl-n' }, '2'), 'Why'), whyBody);
    const raw = h('details', { class: 'level raw' }, h('summary', null, h('span', { class: 'lvl-n' }, '3'), 'Raw data & sources'), rawBody, rawLog);
    const grab = h('button', { class: 'grab', 'aria-label': 'Expand panel', onclick: () => this.panelEl.classList.toggle('expanded') });
    const scroll = h('div', { class: 'panel-scroll' }, h('div', { class: 'panel-head' }, title, subtitle, status), controls, answer, why, raw);
    const el = h('aside', { class: 'panel', 'aria-label': 'Answer panel' }, grab, scroll);
    this.panel = {
      controls,
      answer,
      why: whyBody,
      raw: rawBody,
      rawLog,
      status,
      open: (level) => {
        (level === 'why' ? why : raw).open = true;
      },
      setTitle: (t, sub) => {
        title.textContent = t;
        if (sub !== undefined) subtitle.textContent = sub;
      },
      reset: () => {
        for (const n of [controls, answer, whyBody, rawBody, rawLog, status]) n.replaceChildren();
        status.className = 'status';
        why.open = !PHONE.matches;
        raw.open = false;
        scroll.scrollTop = 0;
      },
    };
    return el;
  }

  private buildSearch(): HTMLElement {
    const input = h('input', { type: 'search', placeholder: 'Search places', 'aria-label': 'Search places', autocomplete: 'off' });
    const list = h('ul', { class: 'search-results', role: 'listbox', hidden: true });
    let timer = 0;
    let abort: AbortController | null = null;
    const run = async () => {
      const q = input.value.trim();
      abort?.abort();
      if (q.length < 2) {
        list.hidden = true;
        return;
      }
      abort = new AbortController();
      try {
        const results = await geocode(q, abort.signal);
        fill(
          list,
          results.length === 0
            ? h('li', { class: 'muted' }, 'No matches')
            : results.map((r) =>
                h(
                  'li',
                  null,
                  h(
                    'button',
                    {
                      onclick: () => {
                        list.hidden = true;
                        input.value = '';
                        const place = places.add({ name: r.name, lat: r.latitude, lon: r.longitude, label: r.admin1 });
                        this.map.flyTo({ center: [place.lon, place.lat], zoom: Math.max(this.map.getZoom(), 10) });
                        void this.inspect(place, place.name);
                      },
                    },
                    h('strong', null, r.name),
                    h('span', { class: 'muted' }, ` ${[r.admin1, r.country_code].filter(Boolean).join(', ')}`),
                  ),
                ),
              ),
        );
        list.hidden = false;
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          fill(list, h('li', { class: 'muted' }, 'Search unavailable'));
          list.hidden = false;
        }
      }
    };
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => void run(), 250);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') list.hidden = true;
    });
    document.addEventListener('click', (e) => {
      if (!(e.target as Element).closest('.search')) list.hidden = true;
    });
    return h('div', { class: 'search' }, icon(ICONS.search, 15), input, list);
  }

  // ── Routing and lifecycle ──

  private async route(): Promise<void> {
    const id = (location.hash.replace(/^#\/?/, '').split(/[?/]/)[0] || load<string>('workspace', 'water')) as WorkspaceId;
    const ws = this.workspaces.find((w) => w.id === id) ?? this.workspaces[0]!;
    if (this.active?.id === ws.id) return;
    save('workspace', ws.id);
    // Keep anything after the id (e.g. #/lab?lat=..&lon=..) for the workspace to read.
    const own = location.hash === `#/${ws.id}` || location.hash.startsWith(`#/${ws.id}?`) || location.hash.startsWith(`#/${ws.id}/`);
    if (!own) history.replaceState(null, '', `#/${ws.id}`);
    for (const [wid, tab] of this.tabs) {
      tab.classList.toggle('on', wid === ws.id);
      if (wid === ws.id) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
    document.documentElement.style.setProperty('--ws', ws.color);
    document.title = `${ws.name} · Spyglass`;
    await this.mount(ws);
  }

  private unmount(): void {
    const a = this.active;
    if (!a) return;
    a.abort.abort();
    try {
      a.cleanup?.();
    } catch (err) {
      console.warn(err);
    }
    for (const m of a.markers) m.remove();
    for (const id of a.layers.reverse()) if (this.map.getLayer(id)) this.map.removeLayer(id);
    for (const id of a.sources) if (this.map.getSource(id)) this.map.removeSource(id);
    this.scrubber.clearListeners();
    this.mapClick = null;
    this.chipsEl.replaceChildren();
    this.closeInspect();
    this.active = null;
  }

  private async mount(ws: Workspace): Promise<void> {
    this.unmount();
    const seq = ++this.mountSeq;
    const abort = new AbortController();
    const state = { id: ws.id, abort, markers: [] as maplibregl.Marker[], layers: [] as string[], sources: [] as string[], cleanup: undefined as (() => void) | undefined };
    this.active = state;
    this.panel.reset();
    this.panel.setTitle(ws.name, ws.question);
    this.panelEl.classList.remove('expanded');
    this.scrubber.setVisible(true);
    this.scrubber.configure({ start: floorHour(Date.now()), end: floorHour(Date.now()) + 72 * 3600_000 });

    await this.mapReady;
    if (seq !== this.mountSeq) return;

    const ctx: WorkspaceContext = {
      map: this.map,
      panel: this.panel,
      scrubber: this.scrubber,
      chips: this.chipsApi(),
      layers: this.layersApi(state),
      loads: this.loadsApi(seq),
      signal: abort.signal,
      home: places.home(),
      isPhone: PHONE.matches,
      setMapClick: (fn) => {
        this.mapClick = fn;
      },
    };
    try {
      const cleanup = await ws.mount(ctx);
      if (seq !== this.mountSeq) {
        if (typeof cleanup === 'function') cleanup();
        return;
      }
      if (typeof cleanup === 'function') state.cleanup = cleanup;
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      console.error(err);
      fill(this.panel.answer, h('div', { class: 'error-box' }, h('strong', null, 'This workspace hit an error.'), h('p', null, String((err as Error).message ?? err))));
    }
  }

  // ── APIs given to workspaces ──

  private chipsApi(): LayerChips {
    return {
      add: (id, label, on, onToggle) => {
        const btn = h('button', { class: `chip${on ? ' on' : ''}`, 'aria-pressed': String(on), dataset: { id } }, label);
        btn.addEventListener('click', () => {
          const next = !btn.classList.contains('on');
          btn.classList.toggle('on', next);
          btn.setAttribute('aria-pressed', String(next));
          onToggle(next);
        });
        this.chipsEl.append(btn);
        return () => btn.remove();
      },
    };
  }

  private layersApi(state: { markers: maplibregl.Marker[]; layers: string[]; sources: string[] }): MapLayers {
    const map = this.map;
    return {
      addSource: (id, source) => {
        if (map.getSource(id)) return;
        map.addSource(id, source);
        state.sources.push(id);
      },
      addLayer: (layer, beforeId) => {
        if (map.getLayer(layer.id)) return;
        map.addLayer(layer, beforeId && map.getLayer(beforeId) ? beforeId : undefined);
        state.layers.push(layer.id);
      },
      setVisible: (id, visible) => {
        if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
      },
      marker: (lngLat, el, opts) => {
        const m = new maplibregl.Marker({ element: el, anchor: opts?.anchor ?? 'center' }).setLngLat(lngLat).addTo(map);
        state.markers.push(m);
        return m;
      },
      removeMarker: (m) => {
        m.remove();
        const i = state.markers.indexOf(m);
        if (i >= 0) state.markers.splice(i, 1);
      },
      fit: (points, opts) => {
        if (points.length === 0) return;
        const pad = opts?.padding ?? 60;
        const left = PHONE.matches ? pad : (this.panelEl.offsetWidth || 0) + pad;
        // Phone: the answer sheet (52vh) plus the scrubber above it cover the bottom.
        const bottom = PHONE.matches ? Math.round(window.innerHeight * 0.52) + 80 : 110;
        if (points.length === 1) {
          map.easeTo({ center: points[0]!, zoom: opts?.maxZoom ?? 10, padding: { left, top: pad, right: pad, bottom } });
          return;
        }
        const b = new maplibregl.LngLatBounds(points[0]!, points[0]!);
        for (const p of points) b.extend(p);
        map.fitBounds(b, { padding: { left, top: pad + 30, right: pad, bottom }, maxZoom: opts?.maxZoom ?? 11, duration: 600 });
      },
    };
  }

  private loadsApi(seq: number): LoadTracker {
    const status = this.panel.status;
    const pending = new Set<string>();
    const done: FetchMeta[] = [];
    const failed: string[] = [];
    const t0 = performance.now();
    const render = () => {
      if (seq !== this.mountSeq) return;
      if (pending.size > 0) {
        status.className = 'status loading';
        status.textContent = `Loading ${[...pending].join(', ')}…`;
      } else if (failed.length > 0) {
        status.className = 'status warn';
        status.textContent = `Loaded in ${secs(performance.now() - t0)} · unavailable: ${failed.join(', ')}`;
      } else {
        status.className = 'status ok';
        status.textContent = `Loaded in ${secs(performance.now() - t0)}`;
      }
      fill(
        this.panel.rawLog,
        h('div', { class: 'k' }, 'Requests'),
        h(
          'table',
          { class: 'tbl' },
          h('tbody', null, done.map((m) => h('tr', null, h('td', null, m.source), h('td', { class: 'mono' }, m.cached ? 'cached' : secs(m.ms)), h('td', null, h('a', { href: m.url, target: '_blank', rel: 'noopener' }, 'open'))))),
        ),
      );
    };
    return {
      start: (label) => {
        pending.add(label);
        render();
        return (meta) => {
          pending.delete(label);
          if (meta) done.push(...(Array.isArray(meta) ? meta : [meta]));
          render();
        };
      },
      fail: (label, err) => {
        if ((err as Error)?.name === 'AbortError') return;
        console.warn(label, err);
        pending.delete(label);
        failed.push(label);
        render();
      },
    };
  }

  // ── Inspect card ──

  private closeInspect(): void {
    this.inspectAbort?.abort();
    this.inspectEl.hidden = true;
    this.inspectMarker?.remove();
    this.inspectMarker = null;
  }

  /** Point forecast anywhere: tap the map or pick a search result. */
  async inspect(p: { lat: number; lon: number }, name?: string): Promise<void> {
    this.inspectAbort?.abort();
    const abort = (this.inspectAbort = new AbortController());
    this.inspectMarker?.remove();
    this.inspectMarker = new maplibregl.Marker({ color: '#E6EDF5', scale: 0.7 }).setLngLat([p.lon, p.lat]).addTo(this.map);
    const title = name ?? `${p.lat.toFixed(3)}, ${p.lon.toFixed(3)}`;
    const close = h('button', { class: 'btn icon ghost', 'aria-label': 'Close', onclick: () => this.closeInspect() }, icon(ICONS.close, 14));
    const body = h('div', { class: 'inspect-body muted' }, 'Loading point forecast…');
    fill(this.inspectEl, h('div', { class: 'row' }, h('strong', null, title), h('div', { class: 'sp' }), close), body);
    this.inspectEl.hidden = false;
    try {
      const f = await forecast({
        lat: p.lat,
        lon: p.lon,
        hourly: ['temperature_2m', 'wind_speed_10m', 'wind_gusts_10m', 'wind_direction_10m', 'precipitation_probability', 'precipitation', 'weather_code'],
        forecastDays: 4,
        signal: abort.signal,
      });
      const render = (t: number) => {
        const hr = f.hourly;
        const i = indexAt(hr.times, t);
        const v = (k: string) => hr.values[k]?.[i] ?? null;
        fill(
          body,
          h('div', { class: 'k' }, dayHm(hr.times[i] ?? t)),
          h(
            'div',
            { class: 'inspect-grid' },
            h('div', null, h('span', { class: 'big' }, num(v('wind_speed_10m'))), ' kt ', h('span', { class: 'muted' }, `G${num(v('wind_gusts_10m'))} ${compass(v('wind_direction_10m'))}`)),
            h('div', null, h('span', { class: 'big' }, `${num(v('temperature_2m'))}°`)),
            h('div', null, h('span', { class: 'big' }, `${num(v('precipitation_probability'))}%`), h('span', { class: 'muted' }, ' rain')),
          ),
          timeChart({
            times: hr.times,
            series: [
              { values: hr.values.wind_gusts_10m ?? [], color: COLORS.wind, dash: '3 2', width: 1.2 },
              { values: hr.values.wind_speed_10m ?? [], color: COLORS.wind, area: true },
              { values: hr.values.precipitation ?? [], color: COLORS.water, bars: true },
            ],
            yUnit: 'kt',
            cursor: t,
            now: true,
            height: 90,
            onPick: (tt) => this.scrubber.set(tt),
          }),
          h(
            'div',
            { class: 'row small muted' },
            h('span', null, `Open-Meteo best match · grid ${num(hr.elevation)} m`),
            h('div', { class: 'sp' }),
            h('a', { href: hr.meta.url, target: '_blank', rel: 'noopener' }, 'Raw'),
            h(
              'button',
              {
                class: 'btn small',
                onclick: () => {
                  places.add({ name: name ?? title, lat: p.lat, lon: p.lon });
                  this.toast(`Saved ${name ?? title}`);
                },
              },
              icon(ICONS.star, 12),
              'Save',
            ),
          ),
        );
      };
      render(this.scrubber.value);
      const off = this.scrubber.onChange(render);
      abort.signal.addEventListener('abort', off, { once: true });
    } catch (err) {
      if ((err as Error).name !== 'AbortError') fill(body, `Point forecast unavailable (${(err as Error).message}).`);
    }
  }

  toast(text: string): void {
    const t = h('div', { class: 'toast', role: 'status' }, text);
    document.body.append(t);
    setTimeout(() => t.remove(), 3500);
  }
}

