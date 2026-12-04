/** The radar time bar, in place of the forecast timeline: Live or Past, playback and the scans on a slider. */

import type { RadarController, RadarSnapshot } from '../../radar/controller.js';
import { clockTime, nearestSlot, scanLabel, tickPositions } from './rules.js';

const LOOP_LENGTHS = [1, 6, 10, 20];
/** Keeps "N min ago" current when nothing else changes. */
const AGE_REFRESH_MS = 30_000;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

export class RadarBar {
  private readonly modes = new Map<'live' | 'archive', HTMLButtonElement>();
  private readonly play = el('button', 'radar-play');
  private readonly track = el('div', 'radar-track');
  private readonly ticks = el('div', 'radar-ticks');
  private readonly thumb = el('div', 'radar-thumb');
  private readonly first = el('span');
  private readonly last = el('span');
  private readonly when = el('div', 'radar-when');
  private readonly whenMain = el('div', 'radar-when-main');
  private readonly whenSub = el('div', 'radar-when-sub');
  private readonly length = el('select', 'radar-length');
  private positions: number[] = [];
  private drawnTicks = '';
  private snapshot: RadarSnapshot | null = null;
  private ageTimer: number | undefined;

  constructor(private readonly root: HTMLElement, private readonly controller: RadarController) {
    const modes = el('div', 'radar-segment');
    for (const [mode, name] of [['live', 'Live'], ['archive', 'Past']] as const) {
      const button = el('button', '', name);
      button.addEventListener('click', () => controller.setMode(mode));
      this.modes.set(mode, button);
      modes.appendChild(button);
    }

    this.play.addEventListener('click', () => controller.setPlaying(!controller.snapshot().playing));

    this.track.setAttribute('role', 'slider');
    this.track.setAttribute('aria-label', 'Scan');
    this.track.tabIndex = 0;
    this.track.append(el('div', 'radar-rail'), this.ticks, this.thumb);
    this.track.addEventListener('pointerdown', (event) => {
      this.track.setPointerCapture(event.pointerId);
      controller.setPlaying(false);
      this.seekTo(event.clientX);
    });
    this.track.addEventListener('pointermove', (event) => {
      if (this.track.hasPointerCapture(event.pointerId)) this.seekTo(event.clientX);
    });

    const ends = el('div', 'radar-bar-ends');
    ends.append(this.first, this.last);
    const slider = el('div', 'radar-slider');
    slider.append(this.track, ends);

    this.when.append(this.whenMain, this.whenSub);
    this.length.setAttribute('aria-label', 'Loop length');
    for (const count of LOOP_LENGTHS) {
      this.length.appendChild(new Option(count === 1 ? '1 scan' : `${count} scans`, String(count)));
    }
    this.length.addEventListener('change', () => controller.setLoopLength(Number(this.length.value)));

    const row = el('div', 'radar-bar-row');
    row.append(modes, this.play, slider, this.when, this.length);
    root.appendChild(row);
    // The layer list ends above the bar, whose height varies.
    new ResizeObserver(() => {
      document.documentElement.style.setProperty('--radar-bar-h', `${root.offsetHeight}px`);
    }).observe(root);
  }

  render(snapshot: RadarSnapshot): void {
    this.snapshot = snapshot;
    this.root.hidden = false;
    this.ageTimer ??= window.setInterval(() => this.drawWhen(), AGE_REFRESH_MS);

    const { view, slots, index, playing, loopLength } = snapshot;
    for (const [mode, button] of this.modes) button.setAttribute('aria-pressed', String(mode === view.mode));
    this.root.classList.toggle('past', view.mode === 'archive');
    this.play.textContent = playing ? '❚❚' : '▶';
    this.play.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    this.play.disabled = slots.filter((s) => s.loaded).length < 2 && !playing;
    this.length.hidden = view.mode !== 'live';
    this.length.value = String(loopLength);

    const signature = `${view.zone} ${slots.map((s) => `${s.key}${s.loaded}`).join()}`;
    if (signature !== this.drawnTicks) {
      this.drawnTicks = signature;
      this.positions = tickPositions(slots);
      this.ticks.replaceChildren(...slots.map((slot, i) => {
        const tick = el('i', slot.loaded ? '' : 'pending');
        tick.style.left = `${this.positions[i]}%`;
        return tick;
      }));
      this.first.textContent = slots.length > 1 ? clockTime(slots[0]!.time, view.zone) : '';
      this.last.textContent = slots.length > 0 ? clockTime(slots[slots.length - 1]!.time, view.zone) : '';
    }

    this.thumb.hidden = index < 0;
    if (index >= 0) this.thumb.style.left = `${this.positions[index]}%`;
    this.track.setAttribute('aria-valuemin', '1');
    this.track.setAttribute('aria-valuemax', String(Math.max(1, slots.length)));
    this.track.setAttribute('aria-valuenow', String(Math.max(0, index) + 1));
    this.drawWhen();
  }

  hide(): void {
    this.root.hidden = true;
    window.clearInterval(this.ageTimer);
    this.ageTimer = undefined;
  }

  /** The scan in view: its time, once, with its age or place in the loop. */
  private drawWhen(): void {
    const { view, slots, index } = this.snapshot!;
    const slot = slots[index];
    const label = slot ? scanLabel(slot.time, view, index, slots.length, Date.now()) : null;
    this.whenMain.textContent = label?.main ?? '';
    this.whenSub.textContent = label?.sub ?? '';
    this.track.setAttribute('aria-valuetext', label ? `${label.main} ${label.sub}` : 'No scans');
  }

  private seekTo(clientX: number): void {
    const box = this.ticks.getBoundingClientRect();
    const slot = nearestSlot(this.positions, ((clientX - box.left) / box.width) * 100);
    if (slot >= 0) this.controller.seek(slot);
  }
}
