/**
 * Saved places and per-workspace preferences, kept in localStorage so they
 * are shared by every workspace. Storage can be missing (private windows),
 * so every access is guarded and defaults always work.
 */

export interface Place {
  id: string;
  name: string;
  lat: number;
  lon: number;
  /** Free label, e.g. "Home", "Cabin". */
  label?: string;
}

const PREFIX = 'spyglass:';

export function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw == null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

export function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    // storage unavailable: the setting lasts for this visit only
  }
}

export const DEFAULT_PLACES: Place[] = [
  { id: 'home', name: 'Oakland', label: 'Home', lat: 37.8044, lon: -122.2712 },
  { id: 'sf', name: 'San Francisco', label: 'Office', lat: 37.7793, lon: -122.4036 },
  { id: 'marina', name: 'Jack London Square', label: 'Marina', lat: 37.7946, lon: -122.2777 },
  { id: 'cabin', name: 'Kirkwood', label: 'Cabin', lat: 38.6849, lon: -120.0652 },
];

type Listener = () => void;

class PlacesStore {
  private places: Place[] = load('places', DEFAULT_PLACES);
  private listeners = new Set<Listener>();

  list(): Place[] {
    return this.places;
  }

  home(): Place {
    return this.places.find((p) => p.label === 'Home') ?? this.places[0] ?? DEFAULT_PLACES[0]!;
  }

  add(place: Omit<Place, 'id'> & { id?: string }): Place {
    const p: Place = { ...place, id: place.id ?? `p${Date.now().toString(36)}` };
    this.places = [...this.places.filter((x) => x.id !== p.id), p];
    this.commit();
    return p;
  }

  update(id: string, patch: Partial<Place>): void {
    this.places = this.places.map((p) => (p.id === id ? { ...p, ...patch, id } : p));
    this.commit();
  }

  remove(id: string): void {
    this.places = this.places.filter((p) => p.id !== id);
    this.commit();
  }

  onChange(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private commit(): void {
    save('places', this.places);
    for (const fn of this.listeners) fn();
  }
}

export const places = new PlacesStore();
