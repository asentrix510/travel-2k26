export interface GeoLabel {
  /** Short primary name (e.g., "Sambalpur" or "Bhubaneswar") */
  name: string;
  /** Locality / neighborhood if more specific than city */
  locality?: string;
  /** City name */
  city?: string;
  /** State / province / region */
  state?: string;
  /** Country */
  country?: string;
  /** Human-readable secondary line (e.g., "Odisha, India") */
  region: string;
  fetchedAt: string;
}

const CACHE_STORAGE_KEY = 'waypoint-geo-cache-v1';

// Load persisted cache once
let memoryCache: Record<string, GeoLabel> = (() => {
  try {
    const raw = localStorage.getItem(CACHE_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, GeoLabel>) : {};
  } catch {
    return {};
  }
})();

let persistTimer: number | null = null;
function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = window.setTimeout(() => {
    persistTimer = null;
    try {
      localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(memoryCache));
    } catch {
      // Ignore storage quota issues gracefully
    }
  }, 600);
}

/** Round to ~2 decimal places (~1.1 km) so nearby stops reuse the same city label instantly */
export function geoCacheKey(lat: number, lng: number): string {
  return `${lat.toFixed(2)},${lng.toFixed(2)}`;
}

export function getCachedGeoLabel(lat: number, lng: number): GeoLabel | undefined {
  return memoryCache[geoCacheKey(lat, lng)];
}

/** Fetch a real city/state/country name from BigDataCloud's free no-key client geocoder */
export async function reverseGeocode(lat: number, lng: number): Promise<GeoLabel | null> {
  const key = geoCacheKey(lat, lng);
  if (memoryCache[key]) return memoryCache[key];

  try {
    const url = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat.toFixed(
      4
    )}&longitude=${lng.toFixed(4)}&localityLanguage=en`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const data = await res.json();

    const locality: string = data.locality?.trim() || '';
    const city: string = data.city?.trim() || '';
    const state: string = data.principalSubdivision?.trim() || '';
    const country: string = data.countryName?.trim() || '';

    const primary = city || locality || state || country;
    if (!primary) return null;

    const regionParts = [
      locality && locality !== primary ? locality : '',
      state && state !== primary ? state : '',
      country && country !== primary ? country : '',
    ].filter(Boolean);

    const label: GeoLabel = {
      name: primary,
      locality: locality || undefined,
      city: city || undefined,
      state: state || undefined,
      country: country || undefined,
      region: regionParts.slice(0, 2).join(', '),
      fetchedAt: new Date().toISOString(),
    };

    memoryCache[key] = label;
    schedulePersist();
    return label;
  } catch {
    return null;
  }
}

/**
 * Resolve unique coordinates in polite small batches, reporting live progress
 * so city names appear rapidly without hammering the endpoint.
 */
export async function batchReverseGeocode(
  coords: Array<{ lat: number; lng: number }>,
  onUpdate: (resolvedKey: string, label: GeoLabel, done: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  // Deduplicate by cache key
  const unique = new Map<string, { lat: number; lng: number }>();
  for (const c of coords) {
    const k = geoCacheKey(c.lat, c.lng);
    if (!unique.has(k)) unique.set(k, c);
  }

  const entries = Array.from(unique.entries());
  const total = entries.length;
  let done = 0;

  // Emit cached hits immediately
  const toFetch: Array<[string, { lat: number; lng: number }]> = [];
  for (const [k, c] of entries) {
    const cached = memoryCache[k];
    if (cached) {
      done += 1;
      onUpdate(k, cached, done, total);
    } else {
      toFetch.push([k, c]);
    }
  }

  // Fetch uncached in small parallel workers (concurrency = 4)
  let cursor = 0;
  const workerCount = Math.min(4, toFetch.length);

  const worker = async () => {
    while (cursor < toFetch.length && !signal?.aborted) {
      const idx = cursor++;
      const [k, c] = toFetch[idx];
      const label = await reverseGeocode(c.lat, c.lng);
      done += 1;
      if (label && !signal?.aborted) {
        onUpdate(k, label, done, total);
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}
