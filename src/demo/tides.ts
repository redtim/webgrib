/**
 * NOAA Tides & Currents station layers. Manages three toggleable overlay
 * layers showing water level stations, tide prediction stations, and current
 * prediction stations as clustered circle markers on the MapLibre map.
 *
 * Station metadata is fetched from the NOAA CO-OPS Metadata API and cached.
 * Per-station detail data is fetched on click from the CO-OPS Data API.
 */

import maplibregl from 'maplibre-gl';
import type { Map as MlMap, MapMouseEvent, GeoJSONSource } from 'maplibre-gl';
import { generatePrediction, generateCurrentPrediction,
  fetchHarmonics, fetchDatum, fetchCurrentHarmonics, getCurrentAzimuth,
  fetchCurrentSubordinateOffsets, fetchSubordinateOffsets,
  promptCacheConsent,
} from '../tides/noaa.js';
import { computeAstro, predictTideHeightWithAstro, predictCurrentVelocityWithAstro } from '../tides/predict.js';
import type { StationHarmonic, StationDatum, CurrentHarmonic, AstroParams } from '../tides/predict.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type TideLayerType = 'waterlevels' | 'tidepredictions' | 'currentpredictions';

interface CachedData {
  data: unknown;
  fetchedAt: number;
}

interface LayerConfig {
  label: string;
  badge: string;
  color: string;
  badgeBg: string;
  metaParam: string; // query param for the metadata endpoint
  product: string;   // product param for the data endpoint
}

const LAYER_CONFIGS: Record<TideLayerType, LayerConfig> = {
  waterlevels: {
    label: 'Water Levels',
    badge: 'W',
    color: '#58a6ff',
    badgeBg: '#1f2d3d',
    metaParam: 'waterlevels',
    product: 'water_level',
  },
  tidepredictions: {
    label: 'Tide Predictions',
    badge: 'T',
    color: '#7ee787',
    badgeBg: '#1f3d2e',
    metaParam: 'tidepredictions',
    product: 'predictions',
  },
  currentpredictions: {
    label: 'Current Predictions',
    badge: 'C',
    color: '#d2a8ff',
    badgeBg: '#2d1f3d',
    metaParam: 'currentpredictions',
    product: 'currents_predictions',
  },
};

const LAYER_TYPES: TideLayerType[] = ['waterlevels', 'tidepredictions', 'currentpredictions'];

const META_BASE = 'https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json';
const DATA_BASE = 'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter';
const DATA_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// ---------------------------------------------------------------------------
// TideStationManager
// ---------------------------------------------------------------------------

export class TideStationManager {
  private map: MlMap | null = null;
  private stationCache = new Map<TideLayerType, GeoJSON.FeatureCollection>();
  private dataCache = new Map<string, CachedData>();
  private enabledLayers = new Set<TideLayerType>();
  private countEls = new Map<TideLayerType, HTMLElement>();

  // Forecast time state
  private forecastDate: Date = new Date();
  // Per-station harmonic caches (keyed by station ID)
  private tideHarmonics = new Map<string, { harmonics: StationHarmonic[]; datum: StationDatum }>();
  private currentHarmonics = new Map<string, { harmonics: CurrentHarmonic[]; floodDir: number; ebbDir: number }>();
  // Water level observation cache: station ID → { observed, predicted, time, fetchedAt }
  private waterLevelCache = new Map<string, { observed: number; predicted: number; time: string; fetchedAt: number }>();
  private fetching = new Set<string>(); // stations currently being fetched
  /** Stations stay switched on but are not drawn, fetched or clickable. */
  private suppressed = false;
  // Active popup state — so we can re-render when forecast time changes
  private activePopup: {
    type: TideLayerType;
    stationId: string;
    stationType: string;
    popupId: string;
    color: string;
    series: Array<{ t: number; v: number }>;
    /** Observed water level readings, when the station has a gauge. */
    obs?: TimedValue[];
    floodDir?: number;
    ebbDir?: number;
  } | null = null;
  // DOM markers for water level / tide labels (keyed by station ID)
  private domMarkers = new Map<string, maplibregl.Marker>();
  // Popup callback — set by handleClick, reused by DOM marker clicks
  private showPopupFn: ((lngLat: { lng: number; lat: number }, html: string) => void) | null = null;

  attach(map: MlMap): void {
    this.map = map;
    map.on('moveend', () => {
      void this.fetchVisibleHarmonics();
      this.updateAllPredictions(); // rebuild markers for new viewport
    });
    map.on('zoom', () => { this.scheduleDeclutter(); });
  }

  /** Hide every station without changing which layers are on, or undo that. */
  setSuppressed(suppressed: boolean): void {
    if (suppressed === this.suppressed) return;
    this.suppressed = suppressed;
    const map = this.map;
    if (!map) return;
    for (const type of this.enabledLayers) {
      const id = this.pointLayerId(type);
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', suppressed ? 'none' : 'visible');
      if (suppressed) this.clearDomMarkers(type);
    }
    if (suppressed) {
      this.activePopup = null;
      return;
    }
    void this.fetchVisibleHarmonics();
    this.updateAllPredictions();
  }

  /** Set the popup callback used by DOM marker clicks. Call after attach. */
  setPopupCallback(fn: (lngLat: { lng: number; lat: number }, html: string) => void): void {
    this.showPopupFn = fn;
  }

  // ---------------------------------------------------------------------- UI

  createToggles(container: HTMLElement): void {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'margin-top:8px;border-top:1px solid #30363d;padding-top:6px;';

    const title = document.createElement('div');
    title.style.cssText = 'color:#8b949e;font-size:10px;font-weight:bold;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:4px;';
    title.textContent = 'Tides & Currents';
    wrap.appendChild(title);

    for (const type of LAYER_TYPES) {
      const cfg = LAYER_CONFIGS[type];
      const row = document.createElement('div');
      row.innerHTML = `
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;padding:3px 6px;font-size:11px;">
          <input type="checkbox" data-tide-type="${type}" style="margin:0" />
          <span class="layer-kind" style="background:${cfg.badgeBg};color:${cfg.color};width:16px;height:16px;border-radius:3px;display:inline-flex;align-items:center;justify-content:center;font-size:9px;font-weight:bold;flex-shrink:0">${cfg.badge}</span>
          <span>${cfg.label} <span class="tide-count" style="color:#8b949e;font-size:10px"></span></span>
        </label>`;
      const checkbox = row.querySelector('input') as HTMLInputElement;
      const countEl = row.querySelector('.tide-count') as HTMLElement;
      this.countEls.set(type, countEl);

      checkbox.addEventListener('change', () => {
        void this.setLayerVisible(type, checkbox.checked);
      });
      wrap.appendChild(row);
    }

    container.appendChild(wrap);
  }

  // ----------------------------------------------------------- layer control

  async setLayerVisible(type: TideLayerType, visible: boolean): Promise<void> {
    if (!this.map) return;

    if (visible) {
      this.enabledLayers.add(type);
      if (type === 'tidepredictions' || type === 'currentpredictions') {
        promptCacheConsent();
      }
      try {
        await this.ensureMetadata(type);
        this.addMapLayers(type);
        void this.fetchVisibleHarmonics();
      } catch (err) {
        console.error(`Failed to load ${type} stations:`, err);
        this.enabledLayers.delete(type);
      }
    } else {
      this.enabledLayers.delete(type);
      this.removeMapLayers(type);
    }
  }

  private async ensureMetadata(type: TideLayerType): Promise<void> {
    if (this.stationCache.has(type)) return;

    const url = `${META_BASE}?type=${LAYER_CONFIGS[type].metaParam}`;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${type} metadata`);
    const json = await resp.json();

    const features: GeoJSON.Feature[] = [];
    for (const s of json.stations ?? []) {
      const lat = parseFloat(s.lat);
      const lng = parseFloat(s.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [lng, lat] },
        properties: {
          id: s.id,
          name: s.name,
          state: s.state ?? '',
          layerType: type,
          stationType: s.type ?? 'R', // R=reference, S=subordinate
        },
      });
    }

    const fc: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features };
    this.stationCache.set(type, fc);

    const countEl = this.countEls.get(type);
    if (countEl) countEl.textContent = `(${features.length})`;
  }

  // ---------------------------------------------------------- MapLibre layers

  private sourceId(type: TideLayerType): string { return `noaa-${type}`; }
  private pointLayerId(type: TideLayerType): string { return `noaa-${type}-points`; }

  private addMapLayers(type: TideLayerType): void {
    const map = this.map!;
    const sid = this.sourceId(type);

    if (map.getSource(sid)) return; // already added

    const cfg = LAYER_CONFIGS[type];
    const fc = this.stationCache.get(type)!;

    // All types use DOM markers — no clustering needed
    map.addSource(sid, {
      type: 'geojson',
      data: fc,
      cluster: false,
    });

    // Circle dots — only shown for stations without data yet
    map.addLayer({
      id: this.pointLayerId(type),
      type: 'circle',
      source: sid,
      // The stations may arrive after being suppressed.
      layout: { visibility: this.suppressed ? 'none' : 'visible' },
      filter: ['!', ['get', 'hasData']],
      paint: {
        'circle-color': cfg.color,
        'circle-radius': 4,
        'circle-stroke-width': 1,
        'circle-stroke-color': '#ffffff',
        'circle-opacity': 0.85,
      },
    });
  }

  /** Create the current arrow SDF icon if not already added to the map. */




  private removeMapLayers(type: TideLayerType): void {
    const map = this.map!;
    const sid = this.sourceId(type);
    const ids = [
      this.pointLayerId(type), `${sid}-labels`,
    ];
    for (const id of ids) {
      if (map.getLayer(id)) map.removeLayer(id);
    }
    if (map.getSource(sid)) map.removeSource(sid);
    this.clearDomMarkers(type);
  }

  /** Remove all DOM markers for a layer type. */
  private clearDomMarkers(type: TideLayerType): void {
    const prefix = `${type}:`;
    for (const [key, marker] of this.domMarkers) {
      if (key.startsWith(prefix)) {
        marker.remove();
        this.domMarkers.delete(key);
      }
    }
  }

  // --------------------------------------------------- forecast predictions

  /**
   * Set the forecast time and recompute predictions for all visible stations.
   * Called by the timeline onChange callback.
   */
  setForecastTime(date: Date): void {
    this.forecastDate = date;
    this.updateAllPredictions();
    this.refreshActivePopup();
  }

  /**
   * Fetch harmonic data for visible stations that haven't been fetched yet.
   * Each layer type is processed independently so slow types don't block others.
   */
  private async fetchVisibleHarmonics(): Promise<void> {
    const map = this.map;
    if (!map || this.suppressed) return;

    // Launch each type independently — water levels won't wait behind tides
    const tasks: Promise<void>[] = [];
    for (const type of this.enabledLayers) {
      tasks.push(this.fetchVisibleForType(type));
    }
    await Promise.allSettled(tasks);
  }

  private async fetchVisibleForType(type: TideLayerType): Promise<void> {
    const map = this.map;
    if (!map) return;

    const fc = this.stationCache.get(type);
    if (!fc) return;

    const toFetch: Array<{ id: string; stationType: string }> = [];
    const bounds = map.getBounds();

    // All types use DOM markers — iterate FeatureCollection directly
    for (const feat of fc.features) {
      const coords = (feat.geometry as GeoJSON.Point).coordinates;
      if (!bounds.contains([coords[0]!, coords[1]!] as [number, number])) continue;
      const props = feat.properties as { id: string; stationType: string };
      const id = props.id;
      if (!id) continue;

      if (type === 'waterlevels') {
        const cached = this.waterLevelCache.get(id);
        if (cached && Date.now() - cached.fetchedAt < 6 * 60 * 1000) continue;
        if (this.fetching.has(`wl:${id}`)) continue;
      } else if (type === 'tidepredictions') {
        if (this.tideHarmonics.has(id) || this.fetching.has(`tide:${id}`)) continue;
      } else if (type === 'currentpredictions') {
        if ((props.stationType ?? '') === 'W') continue;
        if (this.currentHarmonics.has(id) || this.fetching.has(`cur:${id}`)) continue;
      }
      toFetch.push({ id, stationType: props.stationType ?? 'R' });
    }

    if (toFetch.length === 0) return;

    const CONCURRENCY = 15;
    for (let i = 0; i < toFetch.length; i += CONCURRENCY) {
      const batch = toFetch.slice(i, i + CONCURRENCY);
      await Promise.allSettled(batch.map((s) => this.fetchStationHarmonics(s.id, type, s.stationType)));
      // Update predictions after each batch so markers appear progressively
      this.updateAllPredictions();
    }
  }

  private async fetchStationHarmonics(id: string, type: TideLayerType, stationType: string): Promise<void> {
    if (type === 'waterlevels') {
      const key = `wl:${id}`;
      if (this.fetching.has(key)) return;
      this.fetching.add(key);
      try {
        // Fetch observed and predicted in parallel
        const base = DATA_BASE;
        const common = `station=${id}&datum=MLLW&time_zone=gmt&units=english&format=json&date=latest`;
        const [obsResp, predResp] = await Promise.all([
          fetch(`${base}?${common}&product=water_level`),
          fetch(`${base}?${common}&product=predictions`),
        ]);
        let observed = NaN, predicted = NaN, time = '';
        if (obsResp.ok) {
          const obsData = await obsResp.json();
          const latest = obsData?.data?.[0];
          if (latest?.v) { observed = parseFloat(latest.v); time = latest.t; }
        }
        if (predResp.ok) {
          const predData = await predResp.json();
          // Find the prediction closest to the observation time
          const preds = predData?.predictions ?? [];
          if (preds.length > 0) {
            // Last prediction is closest to "latest"
            predicted = parseFloat(preds[preds.length - 1].v);
          }
        }
        if (Number.isFinite(observed)) {
          this.waterLevelCache.set(id, {
            observed,
            predicted: Number.isFinite(predicted) ? predicted : observed,
            time,
            fetchedAt: Date.now(),
          });
        }
      } catch { /* ignore */ }
      this.fetching.delete(key);
      return;
    }

    if (type === 'tidepredictions') {
      const key = `tide:${id}`;
      if (this.fetching.has(key)) return;
      this.fetching.add(key);
      try {
        if (stationType === 'R') {
          const [harmonics, datum] = await Promise.all([fetchHarmonics(id), fetchDatum(id)]);
          if (harmonics.length > 0) this.tideHarmonics.set(id, { harmonics, datum });
        } else {
          // Subordinate: fetch offsets + reference station harmonics
          const offsets = await fetchSubordinateOffsets(id);
          if (offsets) {
            const [refH, refD] = await Promise.all([
              fetchHarmonics(offsets.refStationId),
              fetchDatum(offsets.refStationId),
            ]);
            if (refH.length > 0) {
              // Approximate: use reference harmonics with averaged offset
              const avgRatio = (offsets.heightOffsetHighTide + offsets.heightOffsetLowTide) / 2;
              const adjusted: StationHarmonic[] = offsets.heightAdjustedType === 'R'
                ? refH.map((h) => ({ ...h, amplitude: h.amplitude * avgRatio }))
                : refH.map((h) => ({ ...h, amplitude: h.amplitude }));
              const datumAdj: StationDatum = offsets.heightAdjustedType === 'A'
                ? { msl: refD.msl + (offsets.heightOffsetHighTide + offsets.heightOffsetLowTide) / 2 }
                : { msl: refD.msl * avgRatio };
              this.tideHarmonics.set(id, { harmonics: adjusted, datum: datumAdj });
            }
          }
        }
      } catch { /* ignore failed fetches */ }
      this.fetching.delete(key);
    } else if (type === 'currentpredictions') {
      const key = `cur:${id}`;
      if (this.fetching.has(key)) return;
      this.fetching.add(key);
      try {
        if (stationType === 'H') {
          const harmonics = await fetchCurrentHarmonics(id);
          const azi = getCurrentAzimuth(id) ?? { floodDir: 0, ebbDir: 180 };
          if (harmonics.length > 0) this.currentHarmonics.set(id, { harmonics, ...azi });
        } else if (stationType === 'S') {
          const offsets = await fetchCurrentSubordinateOffsets(id);
          if (offsets) {
            const refH = await fetchCurrentHarmonics(offsets.refStationId, offsets.refStationBin);
            if (refH.length > 0) {
              const avgAdj = (offsets.mfcAmpAdj + offsets.mecAmpAdj) / 2;
              const adjusted = refH.map((h) => ({ ...h, majorAmplitude: h.majorAmplitude * avgAdj }));
              this.currentHarmonics.set(id, {
                harmonics: adjusted,
                floodDir: offsets.meanFloodDir,
                ebbDir: offsets.meanEbbDir,
              });
            }
          }
        }
      } catch { /* ignore */ }
      this.fetching.delete(key);
    }
  }

  /** Recompute prediction values and update GeoJSON properties for all active layers. */
  private updateAllPredictions(): void {
    const map = this.map;
    if (!map) return;
    const astro = computeAstro(this.forecastDate);

    for (const type of this.enabledLayers) {
      const fc = this.stationCache.get(type);
      if (!fc) continue;

      // Update feature properties with predicted values
      for (const feat of fc.features) {
        const props = feat.properties as Record<string, unknown>;
        const id = props['id'] as string;

        if (type === 'waterlevels') {
          const cached = this.waterLevelCache.get(id);
          if (cached) {
            props['wlObserved'] = cached.observed;
            props['wlAnomaly'] = +(cached.observed - cached.predicted).toFixed(2);
            props['hasData'] = true;
          } else {
            props['hasData'] = false;
          }
        } else if (type === 'tidepredictions') {
          const cached = this.tideHarmonics.get(id);
          if (cached) {
            props['tideHeight'] = predictTideHeightWithAstro(astro, cached.harmonics, cached.datum);
            props['hasData'] = true;
          } else {
            props['hasData'] = false;
          }
        } else if (type === 'currentpredictions') {
          const cached = this.currentHarmonics.get(id);
          if (cached) {
            const velocity = predictCurrentVelocityWithAstro(astro, cached.harmonics);
            props['currentSpeed'] = Math.abs(velocity);
            props['currentDir'] = velocity >= 0 ? cached.floodDir : cached.ebbDir;
            props['hasData'] = true;
          } else {
            props['hasData'] = false;
          }
        }
      }

      // Push updated data to MapLibre source
      const sid = this.sourceId(type);
      const source = map.getSource(sid) as GeoJSONSource | undefined;
      if (source) source.setData(fc);

      // Update DOM markers for all station types
      this.updateDomMarkers(type, fc);
    }
  }

  /** Create or update DOM markers only for stations visible in the viewport. */
  private updateDomMarkers(type: TideLayerType, fc: GeoJSON.FeatureCollection): void {
    const map = this.map;
    // Also covers fetches that finish after suppression began.
    if (!map || this.suppressed) return;
    const cfg = LAYER_CONFIGS[type];
    const bounds = map.getBounds();
    const prefix = `${type}:`;

    // Track which markers are still relevant this update
    const activeKeys = new Set<string>();

    for (const feat of fc.features) {
      const props = feat.properties as Record<string, unknown>;
      if (!props['hasData']) continue;

      const id = props['id'] as string;
      const coords = (feat.geometry as GeoJSON.Point).coordinates;

      // Only create markers for stations in the viewport
      if (!bounds.contains([coords[0]!, coords[1]!] as [number, number])) continue;

      const key = `${prefix}${id}`;
      activeKeys.add(key);

      const html = this.buildMarkerHtml(type, props, cfg.color);
      const markerClass = type === 'currentpredictions' ? 'station-marker station-marker-current' : 'station-marker';

      const existing = this.domMarkers.get(key);
      if (existing) {
        existing.getElement().innerHTML = html;
      } else {
        const el = document.createElement('div');
        el.className = markerClass;
        el.innerHTML = html;
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          this.showStationPopup(type, id, props as Record<string, unknown>, coords[0]!, coords[1]!);
        });
        const marker = new maplibregl.Marker({ element: el, anchor: 'left' })
          .setLngLat([coords[0]!, coords[1]!])
          .addTo(map);
        this.domMarkers.set(key, marker);
      }
    }

    // Remove markers that went out of viewport
    for (const [key, marker] of this.domMarkers) {
      if (key.startsWith(prefix) && !activeKeys.has(key)) {
        marker.remove();
        this.domMarkers.delete(key);
      }
    }

    this.scheduleDeclutter();
  }

  private buildMarkerHtml(type: TideLayerType, props: Record<string, unknown>, color: string): string {
    if (type === 'waterlevels') {
      const observed = props['wlObserved'] as number;
      const anomaly = props['wlAnomaly'] as number;
      const anomalyColor = anomaly >= 0 ? '#7ee787' : '#ff7b72';
      const anomalySign = anomaly >= 0 ? '+' : '';
      return `<span class="station-badge" style="color:${color}">W</span>`
        + `<span class="station-val">${observed.toFixed(1)}</span>`
        + `<span class="station-anom" style="color:${anomalyColor}">${anomalySign}${anomaly.toFixed(1)}</span>`;
    } else if (type === 'currentpredictions') {
      const speed = props['currentSpeed'] as number;
      const dir = props['currentDir'] as number;
      const speedColor = speed < 0.3 ? '#8b949e' : speed < 1 ? '#79c0ff' : speed < 2 ? '#7ee787' : speed < 3 ? '#f0c040' : '#ff7b72';
      return `<span class="station-badge" style="color:${color}">C</span>`
        + `<span class="station-arrow" style="color:${speedColor};transform:rotate(${dir}deg)">&#x2191;</span>`
        + `<span class="station-val" style="color:${speedColor}">${speed.toFixed(1)}</span>`;
    } else {
      const height = props['tideHeight'] as number;
      const valColor = height >= 0 ? '#7ee787' : '#ff7b72';
      return `<span class="station-badge" style="color:${color}">T</span>`
        + `<span class="station-val" style="color:${valColor}">${height.toFixed(1)}</span>`;
    }
  }

  /** Throttled declutter — avoids running collision detection on every frame during zoom. */
  private declutterTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduleDeclutter(): void {
    if (this.declutterTimer) return;
    this.declutterTimer = setTimeout(() => {
      this.declutterTimer = null;
      this.declutterMarkers();
    }, 50);
  }

  /**
   * Hide DOM markers that overlap. Only considers markers currently in the DOM
   * (viewport-filtered by updateDomMarkers).
   */
  private declutterMarkers(): void {
    const map = this.map;
    if (!map) return;

    const items: Array<{ marker: maplibregl.Marker; x: number; y: number; w: number; h: number }> = [];

    for (const [key, marker] of this.domMarkers) {
      const pt = map.project(marker.getLngLat());
      const isWl = key.startsWith('waterlevels:');
      items.push({ marker, x: pt.x, y: pt.y, w: isWl ? 95 : 50, h: 20 });
    }

    const occupied: Array<{ x: number; y: number; w: number; h: number }> = [];
    const PAD = 4;

    for (const item of items) {
      const ax = item.x;
      const ay = item.y - item.h / 2;
      const aw = item.w + PAD;
      const ah = item.h + PAD;

      let collides = false;
      for (const box of occupied) {
        if (ax < box.x + box.w && ax + aw > box.x &&
            ay < box.y + box.h && ay + ah > box.y) {
          collides = true;
          break;
        }
      }

      if (collides) {
        item.marker.getElement().style.display = 'none';
      } else {
        item.marker.getElement().style.display = '';
        occupied.push({ x: ax, y: ay, w: aw, h: ah });
      }
    }
  }

  // ---------------------------------------------------------- click handling

  /** Returns list of active point layer IDs for queryRenderedFeatures. */
  getActivePointLayerIds(): string[] {
    return [...this.enabledLayers].map((t) => this.pointLayerId(t));
  }

  /** Determine which layer type a point layer ID belongs to. */
  layerTypeFromLayerId(layerId: string): TideLayerType | null {
    for (const t of LAYER_TYPES) {
      if (this.pointLayerId(t) === layerId) return t;
    }
    return null;
  }

  /**
   * Handle a map click event. If a station was clicked, shows a popup and
   * returns true. Otherwise returns false so the caller can proceed with
   * its default click behavior.
   */
  handleClick(
    ev: MapMouseEvent,
    map: MlMap,
    showPopup: (lngLat: { lng: number; lat: number }, html: string) => void,
  ): boolean {
    this.showPopupFn = showPopup;
    this.activePopup = null;
    const layerIds = this.getActivePointLayerIds().filter((id) => map.getLayer(id));
    if (this.suppressed || layerIds.length === 0) return false;

    const features = map.queryRenderedFeatures(ev.point, { layers: layerIds });
    if (features.length === 0) return false;

    const feat = features[0]!;
    const type = this.layerTypeFromLayerId(feat.layer.id);
    if (!type) return false;

    const props = feat.properties as { id: string; name: string; state: string; stationType: string };
    const cfg = LAYER_CONFIGS[type];

    // Build initial popup with loading state
    const popupId = `tide-popup-${Date.now()}`;
    const html = [
      `<div class="inspect-title" style="color:${cfg.color}">${escapeHtml(props.name)}${props.state ? `, ${escapeHtml(props.state)}` : ''}</div>`,
      `<div class="inspect-row"><span class="k">station</span><span>${escapeHtml(props.id)}</span></div>`,
      `<div class="inspect-row"><span class="k">type</span><span>${escapeHtml(cfg.label)}</span></div>`,
      `<div id="${popupId}" class="tide-loading">Loading data...</div>`,
      `<canvas id="${popupId}-canvas" class="tide-sparkline" width="240" height="70" style="display:none"></canvas>`,
      `<div style="margin-top:6px"><div class="inspect-row"><span class="k">lon, lat</span><span>${ev.lngLat.lng.toFixed(3)}, ${ev.lngLat.lat.toFixed(3)}</span></div></div>`,
    ].join('');

    showPopup(ev.lngLat, html);

    // Fetch and render detail data async
    void this.fetchAndRenderDetail(type, props.id, popupId, cfg.color, props.stationType);
    return true;
  }

  // ---------------------------------------------------------- data fetching

  private async fetchStationData(type: TideLayerType, stationId: string): Promise<unknown> {
    const cacheKey = `${type}:${stationId}`;
    const cached = this.dataCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < DATA_CACHE_TTL) return cached.data;

    const cfg = LAYER_CONFIGS[type];
    const params = new URLSearchParams({
      station: stationId,
      product: cfg.product,
      datum: 'MLLW',
      time_zone: 'lst_ldt',
      units: 'english',
      format: 'json',
    });

    params.set('date', 'today');
    params.set('range', '48');

    // Current predictions don't use datum
    if (type === 'currentpredictions') {
      params.delete('datum');
    }

    const resp = await fetch(`${DATA_BASE}?${params}`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();

    this.dataCache.set(cacheKey, { data, fetchedAt: Date.now() });
    return data;
  }

  /**
   * Fetch a 6-minute water level series (observed or NOAA-predicted) in feet
   * above MLLW. Times are requested and parsed in GMT so the window doesn't
   * depend on the station's or the browser's time zone. Returns [] when the
   * station has no data for that product (e.g. a prediction-only station).
   */
  private async fetchWaterLevelSeries(
    stationId: string,
    product: 'water_level' | 'predictions',
    startMs: number,
    endMs: number,
  ): Promise<TimedValue[]> {
    // Round the window to 6 minutes so repeated popups share a cache entry.
    const step = 6 * 60_000;
    const begin = Math.floor(startMs / step) * step;
    const end = Math.ceil(endMs / step) * step;
    const cacheKey = `${product}:${stationId}:${begin}:${end}`;
    const cached = this.dataCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < DATA_CACHE_TTL) return cached.data as TimedValue[];

    const params = new URLSearchParams({
      station: stationId,
      product,
      datum: 'MLLW',
      time_zone: 'gmt',
      units: 'english',
      format: 'json',
      begin_date: ymdhmUtc(begin),
      end_date: ymdhmUtc(end),
    });
    if (product === 'predictions') params.set('interval', '6');

    const resp = await fetch(`${DATA_BASE}?${params}`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const json = await resp.json() as WaterLevelResponse & PredictionResponse;
    const rows = product === 'water_level' ? json.data ?? [] : json.predictions ?? [];
    const series = rows
      .map((d) => ({ t: parseNoaaTimeUtc(d.t), v: d.v === '' ? NaN : parseFloat(d.v) }))
      .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v));

    this.dataCache.set(cacheKey, { data: series, fetchedAt: Date.now() });
    return series;
  }

  /** Observed readings for the last `hours`, or [] if the station has no gauge. */
  private async fetchObservations(stationId: string, hours: number): Promise<TimedValue[]> {
    try {
      const now = Date.now();
      return await this.fetchWaterLevelSeries(stationId, 'water_level', now - hours * 3_600_000, now);
    } catch {
      return [];
    }
  }

  /** Show a popup for a station clicked via a DOM marker. */
  private showStationPopup(type: TideLayerType, stationId: string, props: Record<string, unknown>, lng: number, lat: number): void {
    if (!this.showPopupFn) return;
    this.activePopup = null;
    const cfg = LAYER_CONFIGS[type];
    const name = (props['name'] as string) ?? '';
    const state = (props['state'] as string) ?? '';
    const stationType = (props['stationType'] as string) ?? 'R';

    const popupId = `tide-popup-${Date.now()}`;
    const html = [
      `<div class="inspect-title" style="color:${cfg.color}">${escapeHtml(name)}${state ? `, ${escapeHtml(state)}` : ''}</div>`,
      `<div class="inspect-row"><span class="k">station</span><span>${escapeHtml(stationId)}</span></div>`,
      `<div class="inspect-row"><span class="k">type</span><span>${escapeHtml(cfg.label)}</span></div>`,
      `<div id="${popupId}" class="tide-loading">Loading data...</div>`,
      `<canvas id="${popupId}-canvas" class="tide-sparkline" width="240" height="70" style="display:none"></canvas>`,
      `<div style="margin-top:6px"><div class="inspect-row"><span class="k">lon, lat</span><span>${lng.toFixed(3)}, ${lat.toFixed(3)}</span></div></div>`,
    ].join('');

    this.showPopupFn({ lng, lat }, html);
    void this.fetchAndRenderDetail(type, stationId, popupId, cfg.color, stationType);
  }

  private async fetchAndRenderDetail(
    type: TideLayerType,
    stationId: string,
    popupId: string,
    color: string,
    stationType = 'R',
  ): Promise<void> {
    try {
      if (type === 'tidepredictions') {
        await this.renderLocalTidePrediction(stationId, stationType, popupId, color);
        return;
      }

      if (type === 'waterlevels') {
        await this.renderWaterLevelDetail(stationId, popupId, color);
        return;
      }

      if (type === 'currentpredictions' && stationType !== 'W') {
        await this.renderLocalCurrentPrediction(stationId, stationType, popupId, color);
        return;
      }

      // W-type current stations fall through to the NOAA API
      const data = await this.fetchStationData(type, stationId);
      const el = document.getElementById(popupId);
      if (!el) return;
      this.renderCurrentPrediction(el, data as PredictionResponse, popupId, color);
    } catch (err) {
      const el = document.getElementById(popupId);
      if (el) {
        el.className = '';
        el.innerHTML = `<div class="inspect-row" style="color:#ff7b72">Failed to load data</div>`;
      }
    }
  }

  // --------------------------------------------------------- render helpers

  /**
   * Water level station popup: the last 24 h of observed readings against
   * NOAA's official predictions from 24 h back to 24 h ahead.
   */
  private async renderWaterLevelDetail(stationId: string, popupId: string, color: string): Promise<void> {
    const now = Date.now();
    const [obs, series] = await Promise.all([
      this.fetchObservations(stationId, OBS_HOURS),
      this.fetchWaterLevelSeries(stationId, 'predictions', now - OBS_HOURS * 3_600_000, now + 24 * 3_600_000)
        .catch(() => [] as TimedValue[]),
    ]);
    const el = document.getElementById(popupId);
    if (!el) return;

    if (obs.length === 0 && series.length === 0) {
      el.className = '';
      el.innerHTML = '<div class="inspect-row" style="color:#8b949e">No recent data</div>';
      return;
    }

    this.activePopup = { type: 'waterlevels', stationId, stationType: 'R', popupId, color, series, obs };
    this.renderTidePopupContent(el, series, popupId, color, now, obs);
  }

  private async renderLocalTidePrediction(
    stationId: string,
    stationType: string,
    popupId: string,
    color: string,
  ): Promise<void> {
    const el = document.getElementById(popupId);
    if (!el) return;

    const now = Date.now();
    const start = new Date(now - OBS_HOURS * 3600000); // back far enough to overlay observations
    const end = new Date(now + 36 * 3600000);

    // Many reference stations also have a gauge; subordinate stations don't,
    // and the observation fetch just comes back empty for those.
    const [series, obs] = await Promise.all([
      generatePrediction(stationId, stationType, start, end, 6),
      stationType === 'R' ? this.fetchObservations(stationId, OBS_HOURS) : Promise.resolve([] as TimedValue[]),
    ]);
    if (!document.getElementById(popupId)) return;

    if (series.length === 0) {
      el.className = '';
      el.innerHTML = '<div class="inspect-row" style="color:#8b949e">No prediction data</div>';
      return;
    }

    // Store for live updates when forecast time changes
    this.activePopup = { type: 'tidepredictions', stationId, stationType, popupId, color, series, obs };

    this.renderTidePopupContent(el, series, popupId, color, now, obs);
  }

  private async renderLocalCurrentPrediction(
    stationId: string,
    stationType: string,
    popupId: string,
    color: string,
  ): Promise<void> {
    const el = document.getElementById(popupId);
    if (!el) return;

    const now = Date.now();
    const start = new Date(now - 6 * 3600000);
    const end = new Date(now + 42 * 3600000);

    const { series, floodDir, ebbDir } = await generateCurrentPrediction(
      stationId, stationType, start, end, 6,
    );
    if (!document.getElementById(popupId)) return;

    if (series.length === 0) {
      el.className = '';
      el.innerHTML = '<div class="inspect-row" style="color:#8b949e">No prediction data</div>';
      return;
    }

    // Store for live updates when forecast time changes
    this.activePopup = { type: 'currentpredictions', stationId, stationType, popupId, color, series, floodDir, ebbDir };

    this.renderCurrentPopupContent(el, series, popupId, color, now, floodDir, ebbDir);
  }

  /** Render tide popup text + sparkline (called on initial load and on forecast time change). */
  private renderTidePopupContent(
    el: HTMLElement,
    series: Array<{ t: number; v: number }>,
    popupId: string,
    color: string,
    nowMs: number,
    obs: TimedValue[] = [],
  ): void {
    const row = (k: string, v: string): string =>
      `<div class="inspect-row"><span class="k">${k}</span><span>${v}</span></div>`;
    const rows: string[] = [];
    const fcMs = this.forecastDate.getTime();

    // Observed vs predicted at the latest reading. The residual (storm surge,
    // river runoff, wind setup) is what the harmonic prediction can't know.
    let residual: number | null = null;
    const latest = obs.length ? obs[obs.length - 1]! : null;
    if (latest) {
      const prev = obs.length >= 2 ? obs[obs.length - 2]!.v : latest.v;
      const trend = latest.v > prev ? ' rising' : latest.v < prev ? ' falling' : ' steady';
      rows.push(row(`observed (${formatTime(latest.t)})`, `${trendArrow(trend)}${latest.v.toFixed(2)} ft MLLW`));
      const predAtObs = series.length && latest.t >= series[0]!.t && latest.t <= series[series.length - 1]!.t
        ? interpolateAtTime(series, latest.t) : null;
      if (predAtObs !== null) {
        residual = latest.v - predAtObs;
        rows.push(row('predicted', `${predAtObs.toFixed(2)} ft`));
        rows.push(row('obs − pred', `<span style="color:${residualColor(residual)}">${signed(residual)} ft</span>`));
      }
    } else {
      const currentLevel = interpolateAtTime(series, nowMs);
      if (currentLevel !== null) rows.push(row(`now (${formatTime(nowMs)})`, `${currentLevel.toFixed(2)} ft MLLW`));
    }

    if (Math.abs(fcMs - nowMs) > 30 * 60000 && series.length
        && fcMs >= series[0]!.t && fcMs <= series[series.length - 1]!.t) {
      const fcLevel = interpolateAtTime(series, fcMs);
      if (fcLevel !== null) {
        // Carry the current residual forward as a rough adjustment, the way a
        // navigator would; it decays in reality, so only show it near-term.
        const adj = residual !== null && fcMs > nowMs && fcMs - nowMs < 12 * 3_600_000 && Math.abs(residual) >= 0.1
          ? ` <span style="color:#8b949e">(${(fcLevel + residual).toFixed(2)} w/ residual)</span>` : '';
        rows.push(row(`pred @ ${formatTime(fcMs)}`, `${fcLevel.toFixed(2)} ft${adj}`));
      }
    }

    // Upcoming highs and lows, like the CO-OPS tide table.
    const extremes = findExtremes(series, nowMs, 4);
    if (extremes.length) {
      rows.push('<div class="tide-hilo">' + extremes.map((e) =>
        `<span class="tide-hilo-k" style="color:${e.kind === 'H' ? '#7ee787' : '#ff7b72'}">${e.kind === 'H' ? 'high' : 'low'}</span>`
        + `<span>${formatDayTime(e.t, nowMs)}</span><span class="tide-hilo-v">${e.v.toFixed(2)} ft</span>`,
      ).join('') + '</div>');
    }

    const swatch = (c: string, label: string): string =>
      `<span class="tide-legend-item"><span style="background:${c}"></span>${label}</span>`;
    rows.push(`<div class="tide-legend">${swatch(color, 'predicted')}`
      + (obs.length > 1 ? `${swatch('#ff7b72', 'observed')}${swatch('#f0c040', 'obs \u2212 pred')}` : '')
      + '</div>');

    el.className = '';
    el.innerHTML = rows.join('');

    if (series.length > 1 || obs.length > 1) {
      this.drawTideChart(popupId, series, obs, color, nowMs, fcMs);
    }
  }

  /** Render current popup text + sparkline. */
  private renderCurrentPopupContent(
    el: HTMLElement,
    series: Array<{ t: number; v: number }>,
    popupId: string,
    color: string,
    nowMs: number,
    floodDir: number,
    ebbDir: number,
  ): void {
    const nowSpeed = interpolateAtTime(series, nowMs);
    const phase = nowSpeed !== null ? (nowSpeed > 0.05 ? 'flood' : nowSpeed < -0.05 ? 'ebb' : 'slack') : 'unknown';
    const currentDir = phase === 'flood' ? floodDir : phase === 'ebb' ? ebbDir : null;

    const rows: string[] = [];
    if (nowSpeed !== null) {
      rows.push(`<div class="inspect-row"><span class="k">now (${formatTime(nowMs)})</span><span>${Math.abs(nowSpeed).toFixed(2)} kt ${phase}</span></div>`);
    }
    if (currentDir !== null) {
      rows.push(`<div class="inspect-row"><span class="k">dir</span><span>${compassFromDeg(currentDir)} (${currentDir.toFixed(0)}\u00B0)</span></div>`);
    }
    const fcMs = this.forecastDate.getTime();
    if (Math.abs(fcMs - nowMs) > 30 * 60000) {
      const fcSpeed = interpolateAtTime(series, fcMs);
      if (fcSpeed !== null) {
        const fcPhase = fcSpeed > 0.05 ? 'flood' : fcSpeed < -0.05 ? 'ebb' : 'slack';
        const fcDir = fcPhase === 'flood' ? floodDir : fcPhase === 'ebb' ? ebbDir : null;
        let fcText = `${Math.abs(fcSpeed).toFixed(2)} kt ${fcPhase}`;
        if (fcDir !== null) fcText += ` ${compassFromDeg(fcDir)}`;
        rows.push(`<div class="inspect-row"><span class="k">@ ${formatTime(fcMs)}</span><span>${fcText}</span></div>`);
      }
    }

    el.className = '';
    el.innerHTML = rows.join('');

    if (series.length > 1) {
      this.drawSparkline(popupId, series.map((p) => p.t), series.map((p) => p.v), color, nowMs, fcMs);
    }
  }

  /** Re-render the active popup when the forecast time changes. */
  private refreshActivePopup(): void {
    const p = this.activePopup;
    if (!p) return;
    const el = document.getElementById(p.popupId);
    if (!el) { this.activePopup = null; return; }

    const now = Date.now();
    if (p.type === 'tidepredictions' || p.type === 'waterlevels') {
      this.renderTidePopupContent(el, p.series, p.popupId, p.color, now, p.obs);
    } else if (p.type === 'currentpredictions') {
      this.renderCurrentPopupContent(el, p.series, p.popupId, p.color, now, p.floodDir ?? 0, p.ebbDir ?? 180);
    }
  }

  private renderCurrentPrediction(el: HTMLElement, data: PredictionResponse, popupId: string, color: string): void {
    const preds = data.current_predictions?.cp ?? data.predictions ?? [];
    if (preds.length === 0) {
      el.className = '';
      el.innerHTML = '<div class="inspect-row" style="color:#8b949e">No prediction data</div>';
      return;
    }

    const now = Date.now();
    const extremes = preds.map((p: CurrentPredEntry) => ({
      t: new Date(p.Time ?? p.t ?? '').getTime(),
      speed: Number(p.Velocity_Major ?? p.v ?? 0),
      dir: Number(p.meanFloodDir ?? p.d ?? 0),
      type: (p.Type ?? '').toLowerCase(),
    })).filter((p) => Number.isFinite(p.t));

    if (extremes.length < 2) {
      el.className = '';
      el.innerHTML = '<div class="inspect-row" style="color:#8b949e">Insufficient data</div>';
      return;
    }

    // Build a smooth cosine-interpolated curve from the sparse extremes.
    // Tidal currents follow approximately sinusoidal patterns between
    // slack, max flood, slack, max ebb.
    const curve = interpolateCurrentCurve(extremes);

    // Interpolate current speed from the smooth curve
    const nowSpeed = interpolateAtTime(
      curve.map((p) => ({ t: p.t, v: p.v })), now,
    );
    const phase = nowSpeed !== null
      ? (nowSpeed > 0.05 ? 'flood' : nowSpeed < -0.05 ? 'ebb' : 'slack')
      : 'unknown';

    // Find the flood/ebb direction from the extremes
    const floodDir = extremes.find((e) => e.type === 'flood');
    const ebbDir = extremes.find((e) => e.type === 'ebb');
    const currentDir = phase === 'flood' && floodDir
      ? floodDir.dir
      : phase === 'ebb' && ebbDir
        ? ebbDir.dir
        : null;

    el.className = '';
    const rows: string[] = [];
    if (nowSpeed !== null) {
      rows.push(`<div class="inspect-row"><span class="k">speed</span><span>${Math.abs(nowSpeed).toFixed(2)} kt</span></div>`);
    }
    rows.push(`<div class="inspect-row"><span class="k">phase</span><span>${phase}</span></div>`);
    if (currentDir !== null) {
      rows.push(`<div class="inspect-row"><span class="k">dir</span><span>${compassFromDeg(currentDir)} (${currentDir.toFixed(0)}\u00B0)</span></div>`);
    }
    el.innerHTML = rows.join('');

    this.drawSparkline(popupId, curve.map((p) => p.t), curve.map((p) => p.v), color, now);
  }

  // ------------------------------------------------------------ tide chart

  /**
   * Predicted vs observed water level chart, modelled on the CO-OPS water
   * level page: predicted curve, observed readings on top, and a residual
   * strip (observed − predicted) underneath. Drawn at device resolution.
   */
  private drawTideChart(
    popupId: string,
    pred: TimedValue[],
    obs: TimedValue[],
    color: string,
    nowMs: number,
    forecastMs: number,
  ): void {
    const canvas = document.getElementById(`${popupId}-canvas`) as HTMLCanvasElement | null;
    if (!canvas) return;
    const cssW = 240;
    const hasObs = obs.length > 1;
    const cssH = hasObs ? 132 : 92;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    canvas.style.display = 'block';
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const OBS_COLOR = '#ff7b72';
    const RES_COLOR = '#f0c040';
    const pad = { top: 14, right: 6, left: 28 };
    const axisH = 12;
    const resH = hasObs ? 30 : 0;
    const gap = hasObs ? 6 : 0;
    const mainH = cssH - pad.top - axisH - resH - gap;
    const pw = cssW - pad.left - pad.right;

    const all = [...pred, ...obs];
    const tMin = Math.min(pred[0]?.t ?? Infinity, obs[0]?.t ?? Infinity);
    const tMax = Math.max(pred[pred.length - 1]?.t ?? -Infinity, obs[obs.length - 1]?.t ?? -Infinity);
    const tRange = tMax - tMin || 1;
    let vMin = Infinity, vMax = -Infinity;
    for (const p of all) { if (p.v < vMin) vMin = p.v; if (p.v > vMax) vMax = p.v; }
    const vPad = (vMax - vMin) * 0.08 || 0.5;
    vMin -= vPad; vMax += vPad;
    const vRange = vMax - vMin || 1;

    const toX = (t: number): number => pad.left + ((t - tMin) / tRange) * pw;
    const toY = (v: number): number => pad.top + mainH - ((v - vMin) / vRange) * mainH;
    const mainBottom = pad.top + mainH;

    ctx.font = '8px ui-monospace, monospace';

    // Horizontal grid at whole feet (or 2 ft steps for big ranges)
    const stepFt = vRange > 8 ? 2 : 1;
    ctx.textAlign = 'right';
    for (let v = Math.ceil(vMin / stepFt) * stepFt; v <= vMax; v += stepFt) {
      const y = toY(v);
      ctx.strokeStyle = v === 0 ? 'rgba(139,148,158,0.45)' : 'rgba(139,148,158,0.15)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(cssW - pad.right, y); ctx.stroke();
      ctx.fillStyle = '#8b949e';
      ctx.fillText(`${v}`, pad.left - 3, y + 3);
    }
    ctx.fillText('ft', pad.left - 3, pad.top - 5);

    // Vertical grid + labels every 6 h on local clock hours, midnight emphasised
    const tick = new Date(tMin);
    tick.setMinutes(0, 0, 0);
    while (tick.getTime() < tMin || tick.getHours() % 6 !== 0) tick.setHours(tick.getHours() + 1);
    ctx.textAlign = 'center';
    // setHours steps on the local clock, so ticks stay on 00/06/12/18 across DST
    for (; tick.getTime() <= tMax; tick.setHours(tick.getHours() + 6)) {
      const x = toX(tick.getTime());
      const midnight = tick.getHours() === 0;
      ctx.strokeStyle = midnight ? 'rgba(139,148,158,0.35)' : 'rgba(139,148,158,0.12)';
      ctx.beginPath(); ctx.moveTo(x, pad.top); ctx.lineTo(x, mainBottom + gap + resH); ctx.stroke();
      ctx.fillStyle = midnight ? '#c9d1d9' : '#8b949e';
      const label = midnight
        ? tick.toLocaleDateString(undefined, { weekday: 'short' })
        : formatHour(tick.getHours());
      ctx.fillText(label, x, cssH - 2);
    }

    // Predicted curve
    if (pred.length > 1) {
      ctx.beginPath();
      ctx.moveTo(toX(pred[0]!.t), mainBottom);
      for (const p of pred) ctx.lineTo(toX(p.t), toY(p.v));
      ctx.lineTo(toX(pred[pred.length - 1]!.t), mainBottom);
      ctx.closePath();
      ctx.fillStyle = hexToRgba(color, 0.1);
      ctx.fill();
      strokeSeries(ctx, pred, toX, toY, color, 1.5);
    }

    // Observed readings
    if (hasObs) strokeSeries(ctx, obs, toX, toY, OBS_COLOR, 1.5);

    // Residual strip
    if (hasObs && pred.length > 1) {
      const resTop = mainBottom + gap;
      const res: TimedValue[] = [];
      for (const o of obs) {
        if (o.t < pred[0]!.t || o.t > pred[pred.length - 1]!.t) continue;
        const p = interpolateAtTime(pred, o.t);
        if (p !== null) res.push({ t: o.t, v: o.v - p });
      }
      let rAbs = 0.5;
      for (const r of res) rAbs = Math.max(rAbs, Math.abs(r.v));
      rAbs *= 1.1;
      const toYr = (v: number): number => resTop + resH / 2 - (v / rAbs) * (resH / 2);
      ctx.fillStyle = 'rgba(22,27,34,0.6)';
      ctx.fillRect(pad.left, resTop, pw, resH);
      ctx.strokeStyle = 'rgba(139,148,158,0.45)';
      ctx.beginPath(); ctx.moveTo(pad.left, toYr(0)); ctx.lineTo(cssW - pad.right, toYr(0)); ctx.stroke();
      if (res.length > 1) strokeSeries(ctx, res, toX, toYr, RES_COLOR, 1.2);
      ctx.fillStyle = '#8b949e';
      ctx.textAlign = 'right';
      ctx.fillText(`+${rAbs.toFixed(1)}`, pad.left - 3, resTop + 7);
      ctx.fillText(`−${rAbs.toFixed(1)}`, pad.left - 3, resTop + resH);
    }

    // Now / forecast markers
    const marker = (t: number, stroke: string, label: string, labelColor: string): void => {
      if (t < tMin || t > tMax) return;
      const x = toX(t);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.beginPath(); ctx.moveTo(x, pad.top); ctx.lineTo(x, mainBottom + gap + resH); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = labelColor;
      ctx.textAlign = 'center';
      ctx.fillText(label, x, pad.top - 4);
    };
    marker(nowMs, 'rgba(255,255,255,0.6)', 'now', '#ffffff');
    if (Math.abs(forecastMs - nowMs) > 30 * 60000) {
      marker(forecastMs, 'rgba(126,231,135,0.6)', 'fcst', '#7ee787');
    }

  }

  // ------------------------------------------------------------ sparkline

  private drawSparkline(
    popupId: string,
    times: number[],
    values: number[],
    color: string,
    nowMs?: number,
    forecastMs?: number,
  ): void {
    const canvas = document.getElementById(`${popupId}-canvas`) as HTMLCanvasElement | null;
    if (!canvas) return;
    canvas.style.display = 'block';

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const pad = { top: 8, right: 8, bottom: 14, left: 32 };
    const pw = w - pad.left - pad.right;
    const ph = h - pad.top - pad.bottom;

    const tMin = times[0]!;
    const tMax = times[times.length - 1]!;
    const tRange = tMax - tMin || 1;

    let vMin = Infinity, vMax = -Infinity;
    for (const v of values) {
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    const vPad = (vMax - vMin) * 0.1 || 0.5;
    vMin -= vPad;
    vMax += vPad;
    const vRange = vMax - vMin || 1;

    const toX = (t: number): number => pad.left + ((t - tMin) / tRange) * pw;
    const toY = (v: number): number => pad.top + ph - ((v - vMin) / vRange) * ph;

    ctx.clearRect(0, 0, w, h);

    // Zero line
    if (vMin < 0 && vMax > 0) {
      const y0 = toY(0);
      ctx.strokeStyle = 'rgba(139,148,158,0.3)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(pad.left, y0);
      ctx.lineTo(w - pad.right, y0);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Filled area
    ctx.beginPath();
    ctx.moveTo(toX(times[0]!), toY(0));
    for (let i = 0; i < times.length; i++) {
      ctx.lineTo(toX(times[i]!), toY(values[i]!));
    }
    ctx.lineTo(toX(times[times.length - 1]!), toY(0));
    ctx.closePath();
    ctx.fillStyle = hexToRgba(color, 0.15);
    ctx.fill();

    // Line
    ctx.beginPath();
    for (let i = 0; i < times.length; i++) {
      const x = toX(times[i]!);
      const y = toY(values[i]!);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // "Now" marker
    if (nowMs !== undefined && nowMs >= tMin && nowMs <= tMax) {
      const nx = toX(nowMs);
      ctx.strokeStyle = 'rgba(255,255,255,0.6)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(nx, pad.top);
      ctx.lineTo(nx, h - pad.bottom);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = '#ffffff';
      ctx.font = '8px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText('now', nx, h - 2);
    }

    // Forecast time marker
    if (forecastMs !== undefined && forecastMs >= tMin && forecastMs <= tMax
        && (nowMs === undefined || Math.abs(forecastMs - nowMs) > 30 * 60000)) {
      const fx = toX(forecastMs);
      ctx.strokeStyle = 'rgba(126, 231, 135, 0.6)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(fx, pad.top);
      ctx.lineTo(fx, h - pad.bottom);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = '#7ee787';
      ctx.font = '8px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText('fcst', fx, pad.top - 1);
    }

    // Y-axis labels
    ctx.fillStyle = '#8b949e';
    ctx.font = '8px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(formatVal(vMax), pad.left - 3, pad.top + 6);
    ctx.fillText(formatVal(vMin + vPad), pad.left - 3, h - pad.bottom);
  }
}

// ---------------------------------------------------------------------------
// Response types
// ---------------------------------------------------------------------------

interface WaterLevelResponse {
  metadata?: { id: string; name: string; lat: string; lon: string };
  data?: Array<{ t: string; v: string; s: string; f: string; q: string }>;
  error?: { message: string };
}

interface PredictionResponse {
  predictions?: Array<{ t: string; v: string; type?: string }>;
  current_predictions?: { cp: CurrentPredEntry[] };
  error?: { message: string };
}

interface CurrentPredEntry {
  Time?: string;
  t?: string;
  Velocity_Major?: number | string;
  v?: string;
  meanFloodDir?: number | string;
  d?: string;
  Type?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Hours of observed readings shown in water level popups. */
const OBS_HOURS = 24;

/**
 * Parse a CO-OPS "YYYY-MM-DD HH:mm" timestamp requested with time_zone=gmt.
 * The space-separated form is not one Date.parse must accept (Safari rejects it).
 */
function parseNoaaTimeUtc(t: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(t);
  if (!m) return NaN;
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!);
}

/** Format a time as the "yyyyMMdd HH:mm" UTC form CO-OPS begin/end_date take. */
function ymdhmUtc(ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function signed(v: number): string {
  return `${v >= 0 ? '+' : '\u2212'}${Math.abs(v).toFixed(2)}`;
}

/** Grey when the residual is within normal noise, amber/red as it grows. */
function residualColor(v: number): string {
  const a = Math.abs(v);
  return a < 0.25 ? '#c9d1d9' : a < 0.75 ? '#f0c040' : '#ff7b72';
}

function formatHour(h: number): string {
  return h === 12 ? '12p' : h > 12 ? `${h - 12}p` : `${h}a`;
}

/** Time of day, prefixed with the weekday when it isn't today. */
function formatDayTime(ms: number, nowMs: number): string {
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date(nowMs).toDateString();
  return sameDay ? formatTime(ms) : `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${formatTime(ms)}`;
}

/** Draw a series as a line, breaking it across data gaps longer than 20 minutes. */
function strokeSeries(
  ctx: CanvasRenderingContext2D,
  data: TimedValue[],
  toX: (t: number) => number,
  toY: (v: number) => number,
  color: string,
  width: number,
): void {
  ctx.beginPath();
  for (let i = 0; i < data.length; i++) {
    const p = data[i]!;
    const gap = i > 0 && p.t - data[i - 1]!.t > 20 * 60_000;
    if (i === 0 || gap) ctx.moveTo(toX(p.t), toY(p.v));
    else ctx.lineTo(toX(p.t), toY(p.v));
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke();
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function trendArrow(trend: string): string {
  if (trend.includes('rising')) return '\u2191 ';
  if (trend.includes('falling')) return '\u2193 ';
  return '\u2194 ';
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? 'pm' : 'am';
  const h12 = h % 12 || 12;
  return `${h12}:${String(m).padStart(2, '0')}${ampm}`;
}

function formatVal(v: number): string {
  return Math.abs(v) >= 10 ? v.toFixed(0) : v.toFixed(1);
}

function hexToRgba(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

interface TimedValue { t: number; v: number }

/** The next `count` highs and lows in a regularly sampled series after `nowMs`. */
function findExtremes(
  data: TimedValue[],
  nowMs: number,
  count: number,
): Array<TimedValue & { kind: 'H' | 'L' }> {
  const out: Array<TimedValue & { kind: 'H' | 'L' }> = [];
  for (let i = 1; i < data.length - 1 && out.length < count; i++) {
    if (data[i]!.t < nowMs) continue;
    const prev = data[i - 1]!.v;
    const curr = data[i]!.v;
    const next = data[i + 1]!.v;
    // >= on one side so a flat top of two equal samples counts once
    if (curr > prev && curr >= next) out.push({ ...data[i]!, kind: 'H' });
    else if (curr < prev && curr <= next) out.push({ ...data[i]!, kind: 'L' });
  }
  return out;
}

function interpolateAtTime(data: TimedValue[], nowMs: number): number | null {
  if (data.length === 0) return null;
  if (nowMs <= data[0]!.t) return data[0]!.v;
  if (nowMs >= data[data.length - 1]!.t) return data[data.length - 1]!.v;
  for (let i = 0; i < data.length - 1; i++) {
    if (data[i]!.t <= nowMs && data[i + 1]!.t >= nowMs) {
      const t0 = data[i]!.t;
      const t1 = data[i + 1]!.t;
      const v0 = data[i]!.v;
      const v1 = data[i + 1]!.v;
      const frac = (nowMs - t0) / (t1 - t0);
      return v0 + frac * (v1 - v0);
    }
  }
  return data[data.length - 1]!.v;
}

/**
 * Interpolate a smooth curve from sparse tidal current extremes (slack/flood/ebb).
 * Uses cosine interpolation between each pair of extremes, which closely
 * approximates the sinusoidal shape of tidal current velocity.
 * Returns ~200 evenly-spaced points suitable for the sparkline.
 */
function interpolateCurrentCurve(
  extremes: Array<{ t: number; speed: number }>,
): TimedValue[] {
  if (extremes.length < 2) return extremes.map((e) => ({ t: e.t, v: e.speed }));

  const tMin = extremes[0]!.t;
  const tMax = extremes[extremes.length - 1]!.t;
  const numPoints = 200;
  const step = (tMax - tMin) / (numPoints - 1);
  const result: TimedValue[] = [];

  for (let i = 0; i < numPoints; i++) {
    const t = tMin + i * step;

    // Find the surrounding extremes
    let segIdx = 0;
    for (let j = 0; j < extremes.length - 1; j++) {
      if (extremes[j]!.t <= t && extremes[j + 1]!.t >= t) {
        segIdx = j;
        break;
      }
      if (j === extremes.length - 2) segIdx = j; // clamp to last segment
    }

    const e0 = extremes[segIdx]!;
    const e1 = extremes[segIdx + 1]!;
    const dt = e1.t - e0.t;
    const frac = dt > 0 ? (t - e0.t) / dt : 0;

    // Cosine interpolation: smooth S-curve between extremes
    const mu = (1 - Math.cos(frac * Math.PI)) / 2;
    const v = e0.speed * (1 - mu) + e1.speed * mu;

    result.push({ t, v });
  }

  return result;
}

function compassFromDeg(deg: number): string {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  return dirs[Math.round(((deg % 360 + 360) % 360) / 22.5) % 16]!;
}
