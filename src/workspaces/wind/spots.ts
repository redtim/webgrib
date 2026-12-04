/**
 * Spot profiles. Direction windows are the directions the wind blows FROM
 * that work at each launch (side-shore to side-onshore, never offshore).
 * Stations are NWS api.weather.gov ids checked to report wind; the first
 * one that answers with a wind speed is used.
 */

import type { DirWindow, Sport } from './rules.js';

export interface Spot {
  id: string;
  name: string;
  short: string;
  lat: number;
  lon: number;
  sports: Sport[];
  window: DirWindow;
  /** Window in words for the detail line. */
  windowText: string;
  /** NWS station ids, best first, with a short name for each. */
  stations: Array<{ id: string; name: string }>;
  /** CO-OPS current station whose ebb matters here. */
  current?: { id: string; name: string };
}

export const SPOTS: Spot[] = [
  {
    id: 'crissy',
    name: 'Crissy Field',
    short: 'Crissy',
    lat: 37.806,
    lon: -122.465,
    sports: ['kite', 'wing', 'windsurf'],
    window: [225, 300],
    windowText: 'SW–WNW, side-on; N–E is offshore',
    stations: [
      { id: 'FTPC1', name: 'Fort Point (NOS 9414290)' },
      { id: 'KSFO', name: 'SFO airport' },
    ],
    current: { id: 'SFB1201', name: 'Golden Gate' },
  },
  {
    id: 'sherman',
    name: 'Sherman Island',
    short: 'Sherman',
    lat: 38.043,
    lon: -121.798,
    sports: ['kite', 'wing', 'windsurf'],
    window: [200, 290],
    windowText: 'SSW–W, the Delta sea breeze; side-on',
    stations: [
      { id: '519PG', name: 'Bridgehead, Antioch (PG&E)' },
      { id: 'KSUU', name: 'Travis AFB' },
    ],
  },
  {
    id: 'thirdave',
    name: '3rd Ave, Foster City',
    short: '3rd Ave',
    lat: 37.56,
    lon: -122.262,
    sports: ['kite', 'wing', 'windsurf'],
    window: [250, 320],
    windowText: 'W–NW, side-onshore',
    stations: [
      { id: 'KSQL', name: 'San Carlos airport' },
      { id: 'KSFO', name: 'SFO airport' },
    ],
  },
  {
    id: 'coyote',
    name: 'Coyote Point',
    short: 'Coyote Pt',
    lat: 37.59,
    lon: -122.322,
    sports: ['windsurf', 'kite', 'wing'],
    window: [260, 320],
    windowText: 'W–NW, side-on',
    stations: [
      { id: 'KSFO', name: 'SFO airport' },
      { id: 'KSQL', name: 'San Carlos airport' },
    ],
  },
  {
    id: 'alameda',
    name: 'Alameda Crown Beach',
    short: 'Alameda',
    lat: 37.762,
    lon: -122.258,
    sports: ['kite', 'wing'],
    window: [200, 290],
    windowText: 'SSW–W, side-onshore',
    stations: [
      { id: 'AAMC1', name: 'Alameda (NOS 9414750)' },
      { id: 'KOAK', name: 'Oakland airport' },
    ],
  },
  {
    id: 'waddell',
    name: 'Waddell Creek',
    short: 'Waddell',
    lat: 37.096,
    lon: -122.277,
    sports: ['windsurf', 'kite'],
    window: [285, 340],
    windowText: 'WNW–NNW, side-off to side-shore (wave riding)',
    stations: [
      { id: '069PG', name: 'Año Nuevo (PG&E)' },
      { id: 'KHAF', name: 'Half Moon Bay airport' },
    ],
  },
];
