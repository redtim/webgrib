/**
 * Observed radar as a layer of the main app: owns the radar controller and its map
 * layer, and moves the map when the radar chosen would otherwise be out of sight.
 */

import type { Map as MlMap } from 'maplibre-gl';
import { browserRadarDeps } from '../../radar/browserDeps.js';
import { RadarController, type RadarSnapshot } from '../../radar/controller.js';
import { RadarLayer } from '../../radar/radarLayer.js';
import { coverageOffScreen, initialRadarView, type RadarPhase } from './rules.js';

const SITE_KEY = 'gribwebview-radar-site';
const SITE_ZOOM = 7;

export interface RadarModeOptions {
  map: MlMap;
  /** The map layer radar is drawn under. */
  beforeId: string;
  /** The address's query as the page was opened. */
  search: string;
  /** Whether the page was opened with a map position. */
  hadMapHash: boolean;
  onSnapshot(snapshot: RadarSnapshot): void;
  onViewSettled(): void;
}

export class RadarMode {
  readonly controller: RadarController;
  private readonly layer = new RadarLayer();
  private active = false;
  /** Which frame and product the map layer holds, to skip needless uploads. */
  private drawn = '';
  /** The site the map was last placed for. */
  private centredSite = '';
  /** Set on entering, until the first frame says where the radar is. */
  private entering: { site: string; shared: boolean } | null = null;

  constructor(private readonly opts: RadarModeOptions) {
    const initial = initialRadarView(opts.search, localStorage.getItem(SITE_KEY), new Date());
    this.controller = new RadarController(browserRadarDeps(() => this.settled()), initial);
    this.controller.subscribe((snapshot) => {
      if (!this.active) return;
      this.draw(snapshot);
      opts.onSnapshot(snapshot);
    });
  }

  get on(): boolean {
    return this.active;
  }

  get phase(): RadarPhase {
    if (!this.active) return 'off';
    return this.controller.snapshot().view.mode === 'archive' ? 'past' : 'live';
  }

  /** `shared`: opened from a link, so its past range loads unasked. */
  enter({ shared = false } = {}): void {
    if (this.active) return;
    this.active = true;
    this.entering = { site: this.controller.snapshot().view.site, shared };
    this.opts.map.addLayer(this.layer, this.opts.beforeId);
    // Only a range the link itself carried; one picked while the day is still
    // being listed waits for Load.
    this.controller.start({ autoLoad: shared && this.controller.snapshot().view.range !== null });
    this.settled();
  }

  leave(): void {
    if (!this.active) return;
    // First, so what stopping publishes is not drawn.
    this.active = false;
    this.controller.stop();
    this.layer.setFrame(null);
    this.drawn = '';
    this.opts.map.removeLayer(this.layer.id);
  }

  setOpacity(opacity: number): void {
    this.layer.setOpacity(opacity);
  }

  private settled(): void {
    localStorage.setItem(SITE_KEY, this.controller.snapshot().view.site);
    this.opts.onViewSettled();
  }

  private draw({ view, frame }: RadarSnapshot): void {
    const grid = frame?.grids[view.product];
    const next = frame && grid ? `${frame.key} ${view.product}` : '';
    if (next !== this.drawn) {
      this.drawn = next;
      this.layer.setFrame(frame && grid ? { latitude: frame.latitude, longitude: frame.longitude, product: view.product, grid } : null);
    }
    if (frame) this.place(frame);
  }

  private place(frame: NonNullable<RadarSnapshot['frame']>): void {
    const { map, hadMapHash } = this.opts;
    const { entering } = this;
    if (!entering && frame.site === this.centredSite) return;
    this.entering = null;
    this.centredSite = frame.site;

    // Turning radar on leaves the map alone while any of the coverage can be seen.
    if (entering && entering.site === frame.site) {
      const grid = frame.grids.REF ?? frame.grids.VEL;
      if (!grid || (entering.shared && hadMapHash)) return;
      const radius = grid.firstGate + grid.gateCount * grid.gateSpacing;
      const bounds = map.getBounds();
      const view = { west: bounds.getWest(), south: bounds.getSouth(), east: bounds.getEast(), north: bounds.getNorth() };
      if (!coverageOffScreen(frame, radius, view)) return;
    }
    map.jumpTo({ center: [frame.longitude, frame.latitude], zoom: SITE_ZOOM });
  }
}
