import { describe, it, expect } from 'vitest'
import { MAP_LAYERS, DEFAULT_MAP_LAYER, resolveLayer, tileXY, tileUrl, tileRange, tileCount } from './tiles'
import type { MapLayerId } from '../types'

// Web Mercator tile numbering, checked against values computed independently from
// the slippy-map formulas (x = (lon+180)/360 * 2^z, y from the Mercator projection).
// The cache UI builds URLs from these, so an off-by-one here caches the wrong tiles.
const LAYERS_BY_ID = new Map(MAP_LAYERS.map((l) => [l.id, l]))

describe('map layer registry (#4)', () => {
  it('offers only keyless layers', () => {
    // A key would make the PWA unusable on a machine that has no key stored,
    // which is the situation the deployed app runs in.
    expect(MAP_LAYERS.every((l) => !l.url.includes('{s}') && !l.url.includes('key='))).toBe(true)
    expect(MAP_LAYERS.map((l) => l.id)).toEqual(['osm', 'opentopomap', 'esri'])
  })

  it('falls back to the default layer for a config that has no mapLayer', () => {
    const persisted: { mapLayer?: MapLayerId } = {}
    expect(resolveLayer(persisted.mapLayer).id).toBe(DEFAULT_MAP_LAYER)
    expect(resolveLayer('opentopomap').id).toBe('opentopomap')
    expect(resolveLayer('esri').id).toBe('esri')
    expect(resolveLayer('nope' as MapLayerId).id).toBe(DEFAULT_MAP_LAYER)
  })

  it('publishes the max zoom each host actually serves', () => {
    const maxZooms = Object.fromEntries(MAP_LAYERS.map((l) => [l.id, l.maxZoom]))
    expect(maxZooms).toEqual({ osm: 19, opentopomap: 18, esri: 19 })
  })

  it('keeps ESRI z/y/x order, which its REST endpoint expects', () => {
    const esri = LAYERS_BY_ID.get('esri')!
    expect(esri.url).toContain('/tile/{z}/{y}/{x}')
    expect(tileUrl(esri, 12, 2191, 1458)).toBe(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/12/1458/2191',
    )
  })
})

describe('tile coordinates', () => {
  it('matches the standard slippy-map numbering', () => {
    expect(tileXY(45.9, 12.6, 12)).toEqual({ x: 2191, y: 1458 })
    expect(tileXY(45.9, 12.6, 0)).toEqual({ x: 0, y: 0 })
    expect(tileXY(0, 0, 1)).toEqual({ x: 1, y: 1 })
    expect(tileXY(0, 90, 2)).toEqual({ x: 3, y: 2 })
    // Southern latitudes give a larger y than northern ones
    expect(tileXY(-10, 20, 10)).toEqual({ x: 568, y: 540 })
    expect(tileXY(10, 20, 10)).toEqual({ x: 568, y: 483 })
  })

  it('counts the tiles covering an area, one entry per zoom', () => {
    const bounds = { south: 45.4, west: 11.9, north: 46.4, east: 13.3 }
    expect(tileRange(bounds, 12)).toEqual({ minX: 2183, minY: 1450, maxX: 2199, maxY: 1466 })
    expect(tileCount(bounds, 12, 12)).toBe(289)
    // A zoom level below divides the area by 4, so the range 10..12 is 25 + 81 + 289.
    expect(tileCount(bounds, 10, 12)).toBe(395)
    // A requested zoom above what the host serves is not counted: it would only
    // produce error tiles in the cache.
    expect(tileCount(bounds, 12, 20, 18)).toBe(tileCount(bounds, 12, 18, 18))
  })
})
