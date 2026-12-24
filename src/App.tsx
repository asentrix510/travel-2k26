import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Bike,
  Car,
  ChevronLeft,
  ChevronRight,
  Download,
  Footprints,
  Maximize2,
  Minimize2,
  Navigation,
  Pause,
  Plane,
  Play,
  RotateCcw,
  Ship,
  Smartphone,
  Square,
  TrainFront,
  Upload,
} from 'lucide-react';
import { getMapStyle, type MapTheme } from './engine/mapStyle';
import { batchReverseGeocode, type GeoLabel } from './engine/geocoder';
import { ReelRecorder } from './engine/reelRecorder';
import {
  buildReelEvents,
  computeDynamicZoom,
  estimateTotalMs,
  formatShortDuration,
  resolvePlaceDisplay,
  type ReelMode,
} from './engine/replayBuilder';
import { parseGoogleTimelineJSON, type ParseResult } from './engine/timelineParser';
import type { TravelMode } from './types/travel';
import {
  easeInOutCubic,
  formatDistance,
  formatDuration,
  formatLocalDate,
  formatLocalTime,
  slicePolyline,
  toLocalDateKey,
  travelModeColor,
  travelModeLabel,
} from './utils/geo';

const SPEEDS = [1, 2, 5, 10, 20] as const;

function ModeIcon({ mode, className }: { mode: TravelMode; className?: string }) {
  switch (mode) {
    case 'FLIGHT':
      return <Plane className={className} />;
    case 'TRAIN':
      return <TrainFront className={className} />;
    case 'FERRY':
      return <Ship className={className} />;
    case 'CYCLING':
    case 'MOTORCYCLE':
      return <Bike className={className} />;
    case 'WALK':
      return <Footprints className={className} />;
    case 'DRIVE':
    case 'BUS':
      return <Car className={className} />;
    default:
      return <Navigation className={className} />;
  }
}

/** Exact Stitch layered route rendering: upcoming dashed preview, dark casing, glowing mode color, unbroken ivory core */
function ensureOverlayLayers(map: maplibregl.Map) {
  // Upcoming faint dashed preview
  if (!map.getSource('upcoming')) {
    map.addSource('upcoming', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
  }
  if (!map.getLayer('upcoming-line')) {
    map.addLayer({
      id: 'upcoming-line',
      type: 'line',
      source: 'upcoming',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#F5F5F0',
        'line-width': 2,
        'line-dasharray': [2.5, 3.5],
        'line-opacity': 0.38,
      },
    });
  }

  // Dark casing under completed unbroken ribbon
  if (!map.getSource('ribbon')) {
    map.addSource('ribbon', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
  }
  if (!map.getLayer('ribbon-casing')) {
    map.addLayer({
      id: 'ribbon-casing',
      type: 'line',
      source: 'ribbon',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#06070A',
        'line-width': 10,
        'line-opacity': 0.88,
      },
    });
  }

  // Mode-colored glowing segments
  if (!map.getSource('segments')) {
    map.addSource('segments', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
  }
  if (!map.getLayer('segments-glow')) {
    map.addLayer({
      id: 'segments-glow',
      type: 'line',
      source: 'segments',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 11,
        'line-opacity': 0.34,
        'line-blur': 6,
      },
    });
  }
  if (!map.getLayer('segments-line')) {
    map.addLayer({
      id: 'segments-line',
      type: 'line',
      source: 'segments',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 5,
        'line-opacity': 0.96,
      },
    });
  }

  // Active leg bloom + mode line
  if (!map.getSource('active')) {
    map.addSource('active', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
  }
  if (!map.getLayer('active-bloom')) {
    map.addLayer({
      id: 'active-bloom',
      type: 'line',
      source: 'active',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 13,
        'line-opacity': 0.48,
        'line-blur': 7,
      },
    });
  }
  if (!map.getLayer('active-color')) {
    map.addLayer({
      id: 'active-color',
      type: 'line',
      source: 'active',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 5.2,
      },
    });
  }

  // Continuous unbroken ivory white core (on top of everything!)
  if (!map.getLayer('ribbon-core')) {
    map.addLayer({
      id: 'ribbon-core',
      type: 'line',
      source: 'ribbon',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#F5F5F0',
        'line-width': 2.2,
        'line-opacity': 0.98,
      },
    });
  }

  // Origin & destination coordinate dots
  if (!map.getSource('dots')) {
    map.addSource('dots', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
  }
  if (!map.getLayer('dots-circle')) {
    map.addLayer({
      id: 'dots-circle',
      type: 'circle',
      source: 'dots',
      paint: {
        'circle-color': ['get', 'fill'],
        'circle-radius': ['get', 'radius'],
        'circle-stroke-color': '#06070A',
        'circle-stroke-width': 2,
      },
    });
  }
}

export const App: React.FC = () => {
  const rootRef = useRef<HTMLDivElement>(null);
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const mapReadyRef = useRef(false);
  const beaconMarkerRef = useRef<maplibregl.Marker | null>(null);
  const beaconElRef = useRef<HTMLDivElement | null>(null);
  const destLabelMarkerRef = useRef<maplibregl.Marker | null>(null);
  const destLabelTextRef = useRef<HTMLSpanElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const geoAbortRef = useRef<AbortController | null>(null);
  const recorderRef = useRef<ReelRecorder | null>(null);
  const finaleHoldRef = useRef<number | null>(null);

  // Detect small mobile viewport so layout & export adapt automatically
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );
  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Imported data (100% local in browser)
  const [data, setData] = useState<ParseResult | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [isParsing, setIsParsing] = useState(false);
  const [isRecording, setIsRecording] = useState(false);

  // Live reverse-geocoded place labels (cached in localStorage)
  const [geoLabels, setGeoLabels] = useState<Record<string, GeoLabel>>({});
  const [geoStatus, setGeoStatus] = useState<{ done: number; total: number } | null>(null);

  // Controls
  const [mapTheme, setMapTheme] = useState<MapTheme>('satellite');
  const [cameraMode, setCameraMode] = useState<'follow' | 'wide'>('follow');
  const [selectedYear, setSelectedYear] = useState<number | 'all'>('all');
  const [reelMode, setReelMode] = useState<ReelMode>('reel');
  const [speed, setSpeed] = useState<number>(5);
  const [igReelMode, setIgReelMode] = useState(false); // 9:16 Instagram Reel frame
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Compact layout applies both on mobile devices AND inside the 9:16 Instagram Reel frame
  const isCompact = isMobile || igReelMode;

  // Playback state
  const [status, setStatus] = useState<'idle' | 'playing' | 'paused' | 'completed'>('idle');
  const [sceneIndex, setSceneIndex] = useState(0);
  const [sceneProgress, setSceneProgress] = useState(0);

  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef(0);
  const indexRef = useRef(0);
  const progressRef = useRef(0);
  const lastHudUpdateRef = useRef(0);
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const cameraModeRef = useRef(cameraMode);
  cameraModeRef.current = cameraMode;
  const geoLabelsRef = useRef(geoLabels);
  geoLabelsRef.current = geoLabels;

  // Available years
  const years = useMemo(() => {
    if (!data) return [];
    const set = new Set<number>();
    for (const m of data.movements) {
      const y = Number(toLocalDateKey(m.departureTime, m.tzOffsetMinutes).slice(0, 4));
      if (Number.isFinite(y) && y > 1990 && y < 2100) set.add(y);
    }
    return Array.from(set).sort((a, b) => b - a);
  }, [data]);

  // Continuous, unbroken event chain with real GPS breadcrumbs
  const events = useMemo(() => {
    if (!data) return [];
    return buildReelEvents(data.movements, data.places, {
      mode: reelMode,
      year: selectedYear,
    });
  }, [data, reelMode, selectedYear]);

  const cumulativeDistances = useMemo(() => {
    const arr: number[] = [];
    let sum = 0;
    for (const ev of events) {
      sum += ev.distanceMeters;
      arr.push(sum);
    }
    return arr;
  }, [events]);

  // Resolve real city/state/country names in background
  useEffect(() => {
    if (events.length === 0) return;
    geoAbortRef.current?.abort();
    const ac = new AbortController();
    geoAbortRef.current = ac;

    const coords: Array<{ lat: number; lng: number }> = [];
    for (const ev of events) {
      if (ev.originPlace.nameSource !== 'google' && ev.originPlace.nameSource !== 'user') {
        coords.push({ lat: ev.originCoords[1], lng: ev.originCoords[0] });
      }
      if (ev.destinationPlace.nameSource !== 'google' && ev.destinationPlace.nameSource !== 'user') {
        coords.push({ lat: ev.destCoords[1], lng: ev.destCoords[0] });
      }
    }
    if (coords.length === 0) {
      setGeoStatus(null);
      return;
    }

    setGeoStatus({ done: 0, total: coords.length });
    batchReverseGeocode(
      coords,
      (key, label, done, total) => {
        setGeoLabels((prev) => (prev[key] ? prev : { ...prev, [key]: label }));
        setGeoStatus(done >= total ? null : { done, total });
      },
      ac.signal
    ).catch(() => setGeoStatus(null));

    return () => ac.abort();
  }, [events]);

  const stats = useMemo(() => {
    let totalDist = 0;
    let tracedCount = 0;
    const monthCounts = new Map<string, number>();
    const cityCounts = new Map<string, number>();

    for (const ev of events) {
      totalDist += ev.distanceMeters;
      if (ev.hasRealTrace) tracedCount += 1;
      const month = formatLocalDate(ev.timestamp, ev.tzOffsetMinutes, { month: 'long' });
      monthCounts.set(month, (monthCounts.get(month) ?? 0) + 1);
      const disp = resolvePlaceDisplay(ev.destinationPlace, geoLabels);
      if (disp.isResolved) {
        cityCounts.set(disp.primary, (cityCounts.get(disp.primary) ?? 0) + 1);
      }
    }

    let topMonth = '—';
    let topCount = 0;
    for (const [m, c] of monthCounts.entries()) {
      if (c > topCount) {
        topMonth = m;
        topCount = c;
      }
    }

    const topCities = Array.from(cityCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name]) => name);

    return {
      cities: cityCounts.size,
      legs: events.length,
      tracedCount,
      totalDist,
      topMonth,
      topCities,
    };
  }, [events, geoLabels]);

  const activeEvent = events[sceneIndex] ?? null;
  const estMs = useMemo(() => estimateTotalMs(events, speed), [events, speed]);
  const liveOdometer = useMemo(() => {
    if (events.length === 0 || !activeEvent) return 0;
    const prev = sceneIndex > 0 ? cumulativeDistances[sceneIndex - 1] : 0;
    return prev + activeEvent.distanceMeters * Math.min(1, sceneProgress);
  }, [events.length, activeEvent, sceneIndex, sceneProgress, cumulativeDistances]);

  const originDisplay = useMemo(
    () => (activeEvent ? resolvePlaceDisplay(activeEvent.originPlace, geoLabels) : null),
    [activeEvent, geoLabels]
  );
  const destDisplay = useMemo(
    () => (activeEvent ? resolvePlaceDisplay(activeEvent.destinationPlace, geoLabels) : null),
    [activeEvent, geoLabels]
  );

  // Render exact Stitch route layers + pulsing beacon + floating destination tag
  const renderMapFrame = useCallback(
    (idx: number, rawT: number, dtMs = 16, snapCamera = false) => {
      const map = mapRef.current;
      if (!map || !mapReadyRef.current || events.length === 0) return;

      const clampedIdx = Math.max(0, Math.min(idx, events.length - 1));
      const ev = events[clampedIdx];
      const modeColor = travelModeColor(ev.travelMode);

      const drawT = easeInOutCubic(Math.min(1, Math.max(0, rawT / 0.92)));
      const { path: activePath, head } = slicePolyline(ev.routeCoords, drawT);

      // Compute remaining portion of current route for faint dashed preview
      const startRem = Math.floor(drawT * (ev.routeCoords.length - 1));
      const upcomingCoords: [number, number][] = [head, ...ev.routeCoords.slice(startRem + 1)];

      const upcomingSrc = map.getSource('upcoming') as maplibregl.GeoJSONSource | undefined;
      upcomingSrc?.setData({
        type: 'FeatureCollection',
        features:
          upcomingCoords.length >= 2
            ? [
                {
                  type: 'Feature',
                  geometry: { type: 'LineString', coordinates: upcomingCoords },
                  properties: {},
                },
              ]
            : [],
      });

      // ONE continuous unbroken LineString from start -> current head
      const continuousCoords: [number, number][] = [];
      for (let k = 0; k < clampedIdx; k++) {
        const rc = events[k].routeCoords;
        for (let j = k === 0 ? 0 : 1; j < rc.length; j++) continuousCoords.push(rc[j]);
      }
      if (activePath.length > 0) {
        for (let j = continuousCoords.length > 0 ? 1 : 0; j < activePath.length; j++) {
          continuousCoords.push(activePath[j]);
        }
      }

      const ribbonSrc = map.getSource('ribbon') as maplibregl.GeoJSONSource | undefined;
      ribbonSrc?.setData({
        type: 'FeatureCollection',
        features:
          continuousCoords.length >= 2
            ? [
                {
                  type: 'Feature',
                  geometry: { type: 'LineString', coordinates: continuousCoords },
                  properties: {},
                },
              ]
            : [],
      });

      const segSrc = map.getSource('segments') as maplibregl.GeoJSONSource | undefined;
      segSrc?.setData({
        type: 'FeatureCollection',
        features: events.slice(0, clampedIdx).map((e) => ({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: e.routeCoords },
          properties: { color: travelModeColor(e.travelMode) },
        })),
      });

      const activeSrc = map.getSource('active') as maplibregl.GeoJSONSource | undefined;
      activeSrc?.setData({
        type: 'FeatureCollection',
        features:
          activePath.length >= 2
            ? [
                {
                  type: 'Feature',
                  geometry: { type: 'LineString', coordinates: activePath },
                  properties: { color: modeColor },
                },
              ]
            : [],
      });

      const dotsSrc = map.getSource('dots') as maplibregl.GeoJSONSource | undefined;
      dotsSrc?.setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: ev.originCoords },
            properties: { fill: '#F5F5F0', radius: 4 },
          },
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: ev.destCoords },
            properties: { fill: '#F59E0B', radius: 4.5 },
          },
        ],
      });

      // Exact Stitch pulsing HTML beacon
      if (beaconMarkerRef.current && beaconElRef.current) {
        beaconElRef.current.style.setProperty('--beacon-color', modeColor);
        beaconMarkerRef.current.setLngLat(head);
      }

      // Floating destination pill tag (● Puri)
      if (destLabelMarkerRef.current && destLabelTextRef.current) {
        const lbl = resolvePlaceDisplay(ev.destinationPlace, geoLabelsRef.current);
        destLabelTextRef.current.textContent = lbl.primary;
        destLabelMarkerRef.current.setLngLat(ev.destCoords);
      }

      // Smooth frame-rate-independent close-up camera
      if (cameraModeRef.current === 'follow') {
        const isFast = speedRef.current >= 10;
        const targetZoom = computeDynamicZoom(ev.distanceMeters, drawT, isFast);
        const targetPitch = mapTheme === 'satellite' ? (isFast ? 24 : 40) : isFast ? 18 : 30;

        if (snapCamera) {
          map.easeTo({
            center: head,
            zoom: targetZoom,
            pitch: targetPitch,
            duration: 620,
          });
        } else {
          const dtSec = Math.min(0.064, dtMs / 1000);
          const alphaPos = 1 - Math.exp(-(isFast ? 6.5 : 4.8) * dtSec);
          const alphaZoom = 1 - Math.exp(-(isFast ? 3.5 : 3.0) * dtSec);
          const cur = map.getCenter();
          map.jumpTo({
            center: [
              cur.lng + (head[0] - cur.lng) * alphaPos,
              cur.lat + (head[1] - cur.lat) * alphaPos,
            ],
            zoom: map.getZoom() + (targetZoom - map.getZoom()) * alphaZoom,
            pitch: map.getPitch() + (targetPitch - map.getPitch()) * alphaZoom,
          });
        }
      }
    },
    [events, mapTheme]
  );

  const fitAllEvents = useCallback((evs: typeof events, padding = 88, duration = 1200) => {
    const map = mapRef.current;
    if (!map || !mapReadyRef.current || evs.length === 0) return;
    const bounds = new maplibregl.LngLatBounds();
    for (const ev of evs) {
      bounds.extend(ev.originCoords);
      bounds.extend(ev.destCoords);
    }
    map.fitBounds(bounds, { padding, duration, maxZoom: 12, pitch: 22 });
  }, []);

  // Init MapLibre once
  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: mapContainerRef.current,
      style: getMapStyle('satellite'),
      center: [78.96, 21.5],
      zoom: 4.5,
      pitch: 32,
      maxZoom: 18,
      attributionControl: { compact: true },
      canvasContextAttributes: { preserveDrawingBuffer: true },
    });

    // Exact Stitch 4-layer pulsing beacon marker
    const beaconEl = document.createElement('div');
    beaconEl.className = 'travel-beacon';
    beaconEl.innerHTML =
      '<div class="travel-beacon-ring"></div><div class="travel-beacon-halo"></div><div class="travel-beacon-border"></div><div class="travel-beacon-core"></div>';
    beaconElRef.current = beaconEl;
    const beaconMarker = new maplibregl.Marker({ element: beaconEl, anchor: 'center' }).setLngLat([
      78.96, 21.5,
    ]);
    beaconMarkerRef.current = beaconMarker;

    // Exact Stitch floating destination pill tag
    const labelEl = document.createElement('div');
    labelEl.className = 'dest-pin-tag';
    const dot = document.createElement('span');
    dot.className = 'dest-pin-dot';
    const text = document.createElement('span');
    labelEl.appendChild(dot);
    labelEl.appendChild(text);
    destLabelTextRef.current = text;
    const labelMarker = new maplibregl.Marker({ element: labelEl, anchor: 'bottom' }).setLngLat([
      78.96, 21.5,
    ]);
    destLabelMarkerRef.current = labelMarker;

    map.on('load', () => {
      mapReadyRef.current = true;
      ensureOverlayLayers(map);
    });

    mapRef.current = map;
    return () => {
      mapReadyRef.current = false;
      beaconMarker.remove();
      labelMarker.remove();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Show/hide markers
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (data && events.length > 0 && status !== 'completed') {
      beaconMarkerRef.current?.addTo(map);
      destLabelMarkerRef.current?.addTo(map);
    } else {
      beaconMarkerRef.current?.remove();
      destLabelMarkerRef.current?.remove();
    }
  }, [data, events.length, status]);

  // Switch map theme cleanly
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReadyRef.current) return;
    map.setStyle(getMapStyle(mapTheme));
    map.once('styledata', () => {
      const waitLoad = () => {
        if (map.isStyleLoaded()) {
          ensureOverlayLayers(map);
          if (events.length > 0) {
            renderMapFrame(indexRef.current, progressRef.current, 16, false);
          }
        } else {
          window.setTimeout(waitLoad, 80);
        }
      };
      waitLoad();
    });
  }, [mapTheme]);

  // Resize map smoothly on 9:16 toggle / fullscreen / orientation change
  useEffect(() => {
    const t = window.setTimeout(() => mapRef.current?.resize(), 340);
    return () => window.clearTimeout(t);
  }, [igReelMode, isFullscreen, isMobile]);

  useEffect(() => {
    if (cameraMode === 'wide' && events.length > 0) {
      fitAllEvents(events, 85, 950);
    } else if (cameraMode === 'follow' && events.length > 0) {
      renderMapFrame(indexRef.current, progressRef.current, 16, true);
    }
  }, [cameraMode]);

  // Auto-play on import / year / mode change
  useEffect(() => {
    if (!data || events.length === 0) return;
    indexRef.current = 0;
    progressRef.current = 0;
    setSceneIndex(0);
    setSceneProgress(0);
    setStatus('playing');
    if (mapReadyRef.current) {
      mapRef.current?.flyTo({
        center: events[0].originCoords,
        zoom: computeDynamicZoom(events[0].distanceMeters, 0, speedRef.current >= 10),
        pitch: mapTheme === 'satellite' ? 38 : 30,
        duration: 850,
      });
    }
  }, [data, selectedYear, reelMode, events.length]);

  const stopRecording = useCallback(async () => {
    if (finaleHoldRef.current) {
      cancelAnimationFrame(finaleHoldRef.current);
      finaleHoldRef.current = null;
    }
    const rec = recorderRef.current;
    if (!rec || !rec.isRecording) return;
    const tag = selectedYear === 'all' ? 'all-time' : String(selectedYear);
    const exportVertical = igReelMode || (isMobile && window.innerHeight > window.innerWidth);
    await rec.stopAndDownload(`waypoint-reel-${tag}-${exportVertical ? '9x16' : '16x9'}`);
    recorderRef.current = null;
    setIsRecording(false);
  }, [selectedYear, igReelMode, isMobile]);

  // 60fps animation loop with multi-scene frame stepping up to 20×
  useEffect(() => {
    if (status !== 'playing' || events.length === 0) {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      return;
    }

    lastFrameRef.current = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(64, now - lastFrameRef.current);
      lastFrameRef.current = now;

      let budgetMs = dt * speedRef.current;
      let idx = indexRef.current;
      let prog = progressRef.current;

      while (budgetMs > 0 && idx < events.length) {
        const dur = events[idx].sceneDurationMs;
        const rem = (1 - prog) * dur;
        if (budgetMs >= rem) {
          budgetMs -= rem;
          if (idx + 1 >= events.length) {
            idx = events.length - 1;
            prog = 1;
            indexRef.current = idx;
            progressRef.current = prog;
            setSceneIndex(idx);
            setSceneProgress(prog);
            renderMapFrame(idx, prog, dt);
            setStatus('completed');
            return;
          }
          idx += 1;
          prog = 0;
        } else {
          prog += budgetMs / dur;
          budgetMs = 0;
        }
      }

      indexRef.current = idx;
      progressRef.current = prog;
      renderMapFrame(idx, prog, dt);

      if (recorderRef.current?.isRecording && mapRef.current) {
        const recEv = events[idx];
        const orig = resolvePlaceDisplay(recEv.originPlace, geoLabelsRef.current);
        const dest = resolvePlaceDisplay(recEv.destinationPlace, geoLabelsRef.current);
        const prevDist = idx > 0 ? cumulativeDistances[idx - 1] : 0;
        const curOdo = prevDist + recEv.distanceMeters * Math.min(1, prog);
        recorderRef.current.drawFrame(mapRef.current.getCanvas(), {
          yearLabel: selectedYear === 'all' ? 'All Time' : String(selectedYear),
          dateIso: recEv.timestamp,
          tzOffsetMinutes: recEv.tzOffsetMinutes,
          originName: orig.primary,
          destName: dest.primary,
          destRegion: dest.secondary,
          travelMode: recEv.travelMode,
          legDistanceMeters: recEv.distanceMeters,
          legEstimated: recEv.distanceEstimated,
          totalDistanceMeters: curOdo,
          progress: (idx + prog) / Math.max(1, events.length),
          sceneIndex: idx,
          totalScenes: events.length,
          hasRealTrace: recEv.hasRealTrace,
        });
      }

      if (now - lastHudUpdateRef.current > (speedRef.current >= 10 ? 55 : 32)) {
        lastHudUpdateRef.current = now;
        setSceneIndex(idx);
        setSceneProgress(prog);
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [status, events, renderMapFrame, cumulativeDistances, selectedYear]);

  // Finale zoom-out showing complete unbroken glowing web
  useEffect(() => {
    if (status === 'completed' && events.length > 0 && mapRef.current && mapReadyRef.current) {
      const continuousCoords: [number, number][] = [];
      for (let k = 0; k < events.length; k++) {
        const rc = events[k].routeCoords;
        for (let j = k === 0 ? 0 : 1; j < rc.length; j++) continuousCoords.push(rc[j]);
      }
      const ribbonSrc = mapRef.current.getSource('ribbon') as maplibregl.GeoJSONSource | undefined;
      ribbonSrc?.setData({
        type: 'FeatureCollection',
        features:
          continuousCoords.length >= 2
            ? [
                {
                  type: 'Feature',
                  geometry: { type: 'LineString', coordinates: continuousCoords },
                  properties: {},
                },
              ]
            : [],
      });
      const upcomingSrc = mapRef.current.getSource('upcoming') as maplibregl.GeoJSONSource | undefined;
      upcomingSrc?.setData({ type: 'FeatureCollection', features: [] });
      const activeSrc = mapRef.current.getSource('active') as maplibregl.GeoJSONSource | undefined;
      activeSrc?.setData({ type: 'FeatureCollection', features: [] });
      fitAllEvents(events, isCompact ? 55 : 95, 1600);

      if (recorderRef.current?.isRecording) {
        const startedAt = performance.now();
        const holdTick = () => {
          if (!recorderRef.current?.isRecording || !mapRef.current) return;
          recorderRef.current.drawFrame(mapRef.current.getCanvas(), {
            yearLabel: selectedYear === 'all' ? 'All Time' : String(selectedYear),
            dateIso: events[events.length - 1].timestamp,
            tzOffsetMinutes: events[events.length - 1].tzOffsetMinutes,
            originName: '',
            destName: '',
            destRegion: '',
            travelMode: 'FLIGHT',
            legDistanceMeters: 0,
            legEstimated: false,
            totalDistanceMeters: stats.totalDist,
            progress: 1,
            sceneIndex: events.length - 1,
            totalScenes: events.length,
            isFinale: true,
            topCities: stats.topCities,
            topMonth: stats.topMonth,
          });
          if (performance.now() - startedAt < 2200) {
            finaleHoldRef.current = requestAnimationFrame(holdTick);
          } else {
            stopRecording();
          }
        };
        finaleHoldRef.current = requestAnimationFrame(holdTick);
      }
    }
  }, [status, events, fitAllEvents, isCompact, selectedYear, stats, stopRecording]);

  const startReelDownload = useCallback(() => {
    if (events.length === 0) return;
    if (recorderRef.current?.isRecording) {
      stopRecording();
      return;
    }
    try {
      const exportVertical = igReelMode || (isMobile && window.innerHeight > window.innerWidth);
      const width = exportVertical ? 1080 : 1920;
      const height = exportVertical ? 1920 : 1080;
      const rec = new ReelRecorder(width, height);
      rec.start(30);
      recorderRef.current = rec;
      setIsRecording(true);
      indexRef.current = 0;
      progressRef.current = 0;
      setSceneIndex(0);
      setSceneProgress(0);
      setStatus('playing');
      renderMapFrame(0, 0, 16, true);
    } catch (err) {
      setImportError(
        err instanceof Error ? err.message : 'Video recording is not supported in this browser.'
      );
      setIsRecording(false);
    }
  }, [events.length, igReelMode, isMobile, stopRecording, renderMapFrame]);

  const handleFile = async (file: File) => {
    setImportError(null);
    setIsParsing(true);
    try {
      const text = await file.text();
      const json = JSON.parse(text);
      const parsed = parseGoogleTimelineJSON(json, file.name);
      if (parsed.movements.length === 0) {
        throw new Error(
          'No travel movements found. Please select a Google Maps Timeline JSON export.'
        );
      }
      if (parsed.movements.length > 300) setSpeed(10);
      else if (parsed.movements.length > 80) setSpeed(5);
      else setSpeed(2);
      setSelectedYear('all');
      setReelMode('reel');
      setData(parsed);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Unable to parse JSON file.');
    } finally {
      setIsParsing(false);
    }
  };

  const jumpTo = (nextIdx: number) => {
    const clamped = Math.max(0, Math.min(nextIdx, events.length - 1));
    indexRef.current = clamped;
    progressRef.current = 0;
    setSceneIndex(clamped);
    setSceneProgress(0);
    if (status === 'completed') setStatus('paused');
    renderMapFrame(clamped, 0, 16, true);
  };

  const togglePlayPause = () => {
    if (events.length === 0) return;
    if (status === 'completed') {
      jumpTo(0);
      setStatus('playing');
      return;
    }
    setStatus((s) => (s === 'playing' ? 'paused' : 'playing'));
  };

  const restart = () => {
    if (events.length === 0) return;
    indexRef.current = 0;
    progressRef.current = 0;
    setSceneIndex(0);
    setSceneProgress(0);
    setStatus('playing');
    renderMapFrame(0, 0, 16, true);
  };

  const toggleFullscreen = async () => {
    if (!rootRef.current) return;
    if (!document.fullscreenElement) {
      await rootRef.current.requestFullscreen().catch(() => {});
      setIsFullscreen(true);
    } else {
      await document.exitFullscreen().catch(() => {});
      setIsFullscreen(false);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!data) return;
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlayPause();
      } else if (e.code === 'ArrowRight') {
        jumpTo(indexRef.current + 1);
      } else if (e.code === 'ArrowLeft') {
        jumpTo(indexRef.current - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [data, events.length, status]);

  const progressPct =
    events.length > 0 ? ((sceneIndex + sceneProgress) / events.length) * 100 : 0;

  return (
    <div
      ref={rootRef}
      className="relative flex h-[100dvh] w-screen items-center justify-center overflow-hidden bg-surface text-on-surface"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        const f = e.dataTransfer.files?.[0];
        if (f) handleFile(f);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleFile(f);
          e.target.value = '';
        }}
      />

      {/* Fullscreen desktop/mobile OR 9:16 Instagram Reel phone frame */}
      <div
        className={`relative overflow-hidden transition-all duration-300 ${
          igReelMode && !isMobile
            ? 'aspect-[9/16] h-[94dvh] max-w-[96vw] rounded-[34px] border border-white/15 shadow-[0_32px_100px_rgba(0,0,0,0.9)]'
            : 'h-full w-full'
        }`}
      >
        {/* LIVE SATELLITE / STREET / DARK MAP */}
        <div ref={mapContainerRef} className="absolute inset-0 h-full w-full" />

        {/* Subtle Stitch radial vignette */}
        <div className="map-vignette pointer-events-none absolute inset-0" />

        {/* Drag overlay */}
        <AnimatePresence>
          {isDragging && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center border-2 border-dashed border-primary bg-surface/75 backdrop-blur-md"
            >
              <div className="font-display text-2xl font-bold text-on-surface">
                Drop Timeline.json
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ================= STATE 1: IMPORT LANDING ================= */}
        <AnimatePresence>
          {!data && (
            <motion.div
              key="landing"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 z-30 flex items-center justify-center bg-surface/45 p-5 backdrop-blur-[3px]"
            >
              <div className="glass-surface w-full max-w-[430px] rounded-[32px] p-7 sm:p-9">
                <div className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.18em] text-primary">
                  <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                  Waypoint
                </div>

                <h1 className="font-display mt-3 text-[34px] font-bold leading-[1.05] text-on-surface sm:text-[42px]">
                  Every mile, remembered.
                </h1>

                <p className="mt-3 text-[14px] leading-relaxed text-on-surface-variant">
                  Drop your Google Maps <span className="text-on-surface">Timeline.json</span> to
                  replay your real satellite routes as a high-speed film or{' '}
                  <span className="text-on-surface">9:16 Instagram Reel</span>.
                </p>

                <button
                  disabled={isParsing}
                  onClick={() => fileInputRef.current?.click()}
                  className="mt-7 flex w-full items-center justify-center gap-2.5 rounded-full bg-ivory px-6 py-3.5 text-[14px] font-semibold text-on-ivory transition hover:opacity-90 active:scale-[0.99] disabled:opacity-60"
                >
                  <Upload className="h-4 w-4 stroke-[2.2]" />
                  {isParsing ? 'Extracting GPS traces…' : 'Import Timeline.json'}
                </button>

                <p className="mt-2.5 text-center text-[12px] text-on-surface-variant">
                  or drag &amp; drop anywhere
                </p>

                {importError && (
                  <div className="mt-4 rounded-2xl border border-tertiary/35 bg-tertiary/10 px-4 py-2.5 text-[12px] text-tertiary">
                    {importError}
                  </div>
                )}

                <div className="mt-6 border-t border-on-surface/10 pt-5 text-[12px] text-on-surface-variant">
                  <div className="flex items-start gap-2.5">
                    <Smartphone className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                    <span>
                      <strong className="font-medium text-on-surface">Android:</strong> Settings →
                      Location → Location services → Timeline → Export Timeline data
                    </span>
                  </div>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ================= STATE 2: ACTIVE STITCH REEL UI ================= */}
        {data && (
          <>
            {/* TOP BAR (exact Stitch floating pill clusters, scrollable on mobile/9:16) */}
            <header
              className={`safe-top pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 ${
                isCompact ? 'px-3 pt-3' : 'px-6 pt-6'
              }`}
            >
              <div className="pointer-events-auto no-scrollbar flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
                {/* Map style segmented pill */}
                <div className="glass-surface inline-flex shrink-0 items-center rounded-full p-1">
                  {(['satellite', 'street', 'dark'] as MapTheme[]).map((t) => {
                    const active = mapTheme === t;
                    return (
                      <button
                        key={t}
                        onClick={() => setMapTheme(t)}
                        className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition sm:px-3 sm:text-[12px] ${
                          active
                            ? 'bg-ivory text-on-ivory'
                            : 'text-on-surface-variant hover:text-on-surface'
                        }`}
                      >
                        {t === 'satellite' ? 'Sat' : t === 'street' ? 'Map' : 'Dark'}
                      </button>
                    );
                  })}
                </div>

                {/* Year filter pill */}
                {years.length > 1 && (
                  <div className="glass-surface inline-flex shrink-0 items-center rounded-full p-1">
                    <button
                      onClick={() => setSelectedYear('all')}
                      className={`rounded-full px-2.5 py-1 font-mono-tech text-[11px] transition sm:px-3 sm:text-[12px] ${
                        selectedYear === 'all'
                          ? 'border border-on-surface/15 bg-surface-container-high text-on-surface'
                          : 'text-on-surface-variant hover:text-on-surface'
                      }`}
                    >
                      All
                    </button>
                    {years.slice(0, 4).map((y) => (
                      <button
                        key={y}
                        onClick={() => setSelectedYear(y)}
                        className={`rounded-full px-2.5 py-1 font-mono-tech text-[11px] transition sm:px-3 sm:text-[12px] ${
                          selectedYear === y
                            ? 'border border-on-surface/15 bg-surface-container-high text-on-surface'
                            : 'text-on-surface-variant hover:text-on-surface'
                        }`}
                      >
                        {y}
                      </button>
                    ))}
                  </div>
                )}

                {/* Density pill */}
                <div className="glass-surface inline-flex shrink-0 items-center rounded-full p-1">
                  <button
                    onClick={() => setReelMode('reel')}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition sm:px-3 sm:text-[12px] ${
                      reelMode === 'reel'
                        ? 'bg-ivory text-on-ivory'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    Reel
                  </button>
                  <button
                    onClick={() => setReelMode('all')}
                    className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition sm:px-3 sm:text-[12px] ${
                      reelMode === 'all'
                        ? 'bg-ivory text-on-ivory'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    All
                  </button>
                </div>

                {/* Camera follow chip */}
                <button
                  onClick={() => setCameraMode((m) => (m === 'follow' ? 'wide' : 'follow'))}
                  className="glass-surface inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] font-medium text-on-surface transition hover:bg-surface-container-high sm:text-[12px]"
                  title="Toggle camera Follow / Wide"
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      cameraMode === 'follow' ? 'bg-primary' : 'bg-on-surface-variant'
                    }`}
                  />
                  <span>{cameraMode === 'follow' ? 'Follow' : 'Wide'}</span>
                </button>
              </div>

              {/* Right actions */}
              <div className="pointer-events-auto flex shrink-0 items-center gap-1.5">
                {!isMobile && (
                  <button
                    onClick={() => setIgReelMode((v) => !v)}
                    className={`glass-surface inline-flex h-9 w-9 items-center justify-center rounded-full transition ${
                      igReelMode
                        ? 'text-primary ring-1 ring-primary/50'
                        : 'text-on-surface hover:bg-surface-container-high'
                    }`}
                    title="Toggle 9:16 Instagram Reel frame (1080×1920)"
                  >
                    <Smartphone className="h-4 w-4" />
                  </button>
                )}

                <button
                  onClick={startReelDownload}
                  className={`inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full px-3.5 text-[12px] font-semibold transition sm:px-5 sm:text-[13px] ${
                    isRecording
                      ? 'bg-tertiary text-on-tertiary'
                      : 'bg-primary text-on-primary hover:opacity-90'
                  }`}
                  title={
                    isRecording
                      ? 'Stop and save video'
                      : `Download ${igReelMode || isMobile ? '9:16 Instagram Reel' : '16:9 HD Reel'}`
                  }
                >
                  {isRecording ? (
                    <>
                      <Square className="h-2.5 w-2.5 fill-current" />
                      <span>REC {Math.round(progressPct)}%</span>
                    </>
                  ) : (
                    <>
                      <Download className="h-3.5 w-3.5 stroke-[2.3] sm:hidden" />
                      <span className="hidden sm:inline">Download Reel</span>
                    </>
                  )}
                </button>

                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="glass-surface inline-flex h-9 w-9 items-center justify-center rounded-full text-on-surface-variant transition hover:text-on-surface"
                  title="Import another Timeline.json"
                >
                  <Upload className="h-4 w-4" />
                </button>

                {!isMobile && (
                  <button
                    onClick={toggleFullscreen}
                    className="glass-surface inline-flex h-9 w-9 items-center justify-center rounded-full text-on-surface-variant transition hover:text-on-surface"
                    title="Toggle fullscreen"
                  >
                    {isFullscreen ? (
                      <Minimize2 className="h-4 w-4" />
                    ) : (
                      <Maximize2 className="h-4 w-4" />
                    )}
                  </button>
                )}
              </div>
            </header>

            {/* ================= JOURNEY CARD (exact Stitch spec, responsive for mobile & 9:16) ================= */}
            {status !== 'completed' && activeEvent && originDisplay && destDisplay && (
              <article
                className={`glass-surface pointer-events-none absolute z-20 flex flex-col rounded-[22px] ${
                  isCompact
                    ? 'inset-x-3 bottom-[114px] gap-2.5 p-4'
                    : 'bottom-24 left-6 w-[360px] gap-3 p-6'
                }`}
              >
                <header className="flex items-center justify-between gap-2">
                  <span className="font-mono-tech text-[11px] font-medium uppercase tracking-[0.02em] text-primary sm:text-[12px]">
                    {formatLocalDate(activeEvent.timestamp, activeEvent.tzOffsetMinutes, {
                      day: '2-digit',
                      month: 'short',
                      year: 'numeric',
                    })}{' '}
                    · {formatLocalTime(activeEvent.timestamp, activeEvent.tzOffsetMinutes)}
                  </span>
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-on-secondary sm:text-[11px]"
                    style={{ backgroundColor: travelModeColor(activeEvent.travelMode) }}
                  >
                    <ModeIcon mode={activeEvent.travelMode} className="h-3 w-3" />
                    <span>{travelModeLabel(activeEvent.travelMode)}</span>
                  </span>
                </header>

                <div className="flex flex-col gap-0.5">
                  <h2
                    className={`font-display truncate font-bold text-on-surface ${
                      isCompact ? 'text-[26px] leading-[30px]' : 'text-[34px] leading-[38px]'
                    }`}
                  >
                    {destDisplay.primary}
                  </h2>
                  {destDisplay.secondary && (
                    <p className="truncate text-[13px] text-on-surface-variant">
                      {destDisplay.secondary}
                    </p>
                  )}
                </div>

                <div className="h-px w-full bg-on-surface/10" role="separator" />

                <footer className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[13px] text-on-surface-variant">
                      from {originDisplay.primary}
                    </span>
                    <span className="shrink-0 font-mono-tech text-[15px] font-bold text-on-surface sm:text-[16px]">
                      {formatDistance(activeEvent.distanceMeters, activeEvent.distanceEstimated)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-tech text-[12px] font-medium text-primary">
                      Total {formatDistance(liveOdometer, true)}
                    </span>
                    <span className="inline-flex items-center gap-1.5 font-mono-tech text-[12px] text-on-surface-variant">
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          activeEvent.hasRealTrace ? 'bg-success' : 'bg-on-surface-variant/60'
                        }`}
                      />
                      <span>
                        {activeEvent.hasRealTrace ? 'GPS · ' : ''}
                        {formatDuration(activeEvent.durationMinutes)}
                      </span>
                    </span>
                  </div>
                </footer>

                {geoStatus && (
                  <div className="flex items-center gap-1.5 font-mono-tech text-[10px] text-on-surface-variant">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary" />
                    Naming places {geoStatus.done}/{geoStatus.total}
                  </div>
                )}
              </article>
            )}

            {/* ================= STATE 3: WRAPPED FINALE RECAP ================= */}
            <AnimatePresence>
              {status === 'completed' && (
                <motion.div
                  key="finale"
                  initial={{ opacity: 0, y: 20 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  className={`pointer-events-auto absolute z-20 mx-auto ${
                    isCompact
                      ? 'inset-x-3 bottom-[114px]'
                      : 'inset-x-4 bottom-24 max-w-[440px]'
                  }`}
                >
                  <div className="glass-surface rounded-[28px] p-6 sm:p-7">
                    <div className="flex items-center justify-between text-[11px] font-medium uppercase tracking-[0.18em]">
                      <span className="text-primary">
                        {selectedYear === 'all' ? 'All Time' : selectedYear} Recap
                      </span>
                      <span className="font-mono-tech text-on-surface-variant">
                        {stats.legs} legs · {stats.tracedCount} GPS
                      </span>
                    </div>

                    <div
                      className={`font-display mt-3 font-bold text-on-surface ${
                        isCompact ? 'text-[36px] leading-[40px]' : 'text-[52px] leading-[56px]'
                      }`}
                    >
                      {formatDistance(stats.totalDist, true)}
                    </div>

                    <p className="mt-1.5 text-[13px] text-on-surface-variant">
                      {stats.cities > 0 ? `${stats.cities} cities · ` : ''}Peak month:{' '}
                      <span className="text-on-surface">{stats.topMonth}</span>
                    </p>

                    {stats.topCities.length > 0 && (
                      <div className="mt-4 flex flex-wrap gap-1.5">
                        {stats.topCities.map((city) => (
                          <span
                            key={city}
                            className="rounded-full border border-on-surface/12 bg-surface-container-high px-2.5 py-1 text-[12px] font-medium text-on-surface"
                          >
                            {city}
                          </span>
                        ))}
                      </div>
                    )}

                    <div className="mt-6 flex gap-2.5">
                      <button
                        onClick={restart}
                        className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-on-surface/15 bg-surface-container-high py-2.5 text-[13px] font-semibold text-on-surface transition hover:bg-on-surface/15"
                      >
                        <RotateCcw className="h-3.5 w-3.5" /> Replay
                      </button>
                      <button
                        onClick={startReelDownload}
                        className="flex flex-1 items-center justify-center gap-1.5 rounded-full bg-primary py-2.5 text-[13px] font-semibold text-on-primary transition hover:opacity-90"
                      >
                        <Download className="h-3.5 w-3.5" /> Download Reel
                      </button>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* ================= TRANSPORT DOCK (responsive single-row desktop / compact 2-row mobile & 9:16) ================= */}
            <nav
              aria-label="Playback transport controls"
              className={`safe-bottom pointer-events-auto absolute z-20 left-1/2 -translate-x-1/2 ${
                isCompact ? 'bottom-3 w-[calc(100%-24px)]' : 'bottom-6 w-[calc(100%-48px)] max-w-[760px]'
              }`}
            >
              <div
                className={`glass-surface flex ${
                  isCompact
                    ? 'flex-col gap-2 rounded-[22px] px-3 py-2.5'
                    : 'items-center justify-between gap-4 rounded-full px-3 py-2'
                }`}
              >
                {/* Row 1 on compact: controls + scrubber */}
                <div className="flex w-full min-w-0 flex-1 items-center gap-2 sm:gap-3">
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      onClick={restart}
                      aria-label="Restart"
                      className="inline-flex h-8 w-8 items-center justify-center rounded-full text-on-surface-variant transition hover:text-on-surface"
                    >
                      <RotateCcw className="h-4 w-4" />
                    </button>
                    <button
                      onClick={() => jumpTo(sceneIndex - 1)}
                      disabled={sceneIndex <= 0}
                      aria-label="Previous leg"
                      className="inline-flex h-8 w-8 items-center justify-center rounded-full text-on-surface-variant transition hover:text-on-surface disabled:opacity-25"
                    >
                      <ChevronLeft className="h-4 w-4" />
                    </button>
                    <button
                      onClick={togglePlayPause}
                      aria-label={status === 'playing' ? 'Pause playback' : 'Play playback'}
                      className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-ivory text-on-ivory transition hover:opacity-90 active:scale-95"
                    >
                      {status === 'playing' ? (
                        <Pause className="h-4 w-4 fill-current" />
                      ) : (
                        <Play className="ml-0.5 h-4 w-4 fill-current" />
                      )}
                    </button>
                    <button
                      onClick={() => jumpTo(sceneIndex + 1)}
                      disabled={sceneIndex >= events.length - 1}
                      aria-label="Next leg"
                      className="inline-flex h-8 w-8 items-center justify-center rounded-full text-on-surface-variant transition hover:text-on-surface disabled:opacity-25"
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </div>

                  {/* Leg counter + amber filled scrubber + duration/percent */}
                  <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
                    <span className="shrink-0 font-mono-tech text-[11px] font-medium text-on-surface sm:text-[12px]">
                      {sceneIndex + 1}/{events.length}
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={Math.max(0, events.length - 1)}
                      step={1}
                      value={sceneIndex}
                      onChange={(e) => jumpTo(Number(e.target.value))}
                      style={{ '--scrub-pct': `${progressPct}%` } as React.CSSProperties}
                      className="stitch-scrubber flex-1"
                    />
                    <span className="shrink-0 font-mono-tech text-[11px] font-medium text-on-surface-variant sm:text-[12px]">
                      {isCompact
                        ? `${Math.round(progressPct)}%`
                        : `${formatShortDuration(estMs)} · ${Math.round(progressPct)}%`}
                    </span>
                  </div>
                </div>

                {/* Speed pills (row 2 centered on mobile/9:16, inline right on desktop) */}
                <div
                  className={`flex shrink-0 items-center gap-1 ${
                    isCompact ? 'justify-center border-t border-on-surface/10 pt-1.5' : ''
                  }`}
                  role="group"
                  aria-label="Playback speed"
                >
                  {SPEEDS.map((sp) => (
                    <button
                      key={sp}
                      onClick={() => setSpeed(sp)}
                      aria-pressed={speed === sp}
                      className={`rounded-full px-2.5 py-1 font-mono-tech text-[11px] font-medium transition sm:text-[12px] ${
                        speed === sp
                          ? 'bg-primary text-on-primary'
                          : 'text-on-surface-variant hover:text-on-surface'
                      }`}
                    >
                      {sp}×
                    </button>
                  ))}
                </div>
              </div>
            </nav>
          </>
        )}
      </div>
    </div>
  );
};

export default App;
