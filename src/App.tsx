import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  Smartphone,
  Square,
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
import {
  easeInOutCubic,
  formatDistance,
  formatLocalDate,
  formatLocalTime,
  slicePolyline,
  toLocalDateKey,
  travelModeColor,
} from './utils/geo';

const SPEEDS = [1, 2, 5, 10, 20] as const;

/** Layered route rendering: upcoming dashed preview, dark casing, glowing color ribbon, unbroken ivory core */
function ensureOverlayLayers(map: maplibregl.Map) {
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
        'line-width': 9,
        'line-opacity': 0.88,
      },
    });
  }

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
        'line-width': 10,
        'line-opacity': 0.32,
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
        'line-width': 4.8,
        'line-opacity': 0.96,
      },
    });
  }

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
        'line-width': 12,
        'line-opacity': 0.48,
        'line-blur': 6,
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
        'line-width': 5,
      },
    });
  }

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
  const recStartedAtRef = useRef<number>(0);

  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );
  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const [data, setData] = useState<ParseResult | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [isParsing, setIsParsing] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);

  const [geoLabels, setGeoLabels] = useState<Record<string, GeoLabel>>({});
  const [geoStatus, setGeoStatus] = useState<{ done: number; total: number } | null>(null);

  const [mapTheme, setMapTheme] = useState<MapTheme>('satellite');
  const [cameraMode, setCameraMode] = useState<'follow' | 'wide'>('follow');
  const [selectedYear, setSelectedYear] = useState<number | 'all'>('all');
  const [reelMode, setReelMode] = useState<ReelMode>('reel');
  const [speed, setSpeed] = useState<number>(2);
  const [igReelMode, setIgReelMode] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const isCompact = isMobile || igReelMode;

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
  const isCompactRef = useRef(isCompact);
  isCompactRef.current = isCompact;

  const years = useMemo(() => {
    if (!data) return [];
    const set = new Set<number>();
    for (const m of data.movements) {
      const y = Number(toLocalDateKey(m.departureTime, m.tzOffsetMinutes).slice(0, 4));
      if (Number.isFinite(y) && y > 1990 && y < 2100) set.add(y);
    }
    return Array.from(set).sort((a, b) => b - a);
  }, [data]);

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
    const monthCounts = new Map<string, number>();
    const cityCounts = new Map<string, number>();

    for (const ev of events) {
      totalDist += ev.distanceMeters;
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

  const renderMapFrame = useCallback(
    (idx: number, rawT: number, dtMs = 16, snapCamera = false) => {
      const map = mapRef.current;
      if (!map || !mapReadyRef.current || events.length === 0) return;

      const clampedIdx = Math.max(0, Math.min(idx, events.length - 1));
      const ev = events[clampedIdx];
      const modeColor = travelModeColor(ev.travelMode);

      const drawT = easeInOutCubic(Math.min(1, Math.max(0, rawT / 0.92)));
      const { path: activePath, head } = slicePolyline(ev.routeCoords, drawT);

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

      if (beaconMarkerRef.current && beaconElRef.current) {
        beaconElRef.current.style.setProperty('--beacon-color', modeColor);
        beaconMarkerRef.current.setLngLat(head);
      }

      if (destLabelMarkerRef.current && destLabelTextRef.current) {
        const lbl = resolvePlaceDisplay(ev.destinationPlace, geoLabelsRef.current);
        destLabelTextRef.current.textContent = lbl.primary;
        destLabelMarkerRef.current.setLngLat(ev.destCoords);
      }

      if (cameraModeRef.current === 'follow') {
        const isFast = speedRef.current >= 10;
        const targetZoom = computeDynamicZoom(ev.distanceMeters, drawT, isFast);
        const targetPitch = mapTheme === 'satellite' ? (isFast ? 22 : 36) : isFast ? 16 : 28;
        // Shift focal point slightly above the bottom card so the route stays clearly centered on phones & Reels!
        const offsetY = isCompactRef.current ? -48 : -20;

        if (snapCamera) {
          map.easeTo({
            center: head,
            zoom: targetZoom,
            pitch: targetPitch,
            offset: [0, offsetY],
            duration: 600,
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
            padding: { top: 48, bottom: isCompactRef.current ? 150 : 90, left: 20, right: 20 },
          });
        }
      }
    },
    [events, mapTheme]
  );

  const fitAllEvents = useCallback((evs: typeof events, padding = 72, duration = 1200) => {
    const map = mapRef.current;
    if (!map || !mapReadyRef.current || evs.length === 0) return;
    const bounds = new maplibregl.LngLatBounds();
    for (const ev of evs) {
      bounds.extend(ev.originCoords);
      bounds.extend(ev.destCoords);
    }
    map.fitBounds(bounds, {
      padding: { top: padding, bottom: isCompactRef.current ? 180 : 120, left: 40, right: 40 },
      duration,
      maxZoom: 12,
      pitch: 20,
    });
  }, []);

  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: mapContainerRef.current,
      style: getMapStyle('satellite'),
      center: [78.96, 21.5],
      zoom: 4.5,
      pitch: 28,
      maxZoom: 18,
      attributionControl: { compact: true },
      canvasContextAttributes: { preserveDrawingBuffer: true },
    });

    const beaconEl = document.createElement('div');
    beaconEl.className = 'travel-beacon';
    beaconEl.innerHTML =
      '<div class="travel-beacon-ring"></div><div class="travel-beacon-halo"></div><div class="travel-beacon-border"></div><div class="travel-beacon-core"></div>';
    beaconElRef.current = beaconEl;
    const beaconMarker = new maplibregl.Marker({ element: beaconEl, anchor: 'center' }).setLngLat([
      78.96, 21.5,
    ]);
    beaconMarkerRef.current = beaconMarker;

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

  useEffect(() => {
    const t = window.setTimeout(() => mapRef.current?.resize(), 320);
    return () => window.clearTimeout(t);
  }, [igReelMode, isFullscreen, isMobile]);

  useEffect(() => {
    if (cameraMode === 'wide' && events.length > 0) {
      fitAllEvents(events, 70, 900);
    } else if (cameraMode === 'follow' && events.length > 0) {
      renderMapFrame(indexRef.current, progressRef.current, 16, true);
    }
  }, [cameraMode]);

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
        pitch: mapTheme === 'satellite' ? 36 : 28,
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
          legDistanceMeters: recEv.distanceMeters,
          legEstimated: recEv.distanceEstimated,
          totalDistanceMeters: curOdo,
          progress: (idx + prog) / Math.max(1, events.length),
          sceneIndex: idx,
          totalScenes: events.length,
        });
      }

      if (now - lastHudUpdateRef.current > (speedRef.current >= 10 ? 55 : 32)) {
        lastHudUpdateRef.current = now;
        setSceneIndex(idx);
        setSceneProgress(prog);
        if (recorderRef.current?.isRecording) {
          setRecSeconds(recorderRef.current.elapsedSeconds);
        }
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [status, events, renderMapFrame, cumulativeDistances, selectedYear]);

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
      fitAllEvents(events, 65, 1500);

      // Guard: only hold+auto-stop if recording has actually been running (>1.5s)
      if (recorderRef.current?.isRecording && performance.now() - recStartedAtRef.current > 1500) {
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
          setRecSeconds(recorderRef.current.elapsedSeconds);
          if (performance.now() - startedAt < 2200) {
            finaleHoldRef.current = requestAnimationFrame(holdTick);
          } else {
            stopRecording();
          }
        };
        finaleHoldRef.current = requestAnimationFrame(holdTick);
      }
    }
  }, [status, events, fitAllEvents, selectedYear, stats, stopRecording]);

  const startReelDownload = useCallback(() => {
    if (events.length === 0) return;
    if (recorderRef.current?.isRecording) {
      stopRecording();
      return;
    }
    try {
      if (finaleHoldRef.current) {
        cancelAnimationFrame(finaleHoldRef.current);
        finaleHoldRef.current = null;
      }
      const exportVertical = igReelMode || (isMobile && window.innerHeight > window.innerWidth);
      const width = exportVertical ? 1080 : 1920;
      const height = exportVertical ? 1920 : 1080;
      const rec = new ReelRecorder(width, height);
      rec.start(30);
      recorderRef.current = rec;
      recStartedAtRef.current = performance.now();
      setRecSeconds(0);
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
      if (parsed.movements.length > 500) setSpeed(5);
      else if (parsed.movements.length > 150) setSpeed(2);
      else setSpeed(1);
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
        {/* LIVE FULL-BLEED MAP */}
        <div ref={mapContainerRef} className="absolute inset-0 h-full w-full" />

        {/* Subtle radial vignette */}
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

        {/* ================= IMPORT LANDING ================= */}
        <AnimatePresence>
          {!data && (
            <motion.div
              key="landing"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 z-30 flex items-center justify-center bg-surface/45 p-5 backdrop-blur-[3px]"
            >
              <div className="glass-surface w-full max-w-[400px] rounded-[28px] p-6 sm:p-8">
                <div className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.18em] text-primary">
                  <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                  Waypoint
                </div>

                <h1 className="font-display mt-3 text-[32px] font-bold leading-[1.06] text-on-surface sm:text-[38px]">
                  Every mile, remembered.
                </h1>

                <p className="mt-2.5 text-[13px] leading-relaxed text-on-surface-variant">
                  Import your Google Maps <span className="text-on-surface">Timeline.json</span> to
                  create a clean <span className="text-on-surface">9:16 Instagram Reel</span> of
                  your real routes.
                </p>

                <button
                  disabled={isParsing}
                  onClick={() => fileInputRef.current?.click()}
                  className="mt-6 flex w-full items-center justify-center gap-2 rounded-full bg-ivory px-5 py-3 text-[13px] font-semibold text-on-ivory transition hover:opacity-90 active:scale-[0.99] disabled:opacity-60"
                >
                  <Upload className="h-4 w-4 stroke-[2.2]" />
                  {isParsing ? 'Reading Timeline…' : 'Import Timeline.json'}
                </button>

                {importError && (
                  <div className="mt-4 rounded-xl border border-tertiary/35 bg-tertiary/10 px-3.5 py-2 text-[12px] text-tertiary">
                    {importError}
                  </div>
                )}

                <div className="mt-5 flex items-start gap-2 border-t border-on-surface/10 pt-4 text-[11px] leading-relaxed text-on-surface-variant">
                  <Smartphone className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                  <span>
                    <strong className="font-medium text-on-surface">Android:</strong> Settings →
                    Location → Location services → Timeline → Export Timeline data
                  </span>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ================= ACTIVE REEL ================= */}
        {data && (
          <>
            {/* Subtle recording control pill (speed + stop) — NOT drawn into exported video */}
            {isRecording && (
              <div className="safe-top pointer-events-auto absolute right-3 top-3 z-40 flex items-center gap-1 rounded-full bg-black/55 p-1 backdrop-blur-md">
                {([1, 2, 5, 10, 20] as const).map((sp) => (
                  <button
                    key={sp}
                    onClick={() => setSpeed(sp)}
                    className={`rounded-full px-2 py-1 font-mono-tech text-[10px] font-medium transition ${
                      speed === sp
                        ? 'bg-primary text-on-primary'
                        : 'text-white/75 hover:text-white'
                    }`}
                  >
                    {sp}×
                  </button>
                ))}
                <button
                  onClick={stopRecording}
                  className="ml-0.5 inline-flex items-center gap-1 rounded-full bg-tertiary/90 px-2.5 py-1 font-mono-tech text-[10px] font-semibold text-on-tertiary transition hover:bg-tertiary"
                  title="Stop and save Reel"
                >
                  <Square className="h-2.5 w-2.5 fill-current" />
                  <span>
                    {Math.floor(recSeconds / 60)}:{String(recSeconds % 60).padStart(2, '0')} ·{' '}
                    {Math.round(progressPct)}%
                  </span>
                </button>
              </div>
            )}

            {/* TOP MENU BAR — COMPLETELY HIDDEN WHILE RECORDING REEL */}
            {!isRecording && (
              <header
                className={`safe-top pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 ${
                  isCompact ? 'px-2.5 pt-2.5' : 'px-5 pt-5'
                }`}
              >
                <div className="pointer-events-auto no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
                  <div className="glass-surface inline-flex shrink-0 items-center rounded-full p-0.5">
                    {(['satellite', 'street', 'dark'] as MapTheme[]).map((t) => (
                      <button
                        key={t}
                        onClick={() => setMapTheme(t)}
                        className={`rounded-full px-2.5 py-1 text-[10px] font-medium transition sm:text-[11px] ${
                          mapTheme === t
                            ? 'bg-ivory text-on-ivory'
                            : 'text-on-surface-variant hover:text-on-surface'
                        }`}
                      >
                        {t === 'satellite' ? 'Sat' : t === 'street' ? 'Map' : 'Dark'}
                      </button>
                    ))}
                  </div>

                  {years.length > 1 && (
                    <div className="glass-surface inline-flex shrink-0 items-center rounded-full p-0.5">
                      <button
                        onClick={() => setSelectedYear('all')}
                        className={`rounded-full px-2 py-1 font-mono-tech text-[10px] transition ${
                          selectedYear === 'all'
                            ? 'bg-surface-container-high text-on-surface'
                            : 'text-on-surface-variant'
                        }`}
                      >
                        All
                      </button>
                      {years.slice(0, 4).map((y) => (
                        <button
                          key={y}
                          onClick={() => setSelectedYear(y)}
                          className={`rounded-full px-2 py-1 font-mono-tech text-[10px] transition ${
                            selectedYear === y
                              ? 'bg-surface-container-high text-on-surface'
                              : 'text-on-surface-variant'
                          }`}
                        >
                          {y}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="glass-surface inline-flex shrink-0 items-center rounded-full p-0.5">
                    <button
                      onClick={() => setReelMode('reel')}
                      className={`rounded-full px-2 py-1 text-[10px] font-medium transition ${
                        reelMode === 'reel' ? 'bg-ivory text-on-ivory' : 'text-on-surface-variant'
                      }`}
                    >
                      Reel
                    </button>
                    <button
                      onClick={() => setReelMode('all')}
                      className={`rounded-full px-2 py-1 text-[10px] font-medium transition ${
                        reelMode === 'all' ? 'bg-ivory text-on-ivory' : 'text-on-surface-variant'
                      }`}
                    >
                      All
                    </button>
                  </div>

                  <button
                    onClick={() => setCameraMode((m) => (m === 'follow' ? 'wide' : 'follow'))}
                    className="glass-surface inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-medium text-on-surface"
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        cameraMode === 'follow' ? 'bg-primary' : 'bg-on-surface-variant'
                      }`}
                    />
                    {cameraMode === 'follow' ? 'Follow' : 'Wide'}
                  </button>
                </div>

                <div className="pointer-events-auto flex shrink-0 items-center gap-1">
                  {!isMobile && (
                    <button
                      onClick={() => setIgReelMode((v) => !v)}
                      className={`glass-surface inline-flex h-8 w-8 items-center justify-center rounded-full transition ${
                        igReelMode ? 'text-primary ring-1 ring-primary/50' : 'text-on-surface'
                      }`}
                      title="9:16 Instagram Reel frame"
                    >
                      <Smartphone className="h-3.5 w-3.5" />
                    </button>
                  )}

                  <button
                    onClick={startReelDownload}
                    className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full bg-primary px-3 text-[11px] font-semibold text-on-primary transition hover:opacity-90 sm:px-3.5"
                    title="Download clean Reel (hides all menus except place name)"
                  >
                    <Download className="h-3.5 w-3.5 stroke-[2.3]" />
                    <span className="hidden sm:inline">Download Reel</span>
                  </button>

                  <button
                    onClick={() => fileInputRef.current?.click()}
                    className="glass-surface inline-flex h-8 w-8 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
                    title="Import Timeline.json"
                  >
                    <Upload className="h-3.5 w-3.5" />
                  </button>

                  {!isMobile && (
                    <button
                      onClick={toggleFullscreen}
                      className="glass-surface inline-flex h-8 w-8 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
                      title="Fullscreen"
                    >
                      {isFullscreen ? (
                        <Minimize2 className="h-3.5 w-3.5" />
                      ) : (
                        <Maximize2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  )}
                </div>
              </header>
            )}

            {/* ============ BOTTOM STACK (ZERO OVERLAP ON PHONES!) ============ */}
            <div
              className={`safe-bottom pointer-events-none absolute inset-x-0 bottom-0 z-20 flex flex-col gap-1.5 ${
                isCompact ? 'px-2.5 pb-2.5' : 'items-center px-5 pb-5'
              }`}
            >
              {/* PLACE NAME CARD (ultra-compact; during Recording shows ONLY place name!) */}
              {status !== 'completed' && activeEvent && destDisplay && originDisplay && (
                <div
                  className={`flex w-full ${
                    isCompact || isRecording
                      ? 'justify-center'
                      : 'max-w-[720px] justify-start'
                  }`}
                >
                  {isRecording ? (
                    <div className="glass-surface max-w-[90%] rounded-2xl px-4 py-2 text-center">
                      <div className="font-display truncate text-[22px] font-bold leading-tight text-on-surface sm:text-[26px]">
                        {destDisplay.primary}
                      </div>
                      {destDisplay.secondary && (
                        <div className="truncate text-[11px] text-on-surface-variant">
                          {destDisplay.secondary}
                        </div>
                      )}
                    </div>
                  ) : (
                    <article
                      className={`glass-surface flex flex-col rounded-2xl ${
                        isCompact ? 'w-full px-3 py-2' : 'w-[300px] px-3.5 py-2.5'
                      }`}
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <h2 className="font-display truncate text-[17px] font-bold leading-tight text-on-surface sm:text-[19px]">
                          {destDisplay.primary}
                        </h2>
                        <span className="shrink-0 font-mono-tech text-[10px] font-medium text-primary">
                          {formatLocalDate(activeEvent.timestamp, activeEvent.tzOffsetMinutes, {
                            day: '2-digit',
                            month: 'short',
                          })}{' '}
                          · {formatLocalTime(activeEvent.timestamp, activeEvent.tzOffsetMinutes)}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-on-surface-variant">
                        <span className="truncate">
                          {destDisplay.secondary || `from ${originDisplay.primary}`}
                        </span>
                        <span className="shrink-0 font-mono-tech text-[10px] text-on-surface/90">
                          {formatDistance(liveOdometer, true)}
                        </span>
                      </div>
                      {geoStatus && (
                        <div className="mt-0.5 flex items-center gap-1 font-mono-tech text-[9px] text-on-surface-variant">
                          <span className="h-1 w-1 animate-pulse rounded-full bg-primary" />
                          Naming {geoStatus.done}/{geoStatus.total}
                        </div>
                      )}
                    </article>
                  )}
                </div>
              )}

              {/* FINALE RECAP CARD */}
              <AnimatePresence>
                {status === 'completed' && !isRecording && (
                  <motion.div
                    key="finale"
                    initial={{ opacity: 0, y: 12 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0 }}
                    className="pointer-events-auto mx-auto w-full max-w-[360px]"
                  >
                    <div className="glass-surface rounded-2xl p-4 text-center">
                      <div className="font-mono-tech text-[10px] uppercase tracking-[0.2em] text-primary">
                        {selectedYear === 'all' ? 'All Time' : selectedYear} Recap
                      </div>
                      <div className="font-display mt-1 text-[32px] font-bold leading-tight text-on-surface">
                        {formatDistance(stats.totalDist, true)}
                      </div>
                      {stats.topCities.length > 0 && (
                        <div className="mt-2 flex flex-wrap justify-center gap-1">
                          {stats.topCities.slice(0, 4).map((city) => (
                            <span
                              key={city}
                              className="rounded-full bg-surface-container-high px-2 py-0.5 text-[10px] font-medium text-on-surface"
                            >
                              {city}
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="mt-3 flex gap-2">
                        <button
                          onClick={restart}
                          className="flex flex-1 items-center justify-center gap-1 rounded-full border border-on-surface/15 bg-surface-container-high py-2 text-[11px] font-semibold text-on-surface"
                        >
                          <RotateCcw className="h-3 w-3" /> Replay
                        </button>
                        <button
                          onClick={startReelDownload}
                          className="flex flex-1 items-center justify-center gap-1 rounded-full bg-primary py-2 text-[11px] font-semibold text-on-primary"
                        >
                          <Download className="h-3 w-3" /> Download Reel
                        </button>
                      </div>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* SLIM COMPACT TRANSPORT DOCK — COMPLETELY HIDDEN WHILE RECORDING REEL */}
              {!isRecording && (
                <nav
                  aria-label="Playback transport controls"
                  className={`pointer-events-auto glass-surface flex w-full ${
                    isCompact
                      ? 'flex-col gap-1 rounded-2xl px-2.5 py-1.5'
                      : 'max-w-[720px] items-center justify-between gap-3 rounded-full px-2.5 py-1.5'
                  }`}
                >
                  <div className="flex w-full min-w-0 flex-1 items-center gap-1.5 sm:gap-2.5">
                    <div className="flex shrink-0 items-center">
                      <button
                        onClick={restart}
                        aria-label="Restart"
                        className="inline-flex h-7 w-7 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </button>
                      <button
                        onClick={() => jumpTo(sceneIndex - 1)}
                        disabled={sceneIndex <= 0}
                        aria-label="Previous leg"
                        className="inline-flex h-7 w-7 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface disabled:opacity-25"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </button>
                      <button
                        onClick={togglePlayPause}
                        aria-label={status === 'playing' ? 'Pause' : 'Play'}
                        className="mx-0.5 inline-flex h-7 w-7 items-center justify-center rounded-full bg-ivory text-on-ivory active:scale-95"
                      >
                        {status === 'playing' ? (
                          <Pause className="h-3 w-3 fill-current" />
                        ) : (
                          <Play className="ml-0.5 h-3 w-3 fill-current" />
                        )}
                      </button>
                      <button
                        onClick={() => jumpTo(sceneIndex + 1)}
                        disabled={sceneIndex >= events.length - 1}
                        aria-label="Next leg"
                        className="inline-flex h-7 w-7 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface disabled:opacity-25"
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="shrink-0 font-mono-tech text-[10px] text-on-surface">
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
                      <span className="shrink-0 font-mono-tech text-[10px] text-on-surface-variant">
                        {isCompact
                          ? `${Math.round(progressPct)}%`
                          : `${formatShortDuration(estMs)} · ${Math.round(progressPct)}%`}
                      </span>
                    </div>
                  </div>

                  <div
                    className={`flex shrink-0 items-center gap-0.5 ${
                      isCompact ? 'justify-center' : ''
                    }`}
                  >
                    {SPEEDS.map((sp) => (
                      <button
                        key={sp}
                        onClick={() => setSpeed(sp)}
                        className={`rounded-full px-2 py-0.5 font-mono-tech text-[10px] font-medium transition ${
                          speed === sp
                            ? 'bg-primary text-on-primary'
                            : 'text-on-surface-variant hover:text-on-surface'
                        }`}
                      >
                        {sp}×
                      </button>
                    ))}
                  </div>
                </nav>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default App;
