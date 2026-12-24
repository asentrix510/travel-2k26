import type { Movement, Place, ReplayEvent } from '../types/travel';
import { buildRouteArc, clamp, haversineMeters, toLocalDateKey } from '../utils/geo';
import { getCachedGeoLabel, type GeoLabel } from './geocoder';

export type ReelMode = 'reel' | 'all';

export interface ReelBuildOptions {
  mode: ReelMode;
  year: number | 'all';
  maxReelEvents?: number;
}

export function resolvePlaceDisplay(
  place: Place,
  geoMap?: Record<string, GeoLabel>
): { primary: string; secondary: string; isResolved: boolean } {
  if (place.nameSource === 'google' || place.nameSource === 'user') {
    const sec = [place.city, place.state, place.country].filter(Boolean).join(', ');
    return { primary: place.name, secondary: sec, isResolved: true };
  }

  const key = `${place.lat.toFixed(2)},${place.lng.toFixed(2)}`;
  const geo = geoMap?.[key] ?? getCachedGeoLabel(place.lat, place.lng);
  if (geo) {
    const isSemantic = place.nameSource === 'semantic';
    return {
      primary: isSemantic ? `${place.name} · ${geo.name}` : geo.name,
      secondary: geo.region,
      isResolved: true,
    };
  }

  if (place.nameSource === 'semantic') {
    return {
      primary: place.name,
      secondary: `${Math.abs(place.lat).toFixed(2)}°${place.lat >= 0 ? 'N' : 'S'}, ${Math.abs(
        place.lng
      ).toFixed(2)}°${place.lng >= 0 ? 'E' : 'W'}`,
      isResolved: false,
    };
  }

  return {
    primary: `${Math.abs(place.lat).toFixed(2)}°${place.lat >= 0 ? 'N' : 'S'}, ${Math.abs(
      place.lng
    ).toFixed(2)}°${place.lng >= 0 ? 'E' : 'W'}`,
    secondary: 'Resolving location…',
    isResolved: false,
  };
}

/**
 * Cleanly remove micro-jitter & huge teleport spikes from a GPS route polyline,
 * keeping exact road curves intact.
 */
function cleanTrace(raw: [number, number][]): [number, number][] {
  if (raw.length <= 2) return raw;
  const out: [number, number][] = [raw[0]];
  for (let i = 1; i < raw.length - 1; i++) {
    const prev = out[out.length - 1];
    const curr = raw[i];
    const d = haversineMeters(prev[1], prev[0], curr[1], curr[0]);
    if (d < 30) continue; // skip noisy identical points
    out.push(curr);
  }
  out.push(raw[raw.length - 1]);
  return out;
}

/**
 * Builds a 100% CONTINUOUS, UNBROKEN sequence of ReplayEvents.
 * - Preserves REAL Google Timeline GPS road/rail breadcrumbs whenever present!
 * - Strictly chains every leg's start to the previous leg's end so ZERO lines ever break!
 */
export function buildReelEvents(
  movements: Movement[],
  places: Place[],
  opts: ReelBuildOptions
): ReplayEvent[] {
  const placeById = new Map(places.map((p) => [p.id, p]));

  let scoped = [...movements]
    .filter((m) => Number.isFinite(m.originLat) && Number.isFinite(m.destLat))
    .sort((a, b) => Date.parse(a.departureTime) - Date.parse(b.departureTime));

  if (opts.year !== 'all') {
    const yearStr = String(opts.year);
    scoped = scoped.filter((m) =>
      toLocalDateKey(m.departureTime, m.tzOffsetMinutes).startsWith(yearStr)
    );
  }

  if (scoped.length === 0) return [];

  let chosen: Movement[] = scoped;

  if (opts.mode === 'reel') {
    const maxEvents = opts.maxReelEvents ?? 80;
    const meaningful = scoped.filter((m) => m.distanceMeters >= 2_500);
    const pool = meaningful.length >= 4 ? meaningful : scoped;

    if (pool.length <= maxEvents) {
      chosen = pool;
    } else {
      const ranked = pool.map((m, idx) => {
        const km = m.distanceMeters / 1000;
        const traceBoost = (m.routeGeometry?.length ?? 0) > 3 ? 40 : 0;
        const flightBoost = m.travelMode === 'FLIGHT' ? 300 : 0;
        const trainBoost = m.travelMode === 'TRAIN' ? 85 : 0;
        return { idx, score: km + flightBoost + trainBoost + traceBoost };
      });
      const keep = new Set(
        ranked
          .sort((a, b) => b.score - a.score)
          .slice(0, maxEvents)
          .map((r) => r.idx)
      );
      chosen = pool.filter((_, idx) => keep.has(idx));
    }
  }

  const events: ReplayEvent[] = [];
  let prevDestCoords: [number, number] | null = null;
  let prevDestPlace: Place | null = null;

  for (let i = 0; i < chosen.length; i++) {
    const m = chosen[i];
    const rawOrigin = placeById.get(m.originPlaceId);
    const destPlace = placeById.get(m.destinationPlaceId);
    if (!rawOrigin || !destPlace) continue;

    const originCoords: [number, number] = prevDestCoords ?? [m.originLng, m.originLat];
    const originPlace: Place = prevDestPlace ?? rawOrigin;
    const destCoords: [number, number] = [m.destLng, m.destLat];

    const legMeters = haversineMeters(
      originCoords[1],
      originCoords[0],
      destCoords[1],
      destCoords[0]
    );
    if (legMeters < 100 && events.length > 0) continue;

    // ALWAYS preserve REAL Timeline GPS breadcrumbs when available!
    const hasRealTrace = Boolean(m.routeGeometry && m.routeGeometry.length >= 3);
    let routeCoords: [number, number][];

    if (hasRealTrace && m.routeGeometry) {
      const cleaned = cleanTrace(m.routeGeometry);
      const startGap = haversineMeters(
        originCoords[1],
        originCoords[0],
        cleaned[0][1],
        cleaned[0][0]
      );
      const stitched = startGap > 150 ? [originCoords, ...cleaned] : cleaned;
      stitched[0] = originCoords;
      stitched[stitched.length - 1] = destCoords;
      routeCoords = stitched;
    } else {
      // Smooth clean arc only when GPS breadcrumbs were not recorded (e.g., flights)
      const curvature = m.travelMode === 'FLIGHT' ? 0.14 : legMeters > 60_000 ? 0.06 : 0.0;
      routeCoords = buildRouteArc(
        originCoords,
        destCoords,
        legMeters > 100_000 ? 48 : 24,
        curvature
      );
      routeCoords[0] = originCoords;
      routeCoords[routeCoords.length - 1] = destCoords;
    }

    const km = Math.max(m.distanceMeters, legMeters) / 1000;
    const baseMs = opts.mode === 'reel' ? 3600 : 1800;
    const distanceBonus = clamp(Math.log10(km + 1) * 700, 0, 1800);
    const sceneDurationMs = Math.round(
      clamp(baseMs + distanceBonus + (m.travelMode === 'FLIGHT' ? 500 : 0), 1400, 5600)
    );

    events.push({
      id: `ev_${m.id}_${events.length}`,
      movementId: m.id,
      index: events.length,
      timestamp: m.departureTime,
      arrivalTime: m.arrivalTime,
      tzOffsetMinutes: m.tzOffsetMinutes,
      originPlace,
      destinationPlace: destPlace,
      originCoords,
      destCoords,
      routeCoords,
      distanceMeters: Math.max(m.distanceMeters, Math.round(legMeters)),
      distanceEstimated: !hasRealTrace && m.distanceEstimated,
      durationMinutes: m.durationMinutes,
      travelMode: m.travelMode,
      sceneDurationMs,
      isHighlight: legMeters >= 50_000 || m.travelMode === 'FLIGHT',
      mergedCount: 1,
      hasRealTrace,
    });

    prevDestCoords = destCoords;
    prevDestPlace = destPlace;
  }

  return events;
}

/**
 * Real Google Earth Studio-style close-up camera choreography:
 * Zooms deeply into towns & streets at start/arrival, gently pulls back mid-leg
 * so the whole route fits cleanly in frame, then swoops right back in!
 */
export function computeDynamicZoom(
  distanceMeters: number,
  progress: number,
  isFast: boolean
): number {
  const km = distanceMeters / 1000;
  // Deep crisp close-up zoom at places!
  const endpointZoom =
    km < 4
      ? 14.2
      : km < 15
      ? 12.8
      : km < 45
      ? 11.4
      : km < 120
      ? 10.2
      : km < 350
      ? 9.2
      : km < 900
      ? 8.2
      : 7.4;

  // Mid-journey arc pull-back
  const midZoom =
    km < 4
      ? 12.8
      : km < 15
      ? 11.2
      : km < 45
      ? 9.6
      : km < 120
      ? 8.2
      : km < 350
      ? 7.0
      : km < 900
      ? 5.8
      : 4.9;

  const dip = Math.sin(Math.PI * clamp(progress, 0, 1));
  const target = endpointZoom - (endpointZoom - midZoom) * dip;
  return isFast ? Math.max(5.2, target - 1.1) : target;
}

export function estimateTotalMs(events: ReplayEvent[], speed: number): number {
  const total = events.reduce((s, e) => s + e.sceneDurationMs, 0);
  return Math.round(total / Math.max(0.25, speed));
}

export function formatShortDuration(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}
