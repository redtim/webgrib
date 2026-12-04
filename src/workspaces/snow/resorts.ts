/**
 * Resorts the Snow workspace compares. Coordinates are at the main base area
 * (checked against the Open-Meteo elevation API); base and summit are the
 * resorts' published lowest-lift and top elevations in feet. Forecasts are
 * requested at both elevations so temperature and snowfall are downscaled to
 * the base and to the summit rather than to the model's grid cell.
 */

import type { ChainRoute } from './chains.js';

export interface Resort {
  id: string;
  name: string;
  /** Short label for the grid. */
  short: string;
  lat: number;
  lon: number;
  baseFt: number;
  summitFt: number;
  /** Caltrans chain-control segments on the usual approach from the Bay Area. */
  routes: ChainRoute[];
  /** Approach roads Caltrans does not report. */
  routeNote?: string;
}

/** I-80 west of a longitude, i.e. the climb from the Bay Area side. */
const i80 = (maxLon: number): ChainRoute => ({ district: 3, route: 'I-80', bbox: [-121.3, 38.8, maxLon, 39.6] });

export const RESORTS: Resort[] = [
  {
    id: 'kirkwood', name: 'Kirkwood', short: 'Kirkwood', lat: 38.685, lon: -120.0654, baseFt: 7800, summitFt: 9876,
    routes: [{ district: 10, route: 'SR-88', bbox: [-121, 38.3, -120.07, 38.75] }],
  },
  {
    id: 'sugarbowl', name: 'Sugar Bowl', short: 'Sugar Bowl', lat: 39.3046, lon: -120.3365, baseFt: 6883, summitFt: 8383,
    routes: [i80(-120.33)],
  },
  {
    id: 'palisades', name: 'Palisades Tahoe', short: 'Palisades', lat: 39.1969, lon: -120.2358, baseFt: 6200, summitFt: 9050,
    routes: [i80(-120.2), { district: 3, route: 'SR-89', bbox: [-120.21, 39.19, -120.19, 39.33] }],
  },
  {
    id: 'mtrose', name: 'Mt Rose', short: 'Mt Rose', lat: 39.3285, lon: -119.885, baseFt: 8260, summitFt: 9700,
    routes: [i80(-119.9)],
    routeNote: 'Mt Rose Hwy (NV-431) is run by NDOT and is not in the Caltrans feed.',
  },
  {
    id: 'heavenly', name: 'Heavenly', short: 'Heavenly', lat: 38.9353, lon: -119.94, baseFt: 6540, summitFt: 10067,
    routes: [{ district: 3, route: 'US-50', bbox: [-121, 38.6, -120.0, 38.9] }],
  },
  {
    id: 'bearvalley', name: 'Bear Valley', short: 'Bear Valley', lat: 38.4925, lon: -120.0441, baseFt: 6600, summitFt: 8500,
    routes: [{ district: 10, route: 'SR-4', bbox: [-120.6, 38.0, -120.04, 38.5] }],
  },
  {
    id: 'mammoth', name: 'Mammoth', short: 'Mammoth', lat: 37.651, lon: -119.027, baseFt: 7953, summitFt: 11053,
    routes: [{ district: 9, route: 'SR-203', bbox: [-119.1, 37.6, -118.9, 37.7] }],
  },
];

export const FT_PER_M = 3.28084;
export const ftToM = (ft: number) => ft / FT_PER_M;
