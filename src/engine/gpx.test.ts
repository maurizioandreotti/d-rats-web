// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { parseGpx, gpxBounds, gpxPointCount } from './gpx'

// Files from the field are not always what a strict GPX validator accepts: exports
// put trkpt directly under trk, some carry a waypoint and no track, and a bad node
// has to be skipped instead of moving the map to NaN.
const SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="d-rats-web-test">
  <trk>
    <name>Field walk</name>
    <trkseg>
      <trkpt lat="45.9001" lon="12.6001"><ele>120</ele><time>2026-12-03T09:00:00Z</time></trkpt>
      <trkpt lat="45.9010" lon="12.6050"><ele>131</ele></trkpt>
    </trkseg>
  </trk>
  <wpt lat="45.9020" lon="12.6100"><name>QTH</name></wpt>
</gpx>`

describe('GPX load (#5)', () => {
  it('reads tracks, segments and waypoints', () => {
    const file = parseGpx(SAMPLE, 'walk.gpx')
    expect(file.name).toBe('walk.gpx')
    expect(file.tracks).toHaveLength(1)
    expect(file.tracks[0]!.name).toBe('Field walk')
    expect(file.tracks[0]!.points).toHaveLength(2)
    expect(file.tracks[0]!.points[0]).toEqual({
      lat: 45.9001,
      lon: 12.6001,
      ele: 120,
      time: '2026-12-03T09:00:00Z',
    })
    expect(file.waypoints).toHaveLength(1)
    expect(gpxPointCount(file)).toBe(3)
  })

  it('accepts trkpt placed directly under trk', () => {
    const file = parseGpx('<gpx><trk><name>A</name><trkpt lat="45.5" lon="12.5"/></trk></gpx>')
    expect(file.tracks[0]!.points).toHaveLength(1)
  })

  it('skips points without usable coordinates instead of failing the file', () => {
    const file = parseGpx(
      '<gpx><trk><name>A</name><trkseg>' +
        '<trkpt lat="45.5" lon="12.5"/>' +
        '<trkpt lat="" lon="12.5"/>' +
        '<trkpt lat="45.5" lon="not-a-number"/>' +
        '<trkpt lat="91" lon="12.5"/>' +
        '</trkseg></trk></gpx>',
    )
    expect(file.tracks[0]!.points).toHaveLength(1)
  })

  it('returns nothing for a file that is not GPX', () => {
    const file = parseGpx('<html><body>not gpx</body></html>')
    expect(file.tracks).toHaveLength(0)
    expect(file.waypoints).toHaveLength(0)
    expect(gpxBounds(file)).toBeNull()
  })

  it('bounds cover every point, tracks and waypoints together', () => {
    const file = parseGpx(SAMPLE)
    expect(gpxBounds(file)).toEqual({ south: 45.9001, west: 12.6001, north: 45.9020, east: 12.6100 })
  })
})
