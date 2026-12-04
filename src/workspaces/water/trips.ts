/**
 * Trip presets and the CO-OPS tidal current stations they use.
 * Station ids and default bins verified against the mdapi
 * currentpredictions list and the datagetter (Dec 2026).
 */

import type { LatLon, Trip } from './rules.js';

export const TRIPS: Trip[] = [
  {
    id: 'jl-bonita',
    name: 'Jack London → Pt Bonita & back',
    outAndBack: true,
    key: 2,
    stops: [
      { name: 'Estuary', lat: 37.793, lon: -122.28 },
      // Down the Oakland Estuary, out the harbor entrance, under the Bay Bridge south of Yerba Buena.
      { name: 'Bay', lat: 37.811, lon: -122.385, via: [[37.797, -122.31], [37.802, -122.337], [37.801, -122.36]] },
      { name: 'Gate', lat: 37.811, lon: -122.478 },
      { name: 'Outside', lat: 37.805, lon: -122.545, exposed: true },
    ],
  },
  {
    id: 'berk-angel',
    name: 'Berkeley Marina → Angel Island & back',
    outAndBack: true,
    key: 2,
    stops: [
      { name: 'Berkeley', lat: 37.8665, lon: -122.317 },
      { name: 'Pt Blunt', lat: 37.845, lon: -122.418, via: [[37.866, -122.327]] },
      // Round the west end of Angel Island (Point Stuart) into the strait.
      { name: 'Raccoon', lat: 37.871, lon: -122.445, via: [[37.849, -122.437], [37.861, -122.454]] },
    ],
  },
  {
    id: 'sau-bb',
    name: 'Sausalito → Bay Bridge & back',
    outAndBack: true,
    key: 1,
    stops: [
      { name: 'Sausalito', lat: 37.857, lon: -122.474 },
      { name: 'Alcatraz', lat: 37.833, lon: -122.425, via: [[37.845, -122.462]] },
      { name: 'Bay Br.', lat: 37.802, lon: -122.378 },
    ],
  },
];

export interface CurrentStation extends LatLon {
  id: string;
  bin: number;
  name: string;
}

export const STATIONS: CurrentStation[] = [
  { id: 'SFB1201', bin: 26, name: 'Golden Gate (Bay Entrance)', lat: 37.8106, lon: -122.502 },
  { id: 'SFB1220', bin: 13, name: 'Point Bonita', lat: 37.8011, lon: -122.5184 },
  { id: 'SFB1212', bin: 9, name: 'Raccoon Strait', lat: 37.87192, lon: -122.44197 },
  { id: 'SFB1207', bin: 18, name: 'Bay Bridge, Pier D', lat: 37.80093, lon: -122.37387 },
  { id: 'SFB1211', bin: 22, name: 'Alcatraz, north', lat: 37.83513, lon: -122.42013 },
  { id: 'SFB1214', bin: 26, name: 'Oakland Inner Harbor', lat: 37.7929, lon: -122.28552 },
  { id: 'SFB1218', bin: 1, name: 'Emeryville Marina', lat: 37.84332, lon: -122.32537 },
];

/** Stations shown in "Tidal gates today" whatever the trip. */
export const GATE_STATIONS = ['SFB1201', 'SFB1212', 'SFB1207'];

/** Tide predictions: San Francisco (Golden Gate). */
export const TIDE_STATION = { id: '9414290', name: 'San Francisco (Golden Gate)' };

export const currentsPage = (s: CurrentStation) => `https://tidesandcurrents.noaa.gov/noaacurrents/predictions.html?id=${s.id}_${s.bin}`;
export const tidePage = (id: string) => `https://tidesandcurrents.noaa.gov/stationhome.html?id=${id}`;

/** A station only counts for a leg within this distance. */
export const MAX_STATION_KM = 6;
