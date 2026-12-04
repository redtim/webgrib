/**
 * Small SVG charts. They scale to their container's width (viewBox) and are
 * cheap enough to rebuild whenever the time cursor moves.
 */

import { s, h } from './dom.js';
import { hm, day, hourOf, startOfDay } from './format.js';

export const COLORS = {
  go: '#34D399',
  marginal: '#FBBF24',
  nogo: '#475569',
  over: '#F87171',
  text: '#E6EDF5',
  muted: '#9AA8BA',
  dim: '#7B8899',
  grid: '#1F2A3C',
  surface: '#141C2A',
  water: '#38BDF8',
  wind: '#2DD4BF',
  snow: '#A5B4FC',
  trail: '#A3E635',
  watch: '#FBBF24',
  lab: '#F472B6',
};

export type Verdict = 'go' | 'marginal' | 'nogo' | 'over' | 'none';

export function verdictColor(v: Verdict): string {
  return v === 'none' ? '#243044' : COLORS[v];
}

export interface LineSeries {
  values: (number | null)[];
  color: string;
  label?: string;
  width?: number;
  dash?: string;
  /** Fill down to the axis. */
  area?: boolean;
  /** Draw as bars instead of a line. */
  bars?: boolean;
  opacity?: number;
}

export interface Threshold {
  y: number;
  label?: string;
  color?: string;
}

export interface Band {
  from: number;
  to: number;
  color: string;
}

export interface TimeChartOptions {
  times: number[];
  series: LineSeries[];
  height?: number;
  /** Logical width used for the viewBox. */
  width?: number;
  yMin?: number;
  yMax?: number;
  yUnit?: string;
  thresholds?: Threshold[];
  /** Shaded time spans, e.g. the "on" window. */
  bands?: Band[];
  /** Vertical cursor at this time. */
  cursor?: number | null;
  /** Show a "now" marker. */
  now?: boolean;
  /** Arrows along the top, degrees the wind comes from. */
  arrows?: (number | null)[];
  onPick?: (t: number) => void;
  ariaLabel?: string;
}

function extent(series: LineSeries[], thresholds: Threshold[] = []): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const sr of series) for (const v of sr.values) if (v != null && Number.isFinite(v)) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  for (const t of thresholds) {
    lo = Math.min(lo, t.y);
    hi = Math.max(hi, t.y);
  }
  if (!Number.isFinite(lo)) return [0, 1];
  if (lo === hi) return [lo - 1, hi + 1];
  return [lo, hi];
}

function niceStep(range: number, target: number): number {
  const raw = range / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const f = raw / mag;
  return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag;
}

/** Line/area/bar chart over time with day dividers, thresholds and a cursor. */
export function timeChart(o: TimeChartOptions): SVGSVGElement {
  const W = o.width ?? 400;
  const H = o.height ?? 120;
  const L = 30;
  const R = 6;
  const T = o.arrows ? 20 : 8;
  const B = 18;
  const times = o.times;
  const svg = s('svg', {
    viewBox: `0 0 ${W} ${H}`,
    width: '100%',
    preserveAspectRatio: 'none',
    class: 'chart',
    role: 'img',
    'aria-label': o.ariaLabel ?? 'Time series chart',
    style: { height: `${H}px` },
  });
  if (times.length < 2) {
    svg.append(s('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', fill: COLORS.dim, 'font-size': 11 }, 'No data'));
    return svg;
  }
  const t0 = times[0]!;
  const t1 = times[times.length - 1]!;
  let [lo, hi] = extent(o.series, o.thresholds);
  if (o.yMin != null) lo = o.yMin;
  else if (lo > 0 && lo < hi * 0.35) lo = 0;
  if (o.yMax != null) hi = Math.max(o.yMax, o.yMin != null ? o.yMin + 1e-6 : hi);
  const pad = (hi - lo) * 0.08;
  if (o.yMax == null) hi += pad;
  if (o.yMin == null && lo !== 0) lo -= pad;
  const x = (t: number) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
  const y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);

  // Bands
  for (const b of o.bands ?? []) {
    const a = Math.max(t0, b.from);
    const z = Math.min(t1, b.to);
    if (z <= a) continue;
    svg.append(s('rect', { x: x(a), y: T, width: x(z) - x(a), height: H - T - B, fill: b.color, opacity: 0.16 }));
  }

  // Y grid
  const step = niceStep(hi - lo, 3);
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) {
    svg.append(s('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: COLORS.grid, 'stroke-width': 1 }));
    svg.append(s('text', { x: L - 4, y: y(v) + 3, 'text-anchor': 'end', fill: COLORS.dim, 'font-size': 9 }, `${+v.toFixed(2)}`));
  }
  if (o.yUnit) svg.append(s('text', { x: 2, y: T + 2, fill: COLORS.dim, 'font-size': 9, 'dominant-baseline': 'hanging' }, o.yUnit));

  // Day dividers and hour ticks
  const span = t1 - t0;
  for (let d = startOfDay(t0) + 86400_000; d < t1; d += 86400_000) {
    svg.append(s('line', { x1: x(d), x2: x(d), y1: T, y2: H - B, stroke: '#2A3750', 'stroke-width': 1 }));
  }
  const tickEvery = span > 4 * 86400_000 ? 24 : span > 36 * 3600_000 ? 12 : span > 12 * 3600_000 ? 6 : 3;
  for (const t of times) {
    const hr = hourOf(t);
    if (new Date(t).getMinutes() !== 0 || hr % tickEvery !== 0) continue;
    const label = hr === 0 || tickEvery === 24 ? day(t) : hm(t).slice(0, 2);
    svg.append(s('text', { x: x(t), y: H - 5, 'text-anchor': 'middle', fill: COLORS.dim, 'font-size': 9 }, label));
  }

  // Thresholds
  for (const th of o.thresholds ?? []) {
    if (th.y < lo || th.y > hi) continue;
    svg.append(s('line', { x1: L, x2: W - R, y1: y(th.y), y2: y(th.y), stroke: th.color ?? COLORS.over, 'stroke-width': 1, 'stroke-dasharray': '4 3' }));
    if (th.label) svg.append(s('text', { x: W - R - 2, y: y(th.y) - 3, 'text-anchor': 'end', fill: th.color ?? COLORS.over, 'font-size': 9 }, th.label));
  }

  // Series
  const bw = Math.max(1, ((W - L - R) / times.length) * 0.7);
  for (const sr of o.series) {
    if (sr.bars) {
      sr.values.forEach((v, i) => {
        if (v == null || v <= 0) return;
        const yy = y(Math.max(lo, v));
        svg.append(s('rect', { x: x(times[i]!) - bw / 2, y: yy, width: bw, height: Math.max(0.5, y(Math.max(lo, 0)) - yy), fill: sr.color, opacity: sr.opacity ?? 0.85 }));
      });
      continue;
    }
    let d = '';
    let open = false;
    const segments: Array<[number, number][]> = [];
    let cur: [number, number][] = [];
    sr.values.forEach((v, i) => {
      if (v == null || !Number.isFinite(v)) {
        open = false;
        if (cur.length) segments.push(cur);
        cur = [];
        return;
      }
      const px = x(times[i]!);
      const py = y(v);
      d += `${open ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`;
      cur.push([px, py]);
      open = true;
    });
    if (cur.length) segments.push(cur);
    if (sr.area) {
      const base = y(Math.max(lo, 0));
      for (const seg of segments) {
        const pts = seg.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(' L');
        svg.append(s('path', { d: `M${seg[0]![0]},${base} L${pts} L${seg[seg.length - 1]![0]},${base} Z`, fill: sr.color, opacity: sr.opacity ?? 0.18 }));
      }
    }
    svg.append(s('path', { d, fill: 'none', stroke: sr.color, 'stroke-width': sr.width ?? 1.8, 'stroke-dasharray': sr.dash, opacity: sr.area ? 1 : (sr.opacity ?? 1), 'vector-effect': 'non-scaling-stroke' }));
  }

  // Wind arrows along the top
  if (o.arrows) {
    const every = Math.max(1, Math.ceil(times.length / 16));
    o.arrows.forEach((deg, i) => {
      if (deg == null || i % every !== 0) return;
      const cx = x(times[i]!);
      // Arrow points where the wind blows to.
      svg.append(
        s('path', {
          d: 'M0,-6 L3.5,4 L0,2 L-3.5,4 Z',
          fill: COLORS.muted,
          transform: `translate(${cx.toFixed(1)},10) rotate(${(deg + 180) % 360})`,
        }),
      );
    });
  }

  if (o.now) {
    const n = Date.now();
    if (n > t0 && n < t1) svg.append(s('line', { x1: x(n), x2: x(n), y1: T, y2: H - B, stroke: COLORS.muted, 'stroke-width': 1, 'stroke-dasharray': '2 2' }));
  }
  if (o.cursor != null && o.cursor >= t0 && o.cursor <= t1) {
    svg.append(s('line', { x1: x(o.cursor), x2: x(o.cursor), y1: T - 2, y2: H - B, stroke: COLORS.text, 'stroke-width': 1.5 }));
  }

  if (o.onPick) {
    const pick = o.onPick;
    svg.style.cursor = 'crosshair';
    svg.addEventListener('click', (e) => {
      const r = svg.getBoundingClientRect();
      const fx = ((e.clientX - r.left) / r.width) * W;
      const t = t0 + ((fx - L) / (W - L - R)) * (t1 - t0);
      pick(Math.max(t0, Math.min(t1, t)));
    });
  }
  return svg;
}

/** A row of coloured cells, one per item (verdict strip). */
export function strip(cells: Array<{ verdict: Verdict; title?: string; text?: string }>, height = 18): HTMLElement {
  return h(
    'div',
    { class: 'strip', style: { gridTemplateColumns: `repeat(${cells.length}, minmax(0, 1fr))` } },
    cells.map((c) =>
      h('div', { class: `strip-cell v-${c.verdict}`, title: c.title, style: { height: `${height}px` } }, c.text ?? ''),
    ),
  );
}

/** Small inline sparkline. */
export function sparkline(values: (number | null)[], color: string, width = 120, height = 28, band?: [number, number]): SVGSVGElement {
  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, width, height, 'aria-hidden': 'true', class: 'spark' });
  const vals = values.filter((v): v is number => v != null);
  if (vals.length < 2) return svg;
  const lo = Math.min(0, ...vals, band?.[0] ?? Infinity);
  const hi = Math.max(...vals, band?.[1] ?? -Infinity) * 1.05 || 1;
  const y = (v: number) => height - 2 - ((v - lo) / (hi - lo)) * (height - 4);
  const x = (i: number) => (i / (values.length - 1)) * width;
  if (band) svg.append(s('rect', { x: 0, width, y: y(band[1]), height: Math.max(0, y(band[0]) - y(band[1])), fill: COLORS.go, opacity: 0.15 }));
  let d = '';
  values.forEach((v, i) => {
    if (v == null) return;
    d += `${d ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
  });
  svg.append(s('path', { d, fill: 'none', stroke: color, 'stroke-width': 1.6 }));
  return svg;
}

/** Wind direction arrow (points where the wind blows to). */
export function arrow(fromDeg: number | null, size = 14, color = COLORS.muted): SVGSVGElement {
  const svg = s('svg', { width: size, height: size, viewBox: '-8 -8 16 16', 'aria-hidden': 'true', class: 'arrow' });
  if (fromDeg != null) svg.append(s('path', { d: 'M0,-7 L4,5 L0,2.5 L-4,5 Z', fill: color, transform: `rotate(${(fromDeg + 180) % 360})` }));
  return svg;
}
