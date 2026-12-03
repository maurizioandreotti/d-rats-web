import type { TileBounds } from '../types'

export interface GpxPoint {
  lat: number
  lon: number
  ele?: number
  time?: string
}

export interface GpxTrack {
  name: string
  points: GpxPoint[]
}

export interface GpxFile {
  /** File name is not in the GPX itself; the caller passes what it was loaded from. */
  name: string
  tracks: GpxTrack[]
  waypoints: GpxPoint[]
}

// A point with a missing or unparseable coordinate is skipped rather than kept:
// one bad node in a file exported by another program would otherwise move the map
// to NaN and draw nothing at all.
function readPoint(node: Element): GpxPoint | null {
  // An empty attribute reads as 0 through Number(), which is a real coordinate at
  // the equator, so a missing value has to be rejected before the conversion.
  const latText = node.getAttribute('lat')?.trim()
  const lonText = node.getAttribute('lon')?.trim()
  if (!latText || !lonText) return null
  const lat = Number(latText)
  const lon = Number(lonText)
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return null
  }
  const point: GpxPoint = { lat, lon }
  const ele = node.querySelector('ele')?.textContent
  if (ele) {
    const eleValue = Number(ele)
    if (Number.isFinite(eleValue)) point.ele = eleValue
  }
  const time = node.querySelector('time')?.textContent
  if (time) point.time = time
  return point
}

export function parseGpx(text: string, name = 'track'): GpxFile {
  const doc = new DOMParser().parseFromString(text, 'application/xml')
  const file: GpxFile = { name, tracks: [], waypoints: [] }

  if (doc.querySelector('parsererror')) return file

  const tracks = Array.from(doc.querySelectorAll('trk'))
  for (const trk of tracks) {
    const trackName = trk.querySelector('name')?.textContent?.trim() || `Track ${file.tracks.length + 1}`
    const points: GpxPoint[] = []
    // A trkpt has to sit inside a trkseg in a valid file, but querying them under
    // the track also covers the files that put them directly under trk.
    for (const node of trk.querySelectorAll('trkpt')) {
      const point = readPoint(node)
      if (point) points.push(point)
    }
    if (points.length > 0) file.tracks.push({ name: trackName, points })
  }

  for (const node of doc.querySelectorAll('wpt')) {
    const point = readPoint(node)
    if (point) file.waypoints.push(point)
  }

  return file
}

export function gpxPointCount(file: GpxFile): number {
  return file.tracks.reduce((sum, t) => sum + t.points.length, 0) + file.waypoints.length
}

// Bounds of everything the file contains, as the shape tile-cache already accepts.
export function gpxBounds(file: GpxFile): TileBounds | null {
  const points = [...file.waypoints, ...file.tracks.flatMap((t) => t.points)]
  if (points.length === 0) return null
  const lats = points.map((p) => p.lat)
  const lons = points.map((p) => p.lon)
  return {
    south: Math.min(...lats),
    north: Math.max(...lats),
    west: Math.min(...lons),
    east: Math.max(...lons),
  }
}
