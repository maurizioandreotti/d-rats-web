import type { MapLayerId, TileBounds } from '../types'

// Layers that work without an API key, because the PWA has to run on a test
// machine with no account and no internet configuration. OpenCycleMap was the
// layer asked for in #4, but Thunderforest requires a key, so the keyless
// equivalents are what the picker offers.
export interface MapLayer {
  id: MapLayerId
  label: string
  /**
   * Leaflet URL template. Placeholders are {z}/{x}/{y}; ESRI's tile service
   * orders them {z}/{y}/{x}, which is what its REST endpoint expects.
   */
  url: string
  attribution: string
  /**
   * The highest zoom the host actually serves. Leaflet has to be told this,
   * otherwise the map can be zoomed past it and the server answers with an
   * error tile or blanks.
   */
  maxZoom: number
  /**
   * Rough average tile size, only used for the "this area costs about X MB"
   * estimate before building an offline cache. Not a promise.
   */
  avgTileBytes: number
}

export const MAP_LAYERS: MapLayer[] = [
  {
    id: 'osm',
    label: 'OpenStreetMap',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    maxZoom: 19,
    avgTileBytes: 12000,
  },
  {
    id: 'opentopomap',
    label: 'OpenTopoMap',
    url: 'https://tile.opentopomap.org/{z}/{x}/{y}.png',
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
    maxZoom: 18,
    avgTileBytes: 16000,
  },
  {
    id: 'esri',
    label: 'Satellite (ESRI World Imagery)',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution:
      '&copy; <a href="https://www.esri.com/en-us/arcgis/products/arcgis-online-services/basmaps">Esri</a> — World Imagery',
    maxZoom: 19,
    avgTileBytes: 22000,
  },
]

export const DEFAULT_MAP_LAYER: MapLayerId = 'osm'

// Hosts the picker can reach, in the same order as MAP_LAYERS. The workbox route
// uses this so every layer's tiles land in one cache.
export const TILE_HOSTS = [
  'tile.openstreetmap.org',
  'tile.opentopomap.org',
  'server.arcgisonline.com',
]

// All three send Access-Control-Allow-Origin, so tile requests are made in CORS
// mode: an opaque cross-origin response cannot be written to the Cache API, which
// is what the offline cache is made of. Verified by probe on 2026-12-03 for OSM
// and ESRI; OpenTopoMap could not be reached from this network (TCP 443 timed out).
export const TILE_FETCH_INIT = { mode: 'cors' } as const

// The cache name is shared by the workbox runtime route (vite.config.ts) and the
// panel that fills it on purpose (#3), so a tile the map fetched normally and a
// tile cached for an offline area are the same entry — which is what makes an
// offline repeat of a visited area cheap.
export const TILE_CACHE_NAME = 'map-tiles'

export function resolveLayer(id?: MapLayerId): MapLayer {
  return MAP_LAYERS.find((l) => l.id === id) ?? MAP_LAYERS.find((l) => l.id === DEFAULT_MAP_LAYER)!
}

export function tileUrl(layer: MapLayer, z: number, x: number, y: number): string {
  return layer.url
    .replace('{z}', String(z))
    .replace('{y}', String(y))
    .replace('{x}', String(x))
}

export interface TileCoord {
  x: number
  y: number
}

// The tile range covering a bounds at one zoom. North-west gives the minimum
// x and minimum y (y grows southward), south-east the maximums.
export function tileRange(bounds: TileBounds, zoom: number): {
  minX: number
  minY: number
  maxX: number
  maxY: number
} {
  const nw = tileXY(bounds.north, bounds.west, zoom)
  const se = tileXY(bounds.south, bounds.east, zoom)
  return { minX: nw.x, minY: nw.y, maxX: se.x, maxY: se.y }
}

export function tileCount(bounds: TileBounds, minZoom: number, maxZoom: number, layerMaxZoom = 19): number {
  const top = Math.min(maxZoom, layerMaxZoom)
  let total = 0
  for (let z = minZoom; z <= top; z++) {
    const r = tileRange(bounds, z)
    total += (r.maxX - r.minX + 1) * (r.maxY - r.minY + 1)
  }
  return total
}

// Web Mercator tile numbering for a lat/lon at a zoom level, the same numbering
// every tile host uses. y grows southward, so a southern latitude gives a larger y.
export function tileXY(lat: number, lon: number, zoom: number): TileCoord {
  const n = 2 ** zoom
  // Mercator breaks at the poles, and no host serves tiles beyond ~85 deg.
  const clampedLat = Math.max(-85.051129, Math.min(85.051129, lat))
  const rad = (clampedLat * Math.PI) / 180
  return {
    x: Math.floor(((lon + 180) / 360) * n),
    y: Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n),
  }
}
