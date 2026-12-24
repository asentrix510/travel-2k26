# Waypoint — Cinematic Travel Reel

Turn your Google Maps `Timeline.json` export into an unbroken, satellite-powered travel reel — complete with real GPS road traces, live city names, `1×–20×` playback, mobile support, and `9:16` Instagram Reel video export.

## Features

- **Multi-format Timeline parser**: Supports modern `semanticSegments`, `rawSignals`-only exports (with stay-point clustering), legacy Takeout `timelineObjects`, and `Records.json`.
- **Real GPS road & rail traces**: Extracts `timelinePath`, `rawSignals`, `simplifiedRawPath`, and `waypointPath` breadcrumbs and chains every leg continuously so lines never break.
- **High-detail zero-key maps**: Switch live between **Satellite Hybrid** (Esri Imagery + roads + labels), **Street Map** (OpenFreeMap Liberty), and **Dark** (OpenFreeMap Dark).
- **Live reverse geocoding**: Resolves real city, state, and country labels with `localStorage` caching.
- **High-speed Reel playback**: Multi-scene frame stepping from **`1×` up to `20×`**, dynamic close-up camera choreography, **Reel / All** mode, **Follow / Wide** camera toggle, and `Space` / arrow key shortcuts.
- **Mobile & Instagram Reel ready**: Responsive `100dvh` layout with safe-area padding, `9:16` preview frame, and **Download Reel** exporting **`1080×1920` (9:16)** or **`1920×1080` (16:9)** video.

## How to Export Your Google Maps Timeline

- **Android:** `Settings → Location → Location services → Timeline → Export Timeline data`

Drop the exported `.json` file onto Waypoint. Personal exports are ignored by `.gitignore` and processed in the browser.

## Local Development

```bash
npm install
npm run dev
```

## Build

```bash
npm run build
```

## Deploy to Vercel

1. Import `https://github.com/asentrix510/travel-2k26` in Vercel.
2. Vercel auto-detects Vite using `vercel.json` (`npm run build` → `dist`).
3. Click **Deploy**.
