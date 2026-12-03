import { describe, it, expect } from 'vitest'
import {
  buildCachePlan,
  cacheTiles,
  estimateCacheBytes,
  formatBytes,
  TILE_CACHE_MAX_TILES,
  type CacheLike,
} from './tile-cache'
import { resolveLayer, tileCount, TILE_FETCH_INIT, TILE_CACHE_NAME } from './tiles'
import type { TileBounds } from '../types'

// No network and no service worker: the panel uses the real Cache API, and the
// loop here is the part that has to behave — count, cap, concurrency, the fact
// that an entry already in the cache is not fetched again, and the stop button.
class FakeCache implements CacheLike {
  private store = new Map<string, Response>()

  async put(request: string, response: Response): Promise<boolean> {
    this.store.set(request, response)
    return true
  }

  async match(request: string): Promise<Response | undefined> {
    return this.store.get(request)
  }

  async keys(): Promise<string[]> {
    return Array.from(this.store.keys())
  }

  get size(): number {
    return this.store.size
  }
}

function fakeResponse(url: string, bytes: number, ok = true): Response {
  return {
    ok,
    url,
    headers: { get: (name: string) => (name === 'content-length' ? String(bytes) : null) },
  } as unknown as Response
}

const LAYER = resolveLayer('osm')
const BOUNDS: TileBounds = { south: 45.4, west: 11.9, north: 46.4, east: 13.3 }

describe('offline tile cache (#3)', () => {
  it('plans the whole area and stops at the cap', () => {
    const plan = buildCachePlan(LAYER, BOUNDS, 10, 12)
    expect(plan.tiles).toHaveLength(395)
    expect(plan.truncated).toBe(false)

    const big = buildCachePlan(LAYER, { south: -60, west: -60, north: 60, east: 60 }, 1, 12, 100)
    expect(big.truncated).toBe(true)
    expect(big.tiles).toHaveLength(100)
    expect(big.total).toBeGreaterThan(100)
    // Every planned tile is inside the zoom range the host serves
    expect(plan.tiles.every((t) => t.z >= 10 && t.z <= LAYER.maxZoom)).toBe(true)
    expect(TILE_CACHE_MAX_TILES).toBe(10000)
  })

  it('stores every planned tile and reports what it did', async () => {
    const cache = new FakeCache()
    const fetched: string[] = []
    const res = await cacheTiles(LAYER, BOUNDS, 12, 12, {
      cache,
      concurrency: 4,
      fetchImpl: async (url) => {
        fetched.push(url)
        return fakeResponse(url, 6000)
      },
    })

    expect(res.planned).toBe(289)
    expect(res.stored).toBe(289)
    expect(res.failed).toBe(0)
    expect(res.alreadyCached).toBe(0)
    expect(res.done).toBe(289)
    expect(res.bytes).toBe(289 * 6000)
    expect(cache.size).toBe(289)
    // The URL is the layer's own template, so ESRI keeps its z/y/x order
    expect(fetched[0]).toBe('https://tile.openstreetmap.org/12/2183/1450.png')
    expect(fetched).toContain('https://tile.openstreetmap.org/12/2199/1466.png')
  })

  it('does not fetch a tile already in the cache', async () => {
    const cache = new FakeCache()
    const first = buildCachePlan(LAYER, BOUNDS, 12, 12).tiles[0]!
    const url = `https://tile.openstreetmap.org/12/${first.x}/${first.y}.png`
    await cache.put(url, fakeResponse(url, 4000))

    const res = await cacheTiles(LAYER, BOUNDS, 12, 12, {
      cache,
      concurrency: 1,
      fetchImpl: async (u) => fakeResponse(u, 6000),
    })
    expect(res.alreadyCached).toBe(1)
    expect(res.stored).toBe(288)
    expect(cache.size).toBe(289)
  })

  it('counts failures instead of throwing, and keeps going', async () => {
    const cache = new FakeCache()
    const res = await cacheTiles(LAYER, BOUNDS, 12, 12, {
      cache,
      concurrency: 2,
      fetchImpl: async (url) => {
        if (url.includes('/12/2183/1450.png')) throw new Error('network down')
        if (url.includes('/12/2183/1451.png')) return fakeResponse(url, 0, false)
        return fakeResponse(url, 5000)
      },
    })
    expect(res.failed).toBe(2)
    expect(res.stored).toBe(287)
    expect(cache.size).toBe(287)
  })

  it('never runs more requests at once than the concurrency it is given', async () => {
    const cache = new FakeCache()
    let inFlight = 0
    let maxInFlight = 0
    await cacheTiles(LAYER, BOUNDS, 12, 12, {
      cache,
      concurrency: 3,
      fetchImpl: async (url) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((r) => setTimeout(r, 1))
        inFlight -= 1
        return fakeResponse(url, 1000)
      },
    })
    expect(maxInFlight).toBeLessThanOrEqual(3)
    expect(maxInFlight).toBeGreaterThan(1)
  })

  it('stops on request instead of running the whole plan', async () => {
    const cache = new FakeCache()
    let requests = 0
    const res = await cacheTiles(LAYER, BOUNDS, 12, 12, {
      cache,
      concurrency: 1,
      shouldStop: () => requests >= 10,
      fetchImpl: async (url) => {
        requests += 1
        return fakeResponse(url, 1000)
      },
    })
    expect(res.stopped).toBe(true)
    expect(res.done).toBe(10)
    expect(res.planned).toBe(289)
    expect(cache.size).toBe(10)
  })

  it('estimates the size before anything is downloaded', () => {
    const esri = resolveLayer('esri')
    expect(estimateCacheBytes(LAYER, 289)).toBe(289 * LAYER.avgTileBytes)
    expect(formatBytes(1023)).toBe('1023 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
    // The satellite layer is the expensive one for the same area
    expect(estimateCacheBytes(esri, 289)).toBeGreaterThan(estimateCacheBytes(LAYER, 289))
    expect(tileCount(BOUNDS, 10, 12, LAYER.maxZoom)).toBe(395)
    // Tile requests have to be made in CORS mode, or the response cannot be put
    // in the Cache API and the offline cache cannot be filled at all.
    expect(TILE_FETCH_INIT.mode).toBe('cors')
    // The name has to match the workbox runtime route in vite.config.ts, otherwise
    // a tile cached here is not the tile the service worker serves offline.
    expect(TILE_CACHE_NAME).toBe('map-tiles')
  })
})
