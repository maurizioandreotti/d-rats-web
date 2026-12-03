import { TILE_CACHE_NAME, TILE_FETCH_INIT, tileCount, tileRange, tileUrl, type MapLayer } from './tiles'
import type { TileBounds } from '../types'

export interface TileRef {
  z: number
  x: number
  y: number
}

// The cap exists because an area at a high zoom is not a small number: a
// commutable region at zooms 10-15 is tens of thousands of tiles, which the
// storage quota and the tile hosts would not take kindly to.
export const TILE_CACHE_MAX_TILES = 10000
const DEFAULT_CONCURRENCY = 4

export interface CachePlan {
  tiles: TileRef[]
  /** True when the tile count exceeded the cap, so the area was cut short. */
  truncated: boolean
  /** Tiles needed for the whole area, before the cap. */
  total: number
}

export function buildCachePlan(
  layer: MapLayer,
  bounds: TileBounds,
  minZoom: number,
  maxZoom: number,
  limit = TILE_CACHE_MAX_TILES,
): CachePlan {
  const total = tileCount(bounds, minZoom, maxZoom, layer.maxZoom)
  const tiles: TileRef[] = []
  for (let z = minZoom; z <= Math.min(maxZoom, layer.maxZoom); z++) {
    const r = tileRange(bounds, z)
    for (let x = r.minX; x <= r.maxX; x++) {
      for (let y = r.minY; y <= r.maxY; y++) {
        if (tiles.length >= limit) return { tiles, truncated: true, total }
        tiles.push({ z, x, y })
      }
    }
  }
  return { tiles, truncated: false, total }
}

export function estimateCacheBytes(layer: MapLayer, count: number): number {
  return count * layer.avgTileBytes
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// Minimal shape of the Cache API the panel uses, so the loop can be tested
// without a service worker or a network.
export interface CacheLike {
  put(request: string, response: Response): Promise<unknown>
  match(request: string): Promise<Response | undefined>
  keys(): Promise<unknown[]>
}

export interface CacheRunResult {
  planned: number
  stored: number
  /** Already in the cache — not re-fetched, so an offline repeat is cheap. */
  alreadyCached: number
  failed: number
  truncated: boolean
  /** Tiles actually processed, which is fewer than planned when the run stopped early. */
  done: number
  stopped: boolean
  /** Bytes counted from content-length when the host reported it. */
  bytes: number
}

export interface CacheRunOptions {
  concurrency?: number
  limit?: number
  fetchImpl?: (url: string) => Promise<Response>
  cache?: CacheLike
  /** Checked before each tile so a long run can be stopped from the UI. */
  shouldStop?: () => boolean
  /** Called on every tile so the panel can show progress. */
  onProgress?: (done: number, result: CacheRunResult) => void
}

export async function cacheTiles(
  layer: MapLayer,
  bounds: TileBounds,
  minZoom: number,
  maxZoom: number,
  options: CacheRunOptions = {},
): Promise<CacheRunResult> {
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY)
  const limit = options.limit ?? TILE_CACHE_MAX_TILES
  const fetchImpl = options.fetchImpl ?? ((url: string) => fetch(url, TILE_FETCH_INIT))
  const cache = options.cache ?? (await caches.open(TILE_CACHE_NAME))

  const plan = buildCachePlan(layer, bounds, minZoom, maxZoom, limit)
  const result: CacheRunResult = {
    planned: plan.tiles.length,
    stored: 0,
    alreadyCached: 0,
    failed: 0,
    truncated: plan.truncated,
    done: 0,
    stopped: false,
    bytes: 0,
  }

  const queue = plan.tiles
  let next = 0

  async function worker(): Promise<void> {
    while (next < queue.length) {
      if (options.shouldStop?.()) {
        result.stopped = true
        break
      }
      const tile = queue[next++]!
      const url = tileUrl(layer, tile.z, tile.x, tile.y)
      try {
        const existing = await cache.match(url)
        if (existing) {
          result.alreadyCached += 1
        } else {
          const res = await fetchImpl(url)
          if (!res.ok) {
            result.failed += 1
          } else {
            const len = Number(res.headers.get('content-length') ?? 0)
            if (len > 0) result.bytes += len
            await cache.put(url, res)
            result.stored += 1
          }
        }
      } catch {
        result.failed += 1
      }
      result.done += 1
      options.onProgress?.(result.done, result)
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker))
  return result
}
