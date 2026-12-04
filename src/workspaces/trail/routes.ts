/**
 * Route presets, activities and trail areas for the Trail workspace.
 *
 * Waypoints are hand-placed on the real trails (lat/lon from the park maps,
 * elevations rounded from USGS topo). Distances are NOT stored: they are
 * computed from the coordinates (great-circle legs × a per-route trail factor
 * for switchbacks and bends), so they are approximate, not a routed GPS track.
 */

export interface Waypoint {
  name: string;
  lat: number;
  lon: number;
  /** Approximate elevation, ft. */
  elevFt: number;
  /** Open ridge or summit, where wind matters. */
  exposed?: boolean;
}

export interface RouteDef {
  id: string;
  name: string;
  /** Wetness area id this route sits in. */
  areaId: string;
  /** Unique waypoints, in riding order (the first is the start). */
  waypoints: Waypoint[];
  /** Ride back the way you came (stops are mirrored). */
  outAndBack?: boolean;
  /** Return to the first waypoint at the end (loop). */
  loop?: boolean;
  /** Trail length / straight-line length for the legs. */
  trailFactor: number;
}

export const ROUTES: RouteDef[] = [
  {
    id: 'jm-skyline',
    name: 'Joaquin Miller → Skyline loop',
    areaId: 'joaquin',
    loop: true,
    trailFactor: 1.8,
    waypoints: [
      { name: 'Joaquin Miller Park', lat: 37.8136, lon: -122.183, elevFt: 750 },
      { name: 'Skyline Gate', lat: 37.8316, lon: -122.1856, elevFt: 1450 },
      { name: 'East Ridge Trail', lat: 37.8215, lon: -122.169, elevFt: 1500, exposed: true },
      { name: 'Canyon Meadow', lat: 37.8085, lon: -122.165, elevFt: 520 },
      { name: 'Chabot / Sequoia Arena', lat: 37.8188, lon: -122.1808, elevFt: 1300 },
    ],
  },
  {
    id: 'tam-rrgrade',
    name: 'Mt Tam: Railroad Grade to East Peak',
    areaId: 'tam',
    outAndBack: true,
    trailFactor: 2.0,
    waypoints: [
      { name: 'Blithedale gate, Mill Valley', lat: 37.9056, lon: -122.545, elevFt: 280 },
      { name: 'Double Bow Knot', lat: 37.9206, lon: -122.5627, elevFt: 1150 },
      { name: 'West Point Inn', lat: 37.9153, lon: -122.589, elevFt: 1785, exposed: true },
      { name: 'East Peak', lat: 37.9265, lon: -122.58, elevFt: 2370, exposed: true },
    ],
  },
  {
    id: 'diablo-mitchell',
    name: 'Mt Diablo: Mitchell Canyon to Summit',
    areaId: 'diablo',
    outAndBack: true,
    trailFactor: 1.9,
    waypoints: [
      { name: 'Mitchell Canyon staging', lat: 37.9188, lon: -121.9415, elevFt: 600 },
      { name: 'Deer Flat', lat: 37.8997, lon: -121.9277, elevFt: 2100 },
      { name: 'Juniper Campground', lat: 37.883, lon: -121.9275, elevFt: 3000, exposed: true },
      { name: 'Summit', lat: 37.8817, lon: -121.9141, elevFt: 3849, exposed: true },
    ],
  },
];

export type ActivityId = 'mtb' | 'hike' | 'run';

export interface Activity {
  id: ActivityId;
  label: string;
  /** Default moving pace on the flat, mph (user can change it; saved). */
  paceMph: number;
  /** Minutes added per 1,000 ft climbed (Naismith-style). */
  minPer1000ft: number;
}

export const ACTIVITIES: Activity[] = [
  { id: 'mtb', label: 'MTB', paceMph: 7, minPer1000ft: 12 },
  { id: 'hike', label: 'Hike', paceMph: 2.8, minPer1000ft: 30 },
  { id: 'run', label: 'Run', paceMph: 5.5, minPer1000ft: 15 },
];

export interface TrailArea {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

export const AREAS: TrailArea[] = [
  { id: 'joaquin', name: 'Joaquin Miller', lat: 37.8136, lon: -122.183 },
  { id: 'tilden', name: 'Tilden', lat: 37.8935, lon: -122.244 },
  { id: 'tam', name: 'Mt Tam / Tamarancho', lat: 37.955, lon: -122.595 },
  { id: 'annadel', name: 'Annadel', lat: 38.438, lon: -122.624 },
  { id: 'skeggs', name: 'Skeggs', lat: 37.406, lon: -122.306 },
  { id: 'demo', name: 'Demo Forest', lat: 37.079, lon: -121.923 },
  { id: 'diablo', name: 'Mt Diablo', lat: 37.89, lon: -121.93 },
];
