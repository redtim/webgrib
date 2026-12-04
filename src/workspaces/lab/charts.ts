/** Lab-only SVG charts: the ensemble plume (members + 10–90 % band) and a simple Skew-T. */

import { s } from '../../app/dom.js';
import { COLORS } from '../../app/charts.js';
import { day, startOfDay } from '../../app/format.js';
import { dryAdiabatC, skewXY, type SkewFrame, type SoundingLevel } from './rules.js';

export interface PlumeOptions {
  times: number[];
  members: (number | null)[][];
  mean: (number | null)[];
  p10: (number | null)[];
  p90: (number | null)[];
  color: string;
  unit: string;
  cursor?: number | null;
  onPick?: (t: number) => void;
  height?: number;
  ariaLabel?: string;
}

/** Every member thin, the mean bold, the 10–90th percentile band shaded. */
export function plumeChart(o: PlumeOptions): SVGSVGElement {
  const W = 400;
  const H = o.height ?? 130;
  const L = 30;
  const R = 6;
  const T = 8;
  const B = 18;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', preserveAspectRatio: 'none', class: 'chart', role: 'img', 'aria-label': o.ariaLabel ?? 'Ensemble plume', style: { height: `${H}px` } });
  const times = o.times;
  let lo = Infinity;
  let hi = -Infinity;
  for (const m of o.members) for (const v of m) if (v != null && Number.isFinite(v)) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  if (times.length < 2 || !Number.isFinite(lo)) {
    svg.append(s('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', fill: COLORS.dim, 'font-size': 11 }, 'No data'));
    return svg;
  }
  if (lo === hi) {
    lo -= 1;
    hi += 1;
  }
  const pad = (hi - lo) * 0.06;
  lo -= pad;
  hi += pad;
  const t0 = times[0]!;
  const t1 = times[times.length - 1]!;
  const x = (t: number) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
  const y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);

  // Grid
  const raw = (hi - lo) / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const f = raw / mag;
  const step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag;
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
    svg.append(s('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: COLORS.grid }));
    svg.append(s('text', { x: L - 4, y: y(v) + 3, 'text-anchor': 'end', fill: COLORS.dim, 'font-size': 9 }, `${+v.toFixed(2)}`));
  }
  svg.append(s('text', { x: 2, y: T + 2, fill: COLORS.dim, 'font-size': 9, 'dominant-baseline': 'hanging' }, o.unit));
  for (let d = startOfDay(t0) + 86400_000; d < t1; d += 86400_000) {
    svg.append(s('line', { x1: x(d), x2: x(d), y1: T, y2: H - B, stroke: '#2A3750' }));
    svg.append(s('text', { x: x(d + 43200_000), y: H - 5, 'text-anchor': 'middle', fill: COLORS.dim, 'font-size': 9 }, day(d)));
  }

  // 10–90 % band
  let top = '';
  let bottom = '';
  const segs: string[] = [];
  const flush = () => {
    if (top) segs.push(`${top} ${bottom} Z`);
    top = '';
    bottom = '';
  };
  times.forEach((t, i) => {
    const a = o.p10[i];
    const b = o.p90[i];
    if (a == null || b == null) return flush();
    top += `${top ? 'L' : 'M'}${x(t).toFixed(1)},${y(b).toFixed(1)}`;
    bottom = `L${x(t).toFixed(1)},${y(a).toFixed(1)}${bottom}`;
  });
  flush();
  for (const d of segs) svg.append(s('path', { d, fill: o.color, opacity: 0.2 }));

  const path = (vals: (number | null)[]) => {
    let d = '';
    let open = false;
    vals.forEach((v, i) => {
      if (v == null || !Number.isFinite(v)) {
        open = false;
        return;
      }
      d += `${open ? 'L' : 'M'}${x(times[i]!).toFixed(1)},${y(v).toFixed(1)}`;
      open = true;
    });
    return d;
  };
  for (const m of o.members) svg.append(s('path', { d: path(m), fill: 'none', stroke: o.color, 'stroke-width': 0.7, opacity: 0.35, 'vector-effect': 'non-scaling-stroke' }));
  svg.append(s('path', { d: path(o.mean), fill: 'none', stroke: COLORS.text, 'stroke-width': 2.2, 'vector-effect': 'non-scaling-stroke' }));

  if (o.cursor != null && o.cursor >= t0 && o.cursor <= t1) {
    svg.append(s('line', { x1: x(o.cursor), x2: x(o.cursor), y1: T - 2, y2: H - B, stroke: COLORS.text, 'stroke-width': 1.5 }));
  }
  if (o.onPick) {
    const pick = o.onPick;
    svg.style.cursor = 'crosshair';
    svg.addEventListener('click', (e) => {
      const r = svg.getBoundingClientRect();
      const fx = ((e.clientX - r.left) / r.width) * W;
      pick(Math.max(t0, Math.min(t1, t0 + ((fx - L) / (W - L - R)) * (t1 - t0))));
    });
  }
  return svg;
}

/**
 * A plain Skew-T log-p diagram: isotherms every 10 °C, dry adiabats, the
 * temperature (red) and dew point (green) profiles, wind speed/direction per level.
 */
export function skewT(levels: SoundingLevel[], ariaLabel: string): SVGSVGElement {
  const W = 400;
  const H = 360;
  const L = 34;
  const R = 62;
  const T = 8;
  const B = 18;
  const frame: SkewFrame = { width: W - L - R, height: H - T - B, pBottom: 1050, pTop: 100, tMin: -40, tMax: 40 };
  const P = (t: number, p: number) => {
    const q = skewXY(t, p, frame);
    return { x: q.x + L, y: q.y + T };
  };
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', class: 'chart', role: 'img', 'aria-label': ariaLabel });
  const clipId = `lab-skewclip-${Math.random().toString(36).slice(2, 8)}`;
  svg.append(s('defs', null, s('clipPath', { id: clipId }, s('rect', { x: L, y: T, width: frame.width, height: frame.height }))));
  const plot = s('g', { 'clip-path': `url(#${clipId})` });
  svg.append(s('rect', { x: L, y: T, width: frame.width, height: frame.height, fill: 'none', stroke: COLORS.grid }));

  // Isobars
  for (const p of [1000, 925, 850, 700, 500, 400, 300, 250, 200, 150, 100]) {
    const yy = P(0, p).y;
    svg.append(s('line', { x1: L, x2: W - R, y1: yy, y2: yy, stroke: COLORS.grid }));
    svg.append(s('text', { x: L - 4, y: yy + 3, 'text-anchor': 'end', fill: COLORS.dim, 'font-size': 9 }, String(p)));
  }
  // Isotherms
  for (let t = -120; t <= 40; t += 10) {
    const a = P(t, 1050);
    const b = P(t, 100);
    plot.append(s('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, stroke: t === 0 ? '#3B4C6B' : '#1C2638', 'stroke-width': t === 0 ? 1.2 : 1 }));
    if (t >= -40 && t <= 40 && t % 20 === 0) svg.append(s('text', { x: a.x, y: H - 5, 'text-anchor': 'middle', fill: COLORS.dim, 'font-size': 9 }, `${t}°`));
  }
  // Dry adiabats
  for (let th = 250; th <= 450; th += 10) {
    let d = '';
    for (let p = 1050; p >= 100; p -= 25) {
      const q = P(dryAdiabatC(th, p), p);
      d += `${d ? 'L' : 'M'}${q.x.toFixed(1)},${q.y.toFixed(1)}`;
    }
    plot.append(s('path', { d, fill: 'none', stroke: '#3a2f22', 'stroke-width': 1, 'stroke-dasharray': '3 3' }));
  }
  const line = (pts: Array<{ t: number | null; p: number }>, color: string) => {
    let d = '';
    for (const pt of pts) {
      if (pt.t == null) continue;
      const q = P(pt.t, pt.p);
      d += `${d ? 'L' : 'M'}${q.x.toFixed(1)},${q.y.toFixed(1)}`;
    }
    plot.append(s('path', { d, fill: 'none', stroke: color, 'stroke-width': 2.4, 'stroke-linejoin': 'round' }));
  };
  line(levels.map((l) => ({ t: l.td, p: l.p })), COLORS.go);
  line(levels.map((l) => ({ t: l.t, p: l.p })), COLORS.over);
  svg.append(plot);

  // Winds on the right
  const xw = W - R + 12;
  for (const l of levels) {
    if (![1000, 925, 850, 700, 500, 300, 250, 200, 150, 100].includes(l.p) || l.ws == null) continue;
    const yy = P(0, l.p).y;
    if (l.wd != null) svg.append(s('path', { d: 'M0,-6 L3.5,4 L0,2 L-3.5,4 Z', fill: COLORS.muted, transform: `translate(${xw},${yy.toFixed(1)}) rotate(${(l.wd + 180) % 360})` }));
    svg.append(s('text', { x: xw + 9, y: yy + 3, fill: COLORS.muted, 'font-size': 9 }, `${Math.round(l.ws)} kt`));
  }
  return svg;
}
