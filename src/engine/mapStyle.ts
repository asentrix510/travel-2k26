import type { StyleSpecification } from 'maplibre-gl';

export type MapTheme = 'satellite' | 'street' | 'dark';

/**
 * High-resolution Satellite Hybrid (Esri World Imagery + Transportation roads + Boundaries & Places labels).
 * Zero API key, crisp real terrain, rivers, mountains, highways, and city names.
 */
export const SATELLITE_HYBRID_STYLE: StyleSpecification = {
  version: 8,
  name: 'Waypoint Satellite Hybrid',
  sources: {
    'esri-imagery': {
      type: 'raster',
      tiles: [
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      maxzoom: 19,
      attribution: 'Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics',
    },
    'esri-transport': {
      type: 'raster',
      tiles: [
        'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      maxzoom: 19,
    },
    'esri-labels': {
      type: 'raster',
      tiles: [
        'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      maxzoom: 19,
    },
  },
  layers: [
    {
      id: 'bg',
      type: 'background',
      paint: { 'background-color': '#0b1016' },
    },
    {
      id: 'imagery',
      type: 'raster',
      source: 'esri-imagery',
      paint: {
        'raster-brightness-max': 0.88,
        'raster-contrast': 0.12,
        'raster-saturation': 0.08,
      },
    },
    {
      id: 'transport',
      type: 'raster',
      source: 'esri-transport',
      paint: {
        'raster-opacity': 0.65,
      },
    },
    {
      id: 'labels',
      type: 'raster',
      source: 'esri-labels',
      paint: {
        'raster-opacity': 0.92,
      },
    },
  ],
};

/** Ultra-detailed vector street map with 3D buildings, parks, water, highways & crisp labels */
export const STREET_STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';

/** Moody dark vector map for night-style flight replays */
export const DARK_STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';

export function getMapStyle(theme: MapTheme): StyleSpecification | string {
  switch (theme) {
    case 'satellite':
      return SATELLITE_HYBRID_STYLE;
    case 'street':
      return STREET_STYLE_URL;
    case 'dark':
      return DARK_STYLE_URL;
  }
}
