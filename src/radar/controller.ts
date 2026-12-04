/**
 * What the radar viewers do, without their controls: the live loop, past days and
 * ranges, playback and the 60 s refresh. Pages draw their own controls from its snapshots. It touches
 * no page or map; everything outside is handed to it.
 */

import {
  dateOf, dayBounds, estimateLoad, latestOnly, MIN_DATE, scansBetween, utcFolders, type Range, type ViewState, type Zone,
} from './archive.js';
import type { ProductId } from './colors.js';
import { outcomeMessage, type LoadOutcome, type ScanLoader } from './loader.js';
import { FrameLoop, frameDelay } from './loop.js';
import { scanTimeFromKey, type findRecentScans, type listScans, type listSites, type listSitesOn, type ScanFile } from './s3.js';
import type { Scan } from './worker.js';

const REFRESH_MS = 60_000;

export interface Slot {
  key: string;
  time: number;
  loaded: boolean;
}

export interface DayListing {
  scans: ScanFile[];
  bounds: [number, number];
  message: string;
  failed: boolean;
}

export interface RadarSnapshot {
  view: Readonly<ViewState>;
  active: boolean;
  /** Oldest first; scans not yet loaded appear only while loading. */
  slots: Slot[];
  /** Slot of the frame in view, -1 if none. */
  index: number;
  frame: Scan | null;
  playing: boolean;
  loading: number;
  problem: string;
  day: DayListing;
  /** Always includes the chosen site. */
  sites: string[];
  loopLength: number;
  loadedRange: Range | null;
}

export interface RadarDeps {
  loader: Pick<ScanLoader, 'load' | 'cancel'>;
  findRecentScans: typeof findRecentScans;
  listScans: typeof listScans;
  listSites: typeof listSites;
  listSitesOn: typeof listSitesOn;
  now(): Date;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** The view changed in a way worth recording in the address. */
  viewSettled(view: Readonly<ViewState>): void;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const sameRange = (a: Range | null, b: Range | null) => a !== null && b !== null && a.from === b.from && a.to === b.to;

const emptyDay = (): DayListing => ({ scans: [], bounds: [0, 1], message: '', failed: false });

export class RadarController {
  private readonly view: ViewState;
  private loop: FrameLoop<Scan>;
  /** Keys of the current loop window, oldest first. */
  private wanted: string[] = [];
  private active = false;
  /** Bumped to abandon loads in progress, so their results are dropped. */
  private generation = 0;
  /** A live refresh is listing or loading. */
  private busy = false;
  /** Scans of the current window still downloading. */
  private loading = 0;
  /** Most recent failure, shown until the next load. */
  private problem = '';
  private playing = false;
  private playTimer: unknown;
  private refreshTimer: unknown;
  private day = emptyDay();
  private sites: string[] = [];
  private loopLength = 10;
  /** The range that last loaded completely, which may be reloaded unasked. */
  private loadedRange: Range | null = null;
  private started = false;
  /** Whether the latest listing was to load a chosen range, for Retry. */
  private listingAutoLoads = false;
  private readonly dayRequests = latestOnly();
  private readonly siteRequests = latestOnly();
  private readonly listeners = new Set<(snapshot: RadarSnapshot) => void>();

  constructor(private readonly deps: RadarDeps, initial: ViewState) {
    this.view = { ...initial };
    this.loop = this.newLoop();
  }

  subscribe(listener: (snapshot: RadarSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  snapshot(): RadarSnapshot {
    const held = new Set(this.loop.frames.map((f) => f.key));
    const slots = this.wanted
      .filter((key) => this.loading > 0 || held.has(key))
      .map((key) => ({ key, time: scanTimeFromKey(key)?.getTime() ?? 0, loaded: held.has(key) }));
    const current = this.loop.current;
    return {
      view: { ...this.view },
      active: this.active,
      slots,
      index: current ? slots.findIndex((s) => s.key === current.key) : -1,
      frame: current ?? null,
      playing: this.playing,
      loading: this.loading,
      problem: this.problem,
      day: this.day,
      sites: this.sites.includes(this.view.site) ? this.sites : [this.view.site, ...this.sites],
      loopLength: this.loopLength,
      loadedRange: this.loadedRange,
    };
  }

  /**
   * `autoLoad` loads the view's range, as for a shared link. It counts only the
   * first time; later starts reload just a range that had loaded completely.
   */
  start({ autoLoad = false } = {}): void {
    if (this.active) return;
    this.active = true;
    const load = this.started ? sameRange(this.loadedRange, this.view.range) : autoLoad;
    this.started = true;
    this.scheduleRefresh();
    this.enterMode({ autoLoad: load });
    this.emit();
  }

  /** Cancel downloads and timers and free every frame. The view is kept. */
  stop(): void {
    this.active = false;
    this.deps.clearTimeout(this.refreshTimer);
    this.siteRequests();
    this.dayRequests();
    this.sites = [];
    this.day = emptyDay();
    this.clearFrames();
  }

  /** Bring the live loop up to date with the newest scans in the bucket. */
  async refresh(): Promise<void> {
    if (!this.active || this.view.mode !== 'live' || this.busy) return;
    this.busy = true;
    const mine = this.generation;
    try {
      const { site } = this.view;
      const keys = await this.deps.findRecentScans(site, this.loopLength, this.deps.now());
      if (mine !== this.generation) return;
      if (keys.length === 0) {
        this.problem = `No scans from ${site} since yesterday (UTC)`;
        return;
      }
      const queue = this.setWindow(keys);
      this.problem = '';
      const outcome = await this.loadScans(queue, (message) => (this.problem = message));
      if (mine === this.generation && (outcome === 'out-of-memory' || outcome === 'older-format')) {
        this.problem = outcomeMessage(outcome, this.loop.frames.length, keys.length, 0);
      }
    } catch (error) {
      // Frames already loaded stay on screen, labelled with their own times.
      console.error(error);
      if (mine === this.generation) this.problem = messageOf(error);
    } finally {
      if (mine === this.generation) {
        this.busy = false;
        this.loading = 0;
        this.emit();
      }
    }
  }

  setSite(site: string): void {
    this.view.site = site;
    this.loadedRange = null;
    const keepPlaying = this.playing && this.view.mode === 'live';
    this.clearFrames();
    if (keepPlaying) this.setPlaying(true);
    this.settle();
    if (this.view.mode === 'live') void this.refresh();
    else void this.openDay();
  }

  setMode(mode: ViewState['mode']): void {
    if (mode === this.view.mode) return;
    this.view.mode = mode;
    this.clearFrames();
    if (mode === 'live') {
      // The past day's listing, and anything it had to say, is not about live radar.
      this.dayRequests();
      this.day = emptyDay();
    }
    this.settle();
    this.enterMode();
    this.emit();
  }

  setDate(date: string): void {
    const today = dateOf(this.deps.now().getTime(), this.view.zone);
    this.view.date = date < MIN_DATE ? MIN_DATE : date > today ? today : date;
    this.view.range = null;
    this.clearFrames();
    this.settle();
    void this.openDay();
  }

  setZone(zone: Zone): void {
    const { view } = this;
    if (zone === view.zone) return;
    view.zone = zone;
    // Keep the chosen scans in view by following the range to its new date.
    if (view.range) view.date = dateOf(view.range.from, zone);
    const today = dateOf(this.deps.now().getTime(), zone);
    if (view.date > today) view.date = today;
    this.settle();
    this.emit();
    void this.openDay();
  }

  /** `final` is false while a drag is still moving. */
  selectRange(range: Range, final: boolean): void {
    this.view.range = range;
    this.emit();
    if (final) this.settle();
  }

  /** Load every scan in the selected range, reusing any already held. */
  async loadRange(): Promise<void> {
    const range = this.view.range;
    const keys = scansBetween(this.day.scans, range).map((s) => s.key);
    if (keys.length === 0) return;
    this.abandonLoads();
    this.loadedRange = null;
    const mine = this.generation;
    let skipped = 0;
    // Oldest first, so playback can start at the beginning while the rest arrives.
    const queue = this.setWindow(keys).reverse();
    const outcome = await this.loadScans(queue, () => skipped++);
    if (mine !== this.generation) return;
    if (outcome === 'done') this.loadedRange = range;
    this.problem = outcomeMessage(outcome, this.loop.frames.length, keys.length, skipped);
    this.loading = 0;
    this.emit();
  }

  /** Stop loading, keeping what has arrived. */
  cancelLoad(): void {
    this.deps.loader.cancel();
  }

  retryDay(): void {
    void this.openDay({ autoLoad: this.listingAutoLoads });
  }

  setProduct(product: ProductId): void {
    this.view.product = product;
    this.settle();
    this.emit();
  }

  setLoopLength(count: number): void {
    this.loopLength = count;
    if (count === 1) this.setPlaying(false);
    this.abandonLoads();
    this.emit();
    void this.refresh();
  }

  setPlaying(playing: boolean): void {
    this.deps.clearTimeout(this.playTimer);
    this.playing = playing;
    if (playing) {
      // Move at once so the press has a visible effect.
      this.loop.step(1);
      this.scheduleFrame();
    }
    this.emit();
  }

  /** Show the loaded scan nearest to a slot, the earlier one on a tie. */
  seek(slot: number): void {
    const { slots } = this.snapshot();
    let nearest = -1;
    slots.forEach((s, i) => {
      if (s.loaded && (nearest < 0 || Math.abs(i - slot) < Math.abs(nearest - slot))) nearest = i;
    });
    if (nearest < 0) return;
    this.loop.seek(this.loop.frames.findIndex((f) => f.key === slots[nearest]!.key));
    this.emit();
  }

  /** Move through the loaded frames, wrapping at either end. */
  step(by: number): void {
    this.loop.step(by);
    this.emit();
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  private settle(): void {
    this.deps.viewSettled({ ...this.view });
  }

  private newLoop(): FrameLoop<Scan> {
    // The live loop tracks new scans; an archive loop stays where the viewer is.
    return new FrameLoop<Scan>({ followNewest: this.view.mode === 'live' });
  }

  private setWindow(keys: string[]): string[] {
    this.wanted = [...keys].sort();
    return this.loop.setWindow(keys);
  }

  /** Load scans into the loop; resolves when finished or abandoned. */
  private loadScans(keys: string[], onFailure: (message: string) => void): Promise<LoadOutcome> {
    const mine = this.generation;
    this.loading = keys.length;
    this.emit();
    return this.deps.loader.load(keys, {
      scan: (scan) => {
        if (mine !== this.generation) return;
        this.loop.add(scan);
        this.loading--;
        this.emit();
      },
      failed: (key, message) => {
        if (mine !== this.generation) return;
        console.error(`${key}: ${message}`);
        onFailure(message);
        this.loading--;
        this.emit();
      },
    });
  }

  /** Abandon downloads in progress. */
  private abandonLoads(): void {
    this.generation++;
    this.deps.loader.cancel();
    this.busy = false;
    this.loading = 0;
    this.problem = '';
  }

  private clearFrames(): void {
    this.abandonLoads();
    this.setPlaying(false);
    this.loop = this.newLoop();
    this.wanted = [];
    this.emit();
  }

  private scheduleFrame(): void {
    this.playTimer = this.deps.setTimeout(() => {
      this.loop.step(1);
      this.scheduleFrame();
      this.emit();
    }, frameDelay(this.loop.index, this.loop.frames.length));
  }

  private scheduleRefresh(): void {
    this.refreshTimer = this.deps.setTimeout(() => {
      this.scheduleRefresh();
      void this.refresh();
    }, REFRESH_MS);
  }

  private async fillLiveSites(): Promise<void> {
    const isCurrent = this.siteRequests();
    this.sites = [];
    try {
      const sites = await this.deps.listSites(this.deps.now());
      if (isCurrent() && this.view.mode === 'live') {
        this.sites = sites;
        this.emit();
      }
    } catch (error) {
      console.error(error);
    }
  }

  /** Start loading the data for the current mode. */
  private enterMode({ autoLoad = false } = {}): void {
    if (this.view.mode === 'live') {
      void this.fillLiveSites();
      void this.refresh();
    } else {
      void this.openDay({ autoLoad });
    }
  }

  /** List the chosen radar's day, then optionally load the chosen range. */
  private async openDay({ autoLoad = false } = {}): Promise<void> {
    if (!this.active) return;
    const isCurrent = this.dayRequests();
    this.listingAutoLoads = autoLoad;
    const { site, date, zone, range } = this.view;
    let [start, end] = dayBounds(date, zone);
    // A shared bookmark's range may reach past this viewer's day.
    if (range && range.from <= range.to) [start, end] = [Math.min(start, range.from), Math.max(end, range.to + 1)];
    this.day = { scans: [], bounds: [start, end], message: 'Listing scans…', failed: false };
    this.emit();
    try {
      const folders = utcFolders(start, end);
      const [listed, sites] = await Promise.all([this.deps.listScans(site, folders), this.deps.listSitesOn(folders)]);
      if (!isCurrent() || this.view.mode !== 'archive') return;
      const scans = listed.filter((s) => s.time >= start && s.time < end);
      this.sites = sites;
      this.day = { scans, bounds: [start, end], message: scans.length ? '' : `${site} has no files on this date`, failed: false };
      this.emit();
      if (autoLoad && this.view.range) {
        const chosen = scansBetween(scans, this.view.range);
        // A large range waits for the viewer to press Load.
        if (chosen.length > 0 && !estimateLoad(chosen).large) void this.loadRange();
      }
    } catch (error) {
      console.error(error);
      if (!isCurrent()) return;
      this.day = { ...this.day, message: `Could not list this day: ${messageOf(error)}`, failed: true };
      this.emit();
    }
  }
}
