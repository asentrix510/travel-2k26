import type { TravelMode } from '../types/travel';

const EARTH_RADIUS_M = 6371000;

export function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Generate a smooth curved arc between two [lng, lat] coordinates for cinematic routes */
export function buildRouteArc(
  origin: [number, number],
  dest: [number, number],
  segments = 48,
  curvature = 0.16
): [number, number][] {
  const [lng1, lat1] = origin;
  const [lng2, lat2] = dest;
  const dx = lng2 - lng1;
  const dy = lat2 - lat1;
  const dist = Math.hypot(dx, dy);

  if (dist < 0.002) {
    return [origin, dest];
  }

  // Control point perpendicular to the line
  const mx = (lng1 + lng2) / 2;
  const my = (lat1 + lat2) / 2;
  const curveScale = Math.min(curvature * dist, 12);
  const nx = -dy / dist;
  const ny = dx / dist;
  // Bias arc slightly north/up for natural cartographic feel
  const sign = ny >= 0 ? 1 : -1;
  const cx = mx + nx * curveScale * sign;
  const cy = my + ny * curveScale * sign;

  const points: [number, number][] = [];
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const inv = 1 - t;
    const lng = inv * inv * lng1 + 2 * inv * t * cx + t * t * lng2;
    const lat = inv * inv * lat1 + 2 * inv * t * cy + t * t * lat2;
    points.push([lng, lat]);
  }
  return points;
}

/** Slice a polyline to progress t in [0, 1] and return the sliced path + current head position */
export function slicePolyline(
  coords: [number, number][],
  t: number
): { path: [number, number][]; head: [number, number] } {
  if (coords.length === 0) return { path: [], head: [0, 0] };
  if (coords.length === 1 || t <= 0) return { path: [coords[0]], head: coords[0] };
  if (t >= 1) return { path: coords, head: coords[coords.length - 1] };

  const exactIdx = t * (coords.length - 1);
  const idx = Math.floor(exactIdx);
  const frac = exactIdx - idx;

  const a = coords[idx];
  const b = coords[Math.min(idx + 1, coords.length - 1)];
  const head: [number, number] = [
    a[0] + (b[0] - a[0]) * frac,
    a[1] + (b[1] - a[1]) * frac,
  ];

  const path = coords.slice(0, idx + 1);
  path.push(head);
  return { path, head };
}

export function formatDistance(meters: number, estimated = false): string {
  const prefix = estimated ? '~' : '';
  if (meters < 1000) {
    return `${prefix}${Math.round(meters)} m`;
  }
  const km = meters / 1000;
  if (km < 10) return `${prefix}${km.toFixed(1)} km`;
  return `${prefix}${Math.round(km).toLocaleString()} km`;
}

export function formatDuration(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '—';
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h < 24) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH > 0 ? `${d}d ${remH}h` : `${d}d`;
}

/** Extract timezone offset in minutes from an ISO timestamp string like 2026-02-12T08:30:00.000+05:30 */
export function parseTimezoneOffsetMinutes(iso: string): number {
  if (!iso) return 0;
  if (iso.endsWith('Z') || iso.endsWith('z')) return 0;
  const match = iso.match(/([+-])(\d{2}):?(\d{2})$/);
  if (!match) return 0;
  const sign = match[1] === '-' ? -1 : 1;
  const hh = parseInt(match[2], 10);
  const mm = parseInt(match[3], 10);
  return sign * (hh * 60 + mm);
}

/** Return YYYY-MM-DD in the record's original local timezone offset */
export function toLocalDateKey(iso: string, tzOffsetMinutes = 0): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso.slice(0, 10);
  const shifted = new Date(ms + tzOffsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatLocalTime(iso: string, tzOffsetMinutes = 0): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '—';
  const shifted = new Date(ms + tzOffsetMinutes * 60_000);
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatLocalDate(
  iso: string,
  tzOffsetMinutes = 0,
  opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }
): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const shifted = new Date(ms + tzOffsetMinutes * 60_000);
  return shifted.toLocaleDateString('en-US', { ...opts, timeZone: 'UTC' });
}

export function formatTzLabel(offsetMinutes: number): string {
  if (offsetMinutes === 0) return 'UTC';
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `UTC${sign}${hh}:${mm}`;
}

export function inferTravelMode(distanceMeters: number, durationMinutes: number): TravelMode {
  if (durationMinutes <= 0) return 'UNKNOWN';
  const kmh = (distanceMeters / 1000) / (durationMinutes / 60);
  if (kmh > 250) return 'FLIGHT';
  if (kmh > 85) return 'TRAIN';
  if (kmh > 18) return 'DRIVE';
  if (kmh > 8) return 'CYCLING';
  return 'WALK';
}

export function travelModeColor(mode: TravelMode): string {
  switch (mode) {
    case 'FLIGHT':
      return '#f59e0b'; // warm amber gold
    case 'TRAIN':
      return '#38bdf8'; // glacier sky
    case 'DRIVE':
      return '#e2e8f0'; // crisp editorial silver-white
    case 'BUS':
      return '#fbbf24'; // soft gold
    case 'MOTORCYCLE':
      return '#fb7185'; // coral
    case 'FERRY':
      return '#2dd4bf'; // teal
    case 'CYCLING':
      return '#34d399'; // emerald
    case 'WALK':
      return '#94a3b8'; // muted slate
    default:
      return '#38bdf8';
  }
}

export function travelModeLabel(mode: TravelMode): string {
  switch (mode) {
    case 'FLIGHT':
      return 'Flight';
    case 'TRAIN':
      return 'Train';
    case 'DRIVE':
      return 'Drive';
    case 'BUS':
      return 'Bus';
    case 'MOTORCYCLE':
      return 'Motorcycle';
    case 'FERRY':
      return 'Ferry';
    case 'CYCLING':
      return 'Cycling';
    case 'WALK':
      return 'Walk';
    default:
      return 'Transit';
  }
}

export function stableCoordKey(lat: number, lng: number, precision = 3): string {
  return `coord:${lat.toFixed(precision)},${lng.toFixed(precision)}`;
}

export function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

export function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}
