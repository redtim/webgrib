/**
 * The contract between the shared shell and a workspace.
 *
 * The shell owns the map, the time scrubber, the answer panel (Answer → Why →
 * Raw), the layer chips, place search and the inspect card. A workspace fills
 * the panel, adds map layers through `ctx.layers`, and reacts to the time.
 * Everything a workspace adds is removed when it is left, and `ctx.signal`
 * aborts its outstanding requests.
 */

import type maplibregl from 'maplibre-gl';
import type { Place } from './store.js';
import type { FetchMeta } from '../data/http.js';

export type WorkspaceId = 'water' | 'wind' | 'snow' | 'trail' | 'watch' | 'lab';

export interface Scrubber {
  /** Set the span the timeline covers (epoch ms) and its step. */
  configure(opts: { start: number; end: number; stepMs?: number; value?: number }): void;
  readonly value: number;
  set(t: number): void;
  onChange(fn: (t: number) => void): () => void;
  /** Hide the scrubber when a workspace has no time axis. */
  setVisible(visible: boolean): void;
}

export interface AnswerPanel {
  /** Workspace controls above the answer (pickers, limits). */
  controls: HTMLElement;
  /** Level 1: the verdict, one headline and a line or two. */
  answer: HTMLElement;
  /** Level 2: the reasons, charts and tables. */
  why: HTMLElement;
  /** Level 3: sources, model runs, timings and links to the raw data. */
  raw: HTMLElement;
  /** Open a level (the others stay as the user left them). */
  open(level: 'why' | 'raw'): void;
  /** Panel title (workspace + current subject). */
  setTitle(title: string, subtitle?: string): void;
}

export interface LayerChips {
  /** A toggle chip over the map; returns a function to remove it. */
  add(id: string, label: string, on: boolean, onToggle: (on: boolean) => void): () => void;
}

export interface MapLayers {
  /** Add a source; removed automatically when the workspace unmounts. */
  addSource(id: string, source: maplibregl.SourceSpecification): void;
  addLayer(layer: maplibregl.LayerSpecification, beforeId?: string): void;
  setVisible(layerId: string, visible: boolean): void;
  /** An HTML marker, removed on unmount. */
  marker(lngLat: [number, number], el: HTMLElement, opts?: { anchor?: maplibregl.PositionAnchor }): maplibregl.Marker;
  /** Fly or fit to show these points. */
  fit(points: Array<[number, number]>, opts?: { maxZoom?: number; padding?: number }): void;
  /** Remove a marker before unmount. */
  removeMarker(m: maplibregl.Marker): void;
}

export interface LoadTracker {
  /** Mark the start of a load; returns a function that records it as done. */
  start(label: string): (meta?: FetchMeta | FetchMeta[]) => void;
  /** Note a load that failed, shown in the status line and Raw. */
  fail(label: string, err: unknown): void;
}

export interface WorkspaceContext {
  map: maplibregl.Map;
  panel: AnswerPanel;
  scrubber: Scrubber;
  chips: LayerChips;
  layers: MapLayers;
  loads: LoadTracker;
  /** Aborted when the workspace is left. */
  signal: AbortSignal;
  /** Saved home place (shared). */
  home: Place;
  /** Phone-sized layout. */
  isPhone: boolean;
  /**
   * Called by the shell on a map click when the workspace wants to take it.
   * Return true to stop the shared inspect card from opening.
   */
  setMapClick(fn: ((lngLat: { lat: number; lon: number }) => boolean) | null): void;
}

export interface Workspace {
  id: WorkspaceId;
  name: string;
  short: string;
  color: string;
  icon: readonly string[];
  /** The question the workspace answers, shown under its title. */
  question: string;
  /** Build the view. May return a cleanup function. */
  mount(ctx: WorkspaceContext): void | (() => void) | Promise<void | (() => void)>;
}
