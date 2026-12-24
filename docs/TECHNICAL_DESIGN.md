# Waypoint — Technical Design & Revised PRD Notes

This document incorporates the practical engineering revisions made before scaling from this working prototype to a full PostgreSQL/PostGIS + FastAPI backend and MP4 export pipeline.

## Key Revisions Incorporated

1. **Place names gap & geocoding cache**: Modern Google Maps Timeline exports (`semanticSegments`) include `placeId`, `semanticType` (e.g., `HOME`, `WORK`), and `placeLocation.latLng` — usually **without** names, addresses, or cities. The parser flags coordinate-only places honestly (`nameSource: 'coordinates'`), supports manual renames, and defines a separate `geocodeCache` overlay so reverse-geocoding results are stored once and comply with provider caching terms.
2. **Highlight selection for full-year replays**: At 8 seconds per journey, 1,000 journeys takes over two hours. `src/engine/replayBuilder.ts` introduces three deterministic density modes:
   - `highlights` (~60–90s Reel): skips routine commutes and short local hops, ranks legs by distance + flight/trip significance, and allocates longer screen time to major journeys.
   - `balanced`: keeps inter-city and notable trips.
   - `complete`: plays every recorded movement chronologically.
3. **Multi-format export ingestion**: `src/engine/timelineParser.ts` handles:
   - Modern Android/iOS `semanticSegments`
   - `rawSignals`-only exports (falls back to dwell-time stay-point clustering: 250 m radius, ≥15 min stay)
   - Legacy Takeout `timelineObjects` (`placeVisit` / `activitySegment`)
   - Legacy Takeout `Records.json` (`locations[]`)
4. **Protected user edits & timezone preservation**:
   - Every `Visit`, `Movement`, and `Trip` stores `tzOffsetMinutes` alongside UTC ISO timestamps so daily histories and trips group in the user's local travel time.
   - User edits (`placeNames`, `placeNotes`, `placeCategories`, `mergedPlaces`, `tripNames`, `manualSplits`, `manualMerges`) live in a separate overlay keyed by stable `externalKey` / `stableKey` so re-importing never wipes manual curation.
5. **Replay prototype first, Redis deferred**: The cinematic MapLibre GL JS replay engine runs directly in the browser on real Timeline JSON imports with zero external services required. Redis should only be introduced later for asynchronous large-file imports or video rendering queues.

## Obtaining Your Export on Android

`Settings → Location → Location services → Timeline → Export Timeline data`

## Production PostgreSQL + PostGIS Schema (Next Phase)

```sql
CREATE EXTENSION IF NOT EXISTS postgis;

-- Core imported entities (replaceable on idempotent re-import)
CREATE TABLE places (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  external_key TEXT NOT NULL,            -- e.g. 'gid:ChIJ...' or 'coord:12.971,77.641'
  geom GEOGRAPHY(POINT, 4326) NOT NULL,
  semantic_type TEXT,
  raw_name TEXT,
  UNIQUE (user_id, external_key)
);

CREATE TABLE visits (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  place_id UUID REFERENCES places(id),
  arrival_time TIMESTAMPTZ NOT NULL,
  departure_time TIMESTAMPTZ NOT NULL,
  tz_offset_minutes SMALLINT NOT NULL,   -- original local offset at time of visit
  duration_minutes INT,
  confidence REAL,
  source TEXT NOT NULL
);

CREATE TABLE movements (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  origin_place_id UUID REFERENCES places(id),
  destination_place_id UUID REFERENCES places(id),
  departure_time TIMESTAMPTZ NOT NULL,
  arrival_time TIMESTAMPTZ NOT NULL,
  tz_offset_minutes SMALLINT NOT NULL,
  travel_mode TEXT NOT NULL,
  distance_meters INT,
  distance_estimated BOOLEAN DEFAULT FALSE,
  route_geom GEOGRAPHY(LINESTRING, 4326),
  is_commute BOOLEAN DEFAULT FALSE,
  source TEXT NOT NULL
);

-- Separate protected user edits overlay (NEVER wiped on re-import)
CREATE TABLE place_overrides (
  user_id UUID NOT NULL,
  external_key TEXT NOT NULL,
  custom_name TEXT,
  custom_category TEXT,
  notes TEXT,
  merged_into_key TEXT,
  updated_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (user_id, external_key)
);

CREATE TABLE trip_overrides (
  user_id UUID NOT NULL,
  stable_key TEXT NOT NULL,
  custom_name TEXT,
  updated_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (user_id, stable_key)
);
```

## Offline MP4 Video Export Pipeline (Phase 5)

Use the **Export Storyboard** JSON from the Replay view as the single source of truth feeding a Remotion composition (1080×1920 vertical Reels or 1920×1080 landscape), rendered via FFmpeg to crisp H.264 MP4. This guarantees exact visual parity between interactive replay and exported video.
