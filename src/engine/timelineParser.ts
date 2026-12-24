import type {
  ImportReport,
  Movement,
  Place,
  SemanticType,
  TravelMode,
  Visit,
} from '../types/travel';
import {
  haversineMeters,
  inferTravelMode,
  parseTimezoneOffsetMinutes,
  stableCoordKey,
} from '../utils/geo';

export interface ParseResult {
  places: Place[];
  visits: Visit[];
  movements: Movement[];
  report: ImportReport;
}

/** Parse strings like "28.6139°, 77.2090°" or "geo:28.6139,77.2090" */
function parseLatLngString(raw?: string): [number, number] | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^geo:/i, '').replace(/°/g, '').trim();
  const parts = cleaned.split(',').map((s) => parseFloat(s.trim()));
  if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n))) return null;
  const [lat, lng] = parts;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return [lat, lng];
}

function mapActivityType(raw?: string): TravelMode {
  if (!raw) return 'UNKNOWN';
  const t = raw.toUpperCase();
  if (t.includes('FLY') || t.includes('PLANE') || t.includes('FLIGHT')) return 'FLIGHT';
  if (t.includes('TRAIN') || t.includes('RAIL') || t.includes('SUBWAY') || t.includes('TRAM'))
    return 'TRAIN';
  if (t.includes('BUS')) return 'BUS';
  if (t.includes('MOTORCYCLE') || t.includes('SCOOTER')) return 'MOTORCYCLE';
  if (t.includes('FERRY') || t.includes('BOAT')) return 'FERRY';
  if (t.includes('CYCL') || t.includes('BIKE')) return 'CYCLING';
  if (t.includes('WALK') || t.includes('RUN') || t.includes('FOOT')) return 'WALK';
  if (t.includes('PASSENGER') || t.includes('VEHICLE') || t.includes('CAR') || t.includes('DRIV'))
    return 'DRIVE';
  return 'UNKNOWN';
}

function mapSemanticType(raw?: string): SemanticType {
  if (!raw) return 'UNKNOWN';
  const t = raw.toUpperCase();
  if (t === 'HOME') return 'HOME';
  if (t === 'WORK') return 'WORK';
  if (t.includes('INFERRED_HOME')) return 'INFERRED_HOME';
  if (t.includes('INFERRED_WORK')) return 'INFERRED_WORK';
  if (t.includes('SEARCHED')) return 'SEARCHED_ADDRESS';
  return 'UNKNOWN';
}

function semanticDisplayName(type: SemanticType, lat: number, lng: number): string {
  switch (type) {
    case 'HOME':
    case 'INFERRED_HOME':
      return 'Home';
    case 'WORK':
    case 'INFERRED_WORK':
      return 'Work';
    default:
      return `${lat.toFixed(3)}°, ${lng.toFixed(3)}°`;
  }
}

class PlaceRegistry {
  private byExternalKey = new Map<string, Place>();

  upsert(input: {
    externalKey: string;
    lat: number;
    lng: number;
    name?: string;
    address?: string;
    semanticType?: SemanticType;
    timestamp: string;
    durationMinutes: number;
  }): Place {
    const existing = this.byExternalKey.get(input.externalKey);
    if (existing) {
      existing.visitCount += 1;
      if (Date.parse(input.timestamp) < Date.parse(existing.firstVisit)) {
        existing.firstVisit = input.timestamp;
      }
      if (Date.parse(input.timestamp) > Date.parse(existing.lastVisit)) {
        existing.lastVisit = input.timestamp;
      }
      existing.totalDurationMinutes += Math.max(0, input.durationMinutes);
      if (input.name && existing.nameSource === 'coordinates') {
        existing.name = input.name;
        existing.nameSource = 'google';
      }
      if (input.address && !existing.address) {
        existing.address = input.address;
      }
      return existing;
    }

    let nameSource: Place['nameSource'] = 'coordinates';
    let name = semanticDisplayName(input.semanticType ?? 'UNKNOWN', input.lat, input.lng);
    if (input.name) {
      name = input.name;
      nameSource = 'google';
    } else if (
      input.semanticType === 'HOME' ||
      input.semanticType === 'INFERRED_HOME' ||
      input.semanticType === 'WORK' ||
      input.semanticType === 'INFERRED_WORK'
    ) {
      nameSource = 'semantic';
    }

    const place: Place = {
      id: `p_${this.byExternalKey.size + 1}`,
      externalKey: input.externalKey,
      name,
      nameSource,
      address: input.address,
      lat: input.lat,
      lng: input.lng,
      semanticType: input.semanticType,
      visitCount: 1,
      firstVisit: input.timestamp,
      lastVisit: input.timestamp,
      totalDurationMinutes: Math.max(0, input.durationMinutes),
    };
    this.byExternalKey.set(input.externalKey, place);
    return place;
  }

  findNearest(lat: number, lng: number, radiusMeters = 350): Place | undefined {
    let best: Place | undefined;
    let bestDist = radiusMeters;
    for (const p of this.byExternalKey.values()) {
      const d = haversineMeters(lat, lng, p.lat, p.lng);
      if (d <= bestDist) {
        bestDist = d;
        best = p;
      }
    }
    return best;
  }

  all(): Place[] {
    return Array.from(this.byExternalKey.values());
  }
}

interface RawFix {
  lat: number;
  lng: number;
  ms: number;
  iso: string;
  tzOffsetMinutes: number;
}

/** Binary-search slice of timestamped GPS breadcrumbs inside [startMs, endMs] */
function sliceBreadcrumbs(
  sorted: RawFix[],
  startMs: number,
  endMs: number,
  maxPoints = 180
): [number, number][] {
  if (sorted.length === 0) return [];
  // Binary search lower bound
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].ms < startMs) lo = mid + 1;
    else hi = mid;
  }

  const out: RawFix[] = [];
  for (let i = lo; i < sorted.length; i++) {
    const f = sorted[i];
    if (f.ms > endMs) break;
    // Drop obvious GPS spikes (> 1800 km/h from previous point)
    if (out.length > 0) {
      const prev = out[out.length - 1];
      const dtH = (f.ms - prev.ms) / 3_600_000;
      const distKm = haversineMeters(prev.lat, prev.lng, f.lat, f.lng) / 1000;
      if (dtH > 0 && distKm / dtH > 1800 && distKm > 25) continue;
      // Skip near-identical duplicate pings (< 25m)
      if (distKm < 0.025) continue;
    }
    out.push(f);
  }

  // Uniform downsample if very dense while preserving exact start & end
  if (out.length > maxPoints) {
    const sampled: [number, number][] = [];
    const step = (out.length - 1) / (maxPoints - 1);
    for (let i = 0; i < maxPoints; i++) {
      const p = out[Math.round(i * step)];
      sampled.push([p.lng, p.lat]);
    }
    return sampled;
  }

  return out.map((f) => [f.lng, f.lat]);
}

/** Calculate polyline total length in meters */
function polylineLengthMeters(coords: [number, number][]): number {
  let sum = 0;
  for (let i = 1; i < coords.length; i++) {
    sum += haversineMeters(coords[i - 1][1], coords[i - 1][0], coords[i][1], coords[i][0]);
  }
  return sum;
}

/** Dwell-time stay-point clustering for rawSignals-only or Records.json exports */
function extractFromRawFixes(
  fixes: RawFix[],
  source: string,
  registry: PlaceRegistry,
  visits: Visit[],
  movements: Movement[],
  stayRadiusMeters = 250,
  minStayMinutes = 15
): void {
  const sorted = [...fixes].sort((a, b) => a.ms - b.ms);
  if (sorted.length === 0) return;

  let i = 0;
  let lastVisit: { visit: Visit; place: Place; endIdx: number } | null = null;

  while (i < sorted.length) {
    let j = i + 1;
    while (j < sorted.length) {
      const dist = haversineMeters(sorted[i].lat, sorted[i].lng, sorted[j].lat, sorted[j].lng);
      if (dist > stayRadiusMeters) break;
      j++;
    }

    const durationMin = (sorted[j - 1].ms - sorted[i].ms) / 60_000;
    if (durationMin >= minStayMinutes || (i === 0 && j === sorted.length)) {
      const slice = sorted.slice(i, j);
      const lat = slice.reduce((s, f) => s + f.lat, 0) / slice.length;
      const lng = slice.reduce((s, f) => s + f.lng, 0) / slice.length;
      const extKey = stableCoordKey(lat, lng, 3);
      const arrivalIso = sorted[i].iso;
      const departureIso = sorted[j - 1].iso;
      const tz = sorted[i].tzOffsetMinutes;

      const place = registry.upsert({
        externalKey: extKey,
        lat,
        lng,
        timestamp: arrivalIso,
        durationMinutes: durationMin,
      });

      const visit: Visit = {
        id: `v_${visits.length + 1}`,
        placeId: place.id,
        arrivalTime: arrivalIso,
        departureTime: departureIso,
        tzOffsetMinutes: tz,
        durationMinutes: Math.max(0, Math.round(durationMin)),
        source,
      };
      visits.push(visit);

      if (lastVisit && lastVisit.place.id !== place.id) {
        const moveDur = Math.max(
          1,
          Math.round((Date.parse(arrivalIso) - Date.parse(lastVisit.visit.departureTime)) / 60_000)
        );
        // Attach the ACTUAL GPS breadcrumbs recorded between the two stays!
        const between = sorted.slice(lastVisit.endIdx, i + 1);
        const routeGeometry: [number, number][] = [
          [lastVisit.place.lng, lastVisit.place.lat],
          ...sliceBreadcrumbs(between, sorted[lastVisit.endIdx].ms, sorted[i].ms, 180),
          [place.lng, place.lat],
        ];
        const dist = Math.max(
          haversineMeters(lastVisit.place.lat, lastVisit.place.lng, place.lat, place.lng),
          polylineLengthMeters(routeGeometry)
        );
        if (dist > 150) {
          movements.push({
            id: `m_${movements.length + 1}`,
            originPlaceId: lastVisit.place.id,
            destinationPlaceId: place.id,
            originLat: lastVisit.place.lat,
            originLng: lastVisit.place.lng,
            destLat: place.lat,
            destLng: place.lng,
            departureTime: lastVisit.visit.departureTime,
            arrivalTime: arrivalIso,
            tzOffsetMinutes: lastVisit.visit.tzOffsetMinutes,
            durationMinutes: moveDur,
            distanceMeters: Math.round(dist),
            distanceEstimated: routeGeometry.length <= 2,
            travelMode: inferTravelMode(dist, moveDur),
            routeGeometry: routeGeometry.length >= 2 ? routeGeometry : undefined,
            source,
          });
        }
      }

      lastVisit = { visit, place, endIdx: j - 1 };
      i = j;
    } else {
      i++;
    }
  }
}

/**
 * Parses Google Maps Timeline JSON exports across all known schemas AND
 * extracts REAL GPS breadcrumb traces (`timelinePath`, `rawSignals`, `waypointPath`, `simplifiedRawPath`)
 * so routes follow the actual highways, railways, and roads you travelled!
 */
export function parseGoogleTimelineJSON(rawJson: unknown, filename = 'Timeline.json'): ParseResult {
  const warnings: string[] = [];
  const registry = new PlaceRegistry();
  const visits: Visit[] = [];
  const movements: Movement[] = [];
  const tzSet = new Set<number>();
  let rawSamplesCount = 0;
  let rejectedCount = 0;
  let format: ImportReport['format'] = 'unknown';

  const data = rawJson as Record<string, any>;
  if (!data || typeof data !== 'object') {
    throw new Error('Invalid JSON: expected an object at root.');
  }

  // ---- FORMAT 1: Modern semanticSegments (+ real timelinePath & rawSignals traces!) ----
  if (Array.isArray(data.semanticSegments) && data.semanticSegments.length > 0) {
    format = 'semantic_segments';

    // PASS 1: Harvest ALL actual GPS breadcrumbs from timelinePath & rawSignals
    const breadcrumbs: RawFix[] = [];
    for (const seg of data.semanticSegments) {
      if (Array.isArray(seg.timelinePath)) {
        for (const tp of seg.timelinePath) {
          const coords = parseLatLngString(tp?.point);
          const iso: string | undefined = tp?.time;
          if (!coords || !iso) continue;
          const ms = Date.parse(iso);
          if (Number.isNaN(ms)) continue;
          breadcrumbs.push({
            lat: coords[0],
            lng: coords[1],
            ms,
            iso,
            tzOffsetMinutes: parseTimezoneOffsetMinutes(iso),
          });
        }
      }
    }
    if (Array.isArray(data.rawSignals)) {
      for (const sig of data.rawSignals) {
        const pos = sig?.position;
        const coords = parseLatLngString(pos?.LatLng ?? pos?.latLng);
        const iso: string | undefined = pos?.timestamp;
        if (!coords || !iso) continue;
        const ms = Date.parse(iso);
        if (Number.isNaN(ms)) continue;
        breadcrumbs.push({
          lat: coords[0],
          lng: coords[1],
          ms,
          iso,
          tzOffsetMinutes: parseTimezoneOffsetMinutes(iso),
        });
      }
    }
    breadcrumbs.sort((a, b) => a.ms - b.ms);
    rawSamplesCount = breadcrumbs.length;

    // PASS 2: Parse visits & activities and attach real GPS traces!
    for (const seg of data.semanticSegments) {
      try {
        const startTime: string = seg.startTime;
        const endTime: string = seg.endTime ?? seg.startTime;
        if (!startTime) {
          rejectedCount++;
          continue;
        }
        const tz =
          typeof seg.startTimeTimezoneUtcOffsetMinutes === 'number'
            ? seg.startTimeTimezoneUtcOffsetMinutes
            : parseTimezoneOffsetMinutes(startTime);
        tzSet.add(tz);

        const durationMinutes = Math.max(
          0,
          Math.round((Date.parse(endTime) - Date.parse(startTime)) / 60_000)
        );

        if (seg.visit) {
          const cand = seg.visit.topCandidate ?? {};
          const coords = parseLatLngString(cand.placeLocation?.latLng);
          if (!coords) {
            rejectedCount++;
            continue;
          }
          const [lat, lng] = coords;
          const semanticType = mapSemanticType(cand.semanticType);
          const externalKey = cand.placeId ? `gid:${cand.placeId}` : stableCoordKey(lat, lng, 3);

          const place = registry.upsert({
            externalKey,
            lat,
            lng,
            semanticType,
            timestamp: startTime,
            durationMinutes,
          });

          visits.push({
            id: `v_${visits.length + 1}`,
            placeId: place.id,
            arrivalTime: startTime,
            departureTime: endTime,
            tzOffsetMinutes: tz,
            durationMinutes,
            confidence: typeof seg.visit.probability === 'number' ? seg.visit.probability : undefined,
            source: 'semantic_segments',
          });
        } else if (seg.activity) {
          const act = seg.activity;
          const sCoords = parseLatLngString(act.start?.latLng);
          const eCoords = parseLatLngString(act.end?.latLng);
          if (!sCoords || !eCoords) {
            rejectedCount++;
            continue;
          }
          const originPlace =
            registry.findNearest(sCoords[0], sCoords[1], 350) ??
            registry.upsert({
              externalKey: stableCoordKey(sCoords[0], sCoords[1], 3),
              lat: sCoords[0],
              lng: sCoords[1],
              timestamp: startTime,
              durationMinutes: 0,
            });
          const destPlace =
            registry.findNearest(eCoords[0], eCoords[1], 350) ??
            registry.upsert({
              externalKey: stableCoordKey(eCoords[0], eCoords[1], 3),
              lat: eCoords[0],
              lng: eCoords[1],
              timestamp: endTime,
              durationMinutes: 0,
            });

          // Attach REAL GPS road/rail trace points recorded during this activity window!
          const startMs = Date.parse(startTime) - 4 * 60_000;
          const endMs = Date.parse(endTime) + 4 * 60_000;
          const traced = sliceBreadcrumbs(breadcrumbs, startMs, endMs, 180);
          const routeGeometry: [number, number][] | undefined =
            traced.length >= 1
              ? [[sCoords[1], sCoords[0]], ...traced, [eCoords[1], eCoords[0]]]
              : undefined;

          const rawDist =
            typeof act.distanceMeters === 'number' && act.distanceMeters > 0
              ? act.distanceMeters
              : null;
          const dist =
            rawDist ??
            (routeGeometry ? polylineLengthMeters(routeGeometry) : 0) ??
            haversineMeters(sCoords[0], sCoords[1], eCoords[0], eCoords[1]);
          const safeDist =
            dist > 0 ? dist : haversineMeters(sCoords[0], sCoords[1], eCoords[0], eCoords[1]);
          const mappedMode = mapActivityType(act.topCandidate?.type);

          movements.push({
            id: `m_${movements.length + 1}`,
            originPlaceId: originPlace.id,
            destinationPlaceId: destPlace.id,
            originLat: sCoords[0],
            originLng: sCoords[1],
            destLat: eCoords[0],
            destLng: eCoords[1],
            departureTime: startTime,
            arrivalTime: endTime,
            tzOffsetMinutes: tz,
            durationMinutes: Math.max(1, durationMinutes),
            distanceMeters: Math.round(safeDist),
            distanceEstimated: rawDist === null && !routeGeometry,
            travelMode:
              mappedMode === 'UNKNOWN' ? inferTravelMode(safeDist, durationMinutes) : mappedMode,
            routeGeometry,
            confidence:
              typeof act.topCandidate?.probability === 'number'
                ? act.topCandidate.probability
                : undefined,
            source: routeGeometry ? 'semantic_segments+path' : 'semantic_segments',
          });
        }
      } catch {
        rejectedCount++;
      }
    }

    // Fallback: if no activity segments exist, connect consecutive visits using real breadcrumbs between them
    if (movements.length === 0 && visits.length > 1) {
      const placeById = new Map(registry.all().map((p) => [p.id, p]));
      for (let k = 1; k < visits.length; k++) {
        const prev = visits[k - 1];
        const curr = visits[k];
        const op = placeById.get(prev.placeId);
        const dp = placeById.get(curr.placeId);
        if (!op || !dp || op.id === dp.id) continue;
        const traced = sliceBreadcrumbs(
          breadcrumbs,
          Date.parse(prev.departureTime) - 4 * 60_000,
          Date.parse(curr.arrivalTime) + 4 * 60_000,
          180
        );
        const routeGeometry: [number, number][] | undefined =
          traced.length >= 1
            ? [[op.lng, op.lat], ...traced, [dp.lng, dp.lat]]
            : undefined;
        const dist = routeGeometry
          ? Math.max(
              polylineLengthMeters(routeGeometry),
              haversineMeters(op.lat, op.lng, dp.lat, dp.lng)
            )
          : haversineMeters(op.lat, op.lng, dp.lat, dp.lng);
        const dur = Math.max(
          1,
          Math.round((Date.parse(curr.arrivalTime) - Date.parse(prev.departureTime)) / 60_000)
        );
        movements.push({
          id: `m_${movements.length + 1}`,
          originPlaceId: op.id,
          destinationPlaceId: dp.id,
          originLat: op.lat,
          originLng: op.lng,
          destLat: dp.lat,
          destLng: dp.lng,
          departureTime: prev.departureTime,
          arrivalTime: curr.arrivalTime,
          tzOffsetMinutes: prev.tzOffsetMinutes,
          durationMinutes: dur,
          distanceMeters: Math.round(dist),
          distanceEstimated: !routeGeometry,
          travelMode: inferTravelMode(dist, dur),
          routeGeometry,
          source: routeGeometry ? 'visits+path' : 'inferred_from_visits',
        });
      }
    }

    const withTraces = movements.filter((m) => (m.routeGeometry?.length ?? 0) > 2).length;
    if (withTraces > 0) {
      warnings.push(`Attached real GPS road/route traces to ${withTraces} of ${movements.length} legs.`);
    }
  }

  // ---- FORMAT 2: rawSignals only ----
  else if (Array.isArray(data.rawSignals) && data.rawSignals.length > 0) {
    format = 'raw_signals_only';
    warnings.push(
      'Detected rawSignals-only export. Stay points & real GPS paths inferred automatically.'
    );
    const fixes: RawFix[] = [];
    for (const sig of data.rawSignals) {
      const pos = sig.position;
      const coords = parseLatLngString(pos?.LatLng ?? pos?.latLng);
      const iso: string | undefined = pos?.timestamp;
      if (!coords || !iso) {
        rejectedCount++;
        continue;
      }
      const ms = Date.parse(iso);
      if (Number.isNaN(ms)) {
        rejectedCount++;
        continue;
      }
      const tz = parseTimezoneOffsetMinutes(iso);
      tzSet.add(tz);
      fixes.push({ lat: coords[0], lng: coords[1], ms, iso, tzOffsetMinutes: tz });
    }
    rawSamplesCount = fixes.length;
    extractFromRawFixes(fixes, 'raw_signals', registry, visits, movements);
  }

  // ---- FORMAT 3: Legacy Takeout timelineObjects ----
  else if (Array.isArray(data.timelineObjects) && data.timelineObjects.length > 0) {
    format = 'takeout_semantic';
    for (const obj of data.timelineObjects) {
      try {
        if (obj.placeVisit) {
          const pv = obj.placeVisit;
          const loc = pv.location ?? {};
          const lat = typeof loc.latitudeE7 === 'number' ? loc.latitudeE7 / 1e7 : null;
          const lng = typeof loc.longitudeE7 === 'number' ? loc.longitudeE7 / 1e7 : null;
          const startTime: string | undefined = pv.duration?.startTimestamp;
          const endTime: string | undefined = pv.duration?.endTimestamp ?? startTime;
          if (lat === null || lng === null || !startTime || !endTime) {
            rejectedCount++;
            continue;
          }
          const tz = parseTimezoneOffsetMinutes(startTime);
          tzSet.add(tz);
          const durationMinutes = Math.max(
            0,
            Math.round((Date.parse(endTime) - Date.parse(startTime)) / 60_000)
          );
          const externalKey = loc.placeId ? `gid:${loc.placeId}` : stableCoordKey(lat, lng, 3);
          const place = registry.upsert({
            externalKey,
            lat,
            lng,
            name: loc.name,
            address: loc.address,
            semanticType: mapSemanticType(loc.semanticType),
            timestamp: startTime,
            durationMinutes,
          });
          visits.push({
            id: `v_${visits.length + 1}`,
            placeId: place.id,
            arrivalTime: startTime,
            departureTime: endTime,
            tzOffsetMinutes: tz,
            durationMinutes,
            source: 'takeout_semantic',
          });
        } else if (obj.activitySegment) {
          const as = obj.activitySegment;
          const sLat = as.startLocation?.latitudeE7 / 1e7;
          const sLng = as.startLocation?.longitudeE7 / 1e7;
          const eLat = as.endLocation?.latitudeE7 / 1e7;
          const eLng = as.endLocation?.longitudeE7 / 1e7;
          const startTime: string | undefined = as.duration?.startTimestamp;
          const endTime: string | undefined = as.duration?.endTimestamp ?? startTime;
          if (!Number.isFinite(sLat) || !Number.isFinite(eLat) || !startTime || !endTime) {
            rejectedCount++;
            continue;
          }
          const tz = parseTimezoneOffsetMinutes(startTime);
          tzSet.add(tz);
          const durationMinutes = Math.max(
            1,
            Math.round((Date.parse(endTime) - Date.parse(startTime)) / 60_000)
          );
          const originPlace =
            registry.findNearest(sLat, sLng, 350) ??
            registry.upsert({
              externalKey: stableCoordKey(sLat, sLng, 3),
              lat: sLat,
              lng: sLng,
              timestamp: startTime,
              durationMinutes: 0,
            });
          const destPlace =
            registry.findNearest(eLat, eLng, 350) ??
            registry.upsert({
              externalKey: stableCoordKey(eLat, eLng, 3),
              lat: eLat,
              lng: eLng,
              timestamp: endTime,
              durationMinutes: 0,
            });

          // Extract REAL path from simplifiedRawPath OR waypointPath!
          let routeGeometry: [number, number][] | undefined;
          if (Array.isArray(as.simplifiedRawPath?.points) && as.simplifiedRawPath.points.length >= 2) {
            routeGeometry = as.simplifiedRawPath.points
              .filter((w: any) => Number.isFinite(w.latE7) && Number.isFinite(w.lngE7))
              .map((w: any) => [w.lngE7 / 1e7, w.latE7 / 1e7] as [number, number]);
          } else if (Array.isArray(as.waypointPath?.waypoints) && as.waypointPath.waypoints.length >= 2) {
            routeGeometry = as.waypointPath.waypoints
              .filter((w: any) => Number.isFinite(w.latE7) && Number.isFinite(w.lngE7))
              .map((w: any) => [w.lngE7 / 1e7, w.latE7 / 1e7] as [number, number]);
          }

          const rawDist = typeof as.distance === 'number' && as.distance > 0 ? as.distance : null;
          const dist = rawDist ?? haversineMeters(sLat, sLng, eLat, eLng);

          movements.push({
            id: `m_${movements.length + 1}`,
            originPlaceId: originPlace.id,
            destinationPlaceId: destPlace.id,
            originLat: sLat,
            originLng: sLng,
            destLat: eLat,
            destLng: eLng,
            departureTime: startTime,
            arrivalTime: endTime,
            tzOffsetMinutes: tz,
            durationMinutes,
            distanceMeters: Math.round(dist),
            distanceEstimated: rawDist === null,
            travelMode: mapActivityType(as.activityType),
            routeGeometry: routeGeometry && routeGeometry.length >= 2 ? routeGeometry : undefined,
            source: 'takeout_semantic',
          });
        }
      } catch {
        rejectedCount++;
      }
    }
  }

  // ---- FORMAT 4: Legacy Takeout Records.json ----
  else if (Array.isArray(data.locations) && data.locations.length > 0) {
    format = 'takeout_records';
    const fixes: RawFix[] = [];
    for (const loc of data.locations) {
      if (typeof loc.latitudeE7 !== 'number' || typeof loc.longitudeE7 !== 'number') {
        rejectedCount++;
        continue;
      }
      const iso: string =
        loc.timestamp ?? (loc.timestampMs ? new Date(Number(loc.timestampMs)).toISOString() : '');
      if (!iso) {
        rejectedCount++;
        continue;
      }
      const ms = Date.parse(iso);
      if (Number.isNaN(ms)) {
        rejectedCount++;
        continue;
      }
      const tz = parseTimezoneOffsetMinutes(iso);
      tzSet.add(tz);
      fixes.push({
        lat: loc.latitudeE7 / 1e7,
        lng: loc.longitudeE7 / 1e7,
        ms,
        iso,
        tzOffsetMinutes: tz,
      });
    }
    rawSamplesCount = fixes.length;
    extractFromRawFixes(fixes, 'takeout_records', registry, visits, movements);
  } else {
    throw new Error(
      'Unrecognized Timeline format. Expected semanticSegments, rawSignals, timelineObjects, or locations.'
    );
  }

  visits.sort((a, b) => Date.parse(a.arrivalTime) - Date.parse(b.arrivalTime));
  movements.sort((a, b) => Date.parse(a.departureTime) - Date.parse(b.departureTime));

  const allDates = [
    ...visits.map((v) => v.arrivalTime),
    ...movements.map((m) => m.departureTime),
  ].sort();

  const report: ImportReport = {
    id: `imp_${Date.now()}`,
    filename,
    format,
    importedAt: new Date().toISOString(),
    rawSamplesCount,
    visitsCount: visits.length,
    movementsCount: movements.length,
    placesCount: registry.all().length,
    rejectedCount,
    warnings,
    tzOffsetsFound: Array.from(tzSet).sort((a, b) => a - b),
    dateRange:
      allDates.length > 0 ? { start: allDates[0], end: allDates[allDates.length - 1] } : undefined,
  };

  return {
    places: registry.all(),
    visits,
    movements,
    report,
  };
}
