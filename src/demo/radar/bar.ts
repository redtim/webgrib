/** The radar time bar, in place of the forecast timeline: Live or Past, playback and the scans on a slider. */

import { dateOf } from '../../radar/archive.js';
import { ArchiveBar } from '../../radar/archiveView.js';
import type { RadarController, RadarSnapshot } from '../../radar/controller.js';
import { clockTime, hourMark, nearestSlot, pastBarView, scanLabel, tickPositions } from './rules.js';

const LOOP_LENGTHS = [1, 6, 10, 20];
/** The past-range controls, found by ArchiveBar through their data attributes. */
const CHOOSE_DAY = `
  <div class="radar-day">
    <button data-archive="prev" aria-label="Previous day">‹</button>
    <input type="date" data-archive="date" aria-label="Date" />
    <button data-archive="next" aria-label="Next day">›</button>
    <span class="radar-segment">
      <button data-zone="local">Local</button><button data-zone="utc">UTC</button>
    </span>
    <span class="radar-activity">activity (from file size)</span>
  </div>
  <div data-archive="timeline"></div>`;

const CHOOSE_RANGE = `
  <label>From <input type="time" data-archive="from" /></label>
  <label><span data-archive="to-label">To</span> <input type="time" data-archive="to" /></label>
  <span class="radar-summary" data-archive="summary" role="status"></span>
  <button class="radar-load" data-archive="load" disabled>Load</button>`;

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
  private readonly slider = el('div', 'radar-slider');
  private readonly pending = el('span');
  private readonly change = el('button', 'radar-action', 'Change range');
  private readonly cancel = el('button', 'radar-action', 'Cancel loading');
  private readonly chooseDay = el('div', 'radar-choose');
  private readonly chooseRange = el('div', 'radar-range');
  private readonly archive: ArchiveBar;
  /** The viewer asked to choose again while a loaded range is held. */
  private changing = false;
  /** What the past-range controls were last drawn from, so playback does not redraw them. */
  private drawnArchive: unknown[] = [];
  private positions: number[] = [];
  private drawnTicks = '';
  private snapshot: RadarSnapshot | null = null;
  private ageTimer: number | undefined;

  constructor(private readonly root: HTMLElement, private readonly controller: RadarController) {
    const modes = el('div', 'radar-segment');
    for (const [mode, name] of [['live', 'Live'], ['archive', 'Past']] as const) {
      const button = el('button', '', name);
      button.addEventListener('click', () => {
        // Pressing Past again gives up on choosing and shows what is loaded.
        this.changing = false;
        controller.setMode(mode);
        this.redraw();
      });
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
    ends.append(this.first, this.pending, this.last);
    this.slider.append(this.track, ends);
    this.change.addEventListener('click', () => {
      controller.setPlaying(false);
      this.changing = true;
      this.redraw();
    });
    this.cancel.addEventListener('click', () => controller.cancelLoad());

    this.when.append(this.whenMain, this.whenSub);
    this.length.setAttribute('aria-label', 'Loop length');
    for (const count of LOOP_LENGTHS) {
      this.length.appendChild(new Option(count === 1 ? '1 scan' : `${count} scans`, String(count)));
    }
    this.length.addEventListener('change', () => controller.setLoopLength(Number(this.length.value)));

    const row = el('div', 'radar-bar-row');
    this.chooseDay.innerHTML = CHOOSE_DAY;
    this.chooseRange.innerHTML = CHOOSE_RANGE;
    row.append(modes, this.play, this.slider, this.when, this.length, this.change, this.cancel, this.chooseRange);
    root.append(this.chooseDay, row);
    this.archive = new ArchiveBar(root, {
      date: (date) => controller.setDate(date),
      zone: (zone) => controller.setZone(zone),
      range: (range, final) => controller.selectRange(range, final),
      load: () => {
        this.changing = false;
        void controller.loadRange();
        this.redraw();
      },
      cancel: () => controller.cancelLoad(),
      retry: () => controller.retryDay(),
    }, { hourMark });
    // The layer list ends above the bar, whose height varies.
    new ResizeObserver(() => {
      document.documentElement.style.setProperty('--radar-bar-h', `${root.offsetHeight}px`);
    }).observe(root);
  }

  render(snapshot: RadarSnapshot): void {
    this.snapshot = snapshot;
    this.root.hidden = false;
    this.ageTimer ??= window.setInterval(() => this.drawWhen(), AGE_REFRESH_MS);

    const { view, slots, index, playing, loopLength, loading } = snapshot;
    const past = view.mode === 'archive';
    if (!past) this.changing = false;
    const form = past ? pastBarView(snapshot, this.changing) : null;
    const choosing = form === 'choosing';
    this.chooseDay.hidden = this.chooseRange.hidden = !choosing;
    this.play.hidden = this.slider.hidden = this.when.hidden = choosing;
    this.change.hidden = form !== 'loaded';
    this.cancel.hidden = form !== 'loading';
    this.pending.textContent = form === 'loading' ? `Loading ${loading} more…` : '';
    if (choosing) this.drawArchive(snapshot);

    for (const [mode, button] of this.modes) button.setAttribute('aria-pressed', String(mode === view.mode));
    this.root.classList.toggle('past', past);
    this.play.textContent = playing ? '❚❚' : '▶';
    this.play.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    this.play.disabled = slots.filter((s) => s.loaded).length < 2 && !playing;
    this.length.hidden = past;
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
    this.changing = false;
    this.root.hidden = true;
    window.clearInterval(this.ageTimer);
    this.ageTimer = undefined;
  }

  /** Redraw after a change of the bar's own, which the controller knows nothing of. */
  private redraw(): void {
    if (!this.root.hidden) this.render(this.controller.snapshot());
  }

  private drawArchive({ view, day, loading }: RadarSnapshot): void {
    const today = dateOf(Date.now(), view.zone);
    const inputs = [view.date, view.zone, today, view.range?.from, view.range?.to, day, loading > 0];
    if (inputs.every((value, i) => value === this.drawnArchive[i])) return;
    this.drawnArchive = inputs;
    this.archive.render({
      date: view.date,
      zone: view.zone,
      today,
      range: view.range,
      scans: day.scans,
      bounds: day.bounds,
      message: day.message,
      loading: loading > 0,
      failed: day.failed,
    });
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
