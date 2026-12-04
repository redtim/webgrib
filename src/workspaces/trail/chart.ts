/**
 * Along-route chart: miles on x, elevation as an area, temperature (line,
 * right axis) and rain probability (bars) at the time you reach each point.
 */

import { s, h } from '../../app/dom.js';
import { COLORS } from '../../app/charts.js';
import { hm } from '../../app/format.js';
import type { RouteStop, Sample } from './rules.js';

const TEMP = '#FB923C';

export function routeChart(o: {
  samples: Sample[];
  stops: RouteStop[];
  cursor: number | null;
  onPick?: (t: number) => void;
}): HTMLElement {
  const W = 400;
  const H = 170;
  const L = 34;
  const R = 30;
  const T = 16;
  const B = 18;
  const svg = s('svg', {
    viewBox: `0 0 ${W} ${H}`,
    width: '100%',
    preserveAspectRatio: 'none',
    class: 'chart',
    role: 'img',
    'aria-label': 'Elevation, temperature and rain chance along the route',
    style: { height: `${H}px` },
  });
  const smp = o.samples;
  if (smp.length < 2) return h('div', null, svg);
  const maxMi = smp[smp.length - 1]!.mi || 1;
  const x = (mi: number) => L + (mi / maxMi) * (W - L - R);
  const elevs = smp.map((p) => p.elevFt);
  const eLo = Math.max(0, Math.min(...elevs) - 200);
  const eHi = Math.max(...elevs) + 150;
  const yE = (v: number) => T + (1 - (v - eLo) / (eHi - eLo)) * (H - T - B);
  const temps = smp.map((p) => p.c?.tempF).filter((v): v is number => v != null);
  const tLo = temps.length ? Math.floor(Math.min(...temps) - 3) : 0;
  const tHi = temps.length ? Math.ceil(Math.max(...temps) + 3) : 1;
  const yT = (v: number) => T + (1 - (v - tLo) / (tHi - tLo)) * (H - T - B);
  const yP = (v: number) => H - B - (v / 100) * (H - T - B);

  // Exposed stretches
  for (let i = 0; i < smp.length - 1; i++) {
    const a = smp[i]!;
    const b = smp[i + 1]!;
    if (a.exposed && b.exposed) svg.append(s('rect', { x: x(a.mi), y: T, width: x(b.mi) - x(a.mi), height: H - T - B, fill: COLORS.marginal, opacity: 0.08 }));
  }
  for (const st of o.stops) {
    if (st.exposed) svg.append(s('rect', { x: x(Math.max(0, st.mi - 0.15)), y: T, width: x(Math.min(maxMi, st.mi + 0.15)) - x(Math.max(0, st.mi - 0.15)), height: H - T - B, fill: COLORS.marginal, opacity: 0.12 }));
  }

  // Rain % bars
  const bw = Math.max(3, ((W - L - R) / smp.length) * 0.5);
  for (const p of smp) {
    const v = p.c?.pop;
    if (v == null || v <= 0) continue;
    svg.append(s('rect', { x: x(p.mi) - bw / 2, y: yP(v), width: bw, height: H - B - yP(v), fill: COLORS.water, opacity: 0.55 }));
  }

  // Elevation area
  const pts = smp.map((p) => `${x(p.mi).toFixed(1)},${yE(p.elevFt).toFixed(1)}`);
  svg.append(s('path', { d: `M${x(0)},${H - B} L${pts.join(' L')} L${x(maxMi)},${H - B} Z`, fill: COLORS.trail, opacity: 0.16 }));
  svg.append(s('path', { d: `M${pts.join(' L')}`, fill: 'none', stroke: COLORS.trail, 'stroke-width': 1.4, 'vector-effect': 'non-scaling-stroke' }));

  // Temperature
  let d = '';
  for (const p of smp) {
    if (p.c?.tempF == null) continue;
    d += `${d ? 'L' : 'M'}${x(p.mi).toFixed(1)},${yT(p.c.tempF).toFixed(1)}`;
  }
  if (d) svg.append(s('path', { d, fill: 'none', stroke: TEMP, 'stroke-width': 1.8, 'vector-effect': 'non-scaling-stroke' }));

  // Axes labels
  svg.append(s('text', { x: L - 4, y: yE(eHi - 150) + 3, 'text-anchor': 'end', fill: COLORS.dim, 'font-size': 9 }, `${Math.round(eHi - 150).toLocaleString('en-US')}`));
  svg.append(s('text', { x: L - 4, y: yE(eLo + 200) + 3, 'text-anchor': 'end', fill: COLORS.dim, 'font-size': 9 }, `${Math.round(eLo + 200).toLocaleString('en-US')}`));
  svg.append(s('text', { x: 2, y: 9, fill: COLORS.dim, 'font-size': 9 }, 'ft'));
  if (temps.length) {
    svg.append(s('text', { x: W - R + 4, y: yT(tHi - 3) + 3, fill: TEMP, 'font-size': 9 }, `${tHi - 3}°`));
    svg.append(s('text', { x: W - R + 4, y: yT(tLo + 3) + 3, fill: TEMP, 'font-size': 9 }, `${tLo + 3}°`));
  }
  const step = maxMi > 12 ? 4 : 2;
  for (let m = 0; m <= maxMi + 1e-6; m += step) {
    svg.append(s('text', { x: x(m), y: H - 5, 'text-anchor': 'middle', fill: COLORS.dim, 'font-size': 9 }, m === 0 ? '0 mi' : `${m}`));
  }

  // Stops: tick + ETA along the top
  let lastX = -99;
  o.stops.forEach((st, i) => {
    const sp = smp.find((p) => p.stop === i && Math.abs(p.mi - st.mi) < 1e-6);
    svg.append(s('line', { x1: x(st.mi), x2: x(st.mi), y1: T, y2: H - B, stroke: '#2A3750', 'stroke-width': 1, 'stroke-dasharray': '2 3' }));
    if (sp && x(st.mi) - lastX > 26) {
      svg.append(s('text', { x: x(st.mi), y: 10, 'text-anchor': 'middle', fill: st.exposed ? COLORS.marginal : COLORS.muted, 'font-size': 9 }, hm(sp.t)));
      lastX = x(st.mi);
    }
  });

  // Cursor (where you are at the scrubber time)
  if (o.cursor != null && o.cursor >= smp[0]!.t && o.cursor <= smp[smp.length - 1]!.t) {
    let mi = 0;
    for (let i = 0; i < smp.length - 1; i++) {
      const a = smp[i]!;
      const b = smp[i + 1]!;
      if (o.cursor >= a.t && o.cursor <= b.t) {
        mi = a.mi + ((o.cursor - a.t) / Math.max(1, b.t - a.t)) * (b.mi - a.mi);
        break;
      }
    }
    svg.append(s('line', { x1: x(mi), x2: x(mi), y1: T - 2, y2: H - B, stroke: COLORS.text, 'stroke-width': 1.5 }));
  }

  if (o.onPick) {
    const pick = o.onPick;
    svg.style.cursor = 'crosshair';
    svg.addEventListener('click', (e) => {
      const r = svg.getBoundingClientRect();
      const mi = Math.max(0, Math.min(maxMi, ((((e.clientX - r.left) / r.width) * W - L) / (W - L - R)) * maxMi));
      for (let i = 0; i < smp.length - 1; i++) {
        const a = smp[i]!;
        const b = smp[i + 1]!;
        if (mi >= a.mi && mi <= b.mi) return pick(a.t + ((mi - a.mi) / Math.max(1e-6, b.mi - a.mi)) * (b.t - a.t));
      }
    });
  }

  const legend = h(
    'div',
    { class: 'legend-row', style: { marginTop: '4px' } },
    h('span', null, h('i', { style: { background: COLORS.trail, opacity: '0.6' } }), 'Elevation'),
    h('span', null, h('i', { style: { background: TEMP } }), 'Temp °F'),
    h('span', null, h('i', { style: { background: COLORS.water } }), 'Rain %'),
    h('span', null, h('i', { style: { background: COLORS.marginal, opacity: '0.5' } }), 'Exposed'),
  );
  return h('div', null, svg, legend);
}
