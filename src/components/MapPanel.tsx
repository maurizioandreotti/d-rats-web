import { useCallback, useEffect, useRef, useState } from 'react'
import { MapContainer, TileLayer, Marker, Popup, Polyline, CircleMarker, useMap, useMapEvents } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { useStationStore } from '../store/station-store'
import { useConfigStore } from '../store/config-store'
import { StationStatus } from '../types'
import type { MapLayerId, TileBounds } from '../types'
import { toMaidenhead } from '../engine/gps'
import { MAP_LAYERS, resolveLayer, tileCount, TILE_CACHE_NAME, type MapLayer } from '../engine/tiles'
import {
  cacheTiles,
  estimateCacheBytes,
  formatBytes,
  TILE_CACHE_MAX_TILES,
  type CacheRunResult,
} from '../engine/tile-cache'
import { logEvent } from '../store/event-store'
import { parseGpx, gpxBounds, gpxPointCount, type GpxFile } from '../engine/gpx'

// A tile layer can only be served offline for tiles it has already seen, so the
// panel fills the same cache the service worker reads from (#3). The Cache API is
// what the run writes into, and it is not available in every context, so the UI
// says so instead of running a loop that would fail.
const cacheAvailable = typeof caches !== 'undefined'

function tileBoundsOf(bounds: L.LatLngBounds): TileBounds {
  return {
    south: bounds.getSouth(),
    west: bounds.getWest(),
    north: bounds.getNorth(),
    east: bounds.getEast(),
  }
}

// Blue for own position, matching the map legend.
const ownIcon = (callsign: string) => new L.DivIcon({
  html: `<div style="display:flex;flex-direction:column;align-items:center;"><div style="background:var(--accent);width:16px;height:16px;border-radius:50%;border:3px solid white;box-shadow:0 1px 4px rgba(0,0,0,0.4);"></div><span style="margin-top:2px;padding:1px 4px;font-size:10px;font-weight:700;color:#fff;background:rgba(0,0,0,0.55);border-radius:3px;white-space:nowrap;line-height:1.3;">${callsign}</span></div>`,
  iconSize: [28, 44],
  iconAnchor: [14, 32],
  popupAnchor: [0, -32],
  className: '',
})

// Red for other stations, matching the map legend's "station" color.
const stationIcon = (callsign: string) => new L.DivIcon({
  html: `<div style="display:flex;flex-direction:column;align-items:center;"><div style="background:var(--error);width:14px;height:14px;border-radius:50%;border:2px solid white;box-shadow:0 1px 4px rgba(0,0,0,0.4);"></div><span style="margin-top:2px;padding:1px 4px;font-size:10px;font-weight:600;color:#fff;background:rgba(0,0,0,0.55);border-radius:3px;white-space:nowrap;line-height:1.3;">${callsign}</span></div>`,
  iconSize: [28, 44],
  iconAnchor: [14, 32],
  popupAnchor: [0, -32],
  className: '',
})

function MapController() {
  const map = useMap()
  const myPosition = useConfigStore((s) => s.config.myPosition)
  const focusCenter = useConfigStore((s) => s.config.focusCenter)
  const updateConfig = useConfigStore((s) => s.updateConfig)
  const prevPos = useRef(myPosition)

  useEffect(() => {
    if (myPosition && myPosition !== prevPos.current) {
      map.setView([myPosition.lat, myPosition.lon], map.getZoom())
      prevPos.current = myPosition
    }
  }, [myPosition, map])

  useEffect(() => {
    if (focusCenter) {
      map.setView(focusCenter, 12)
      updateConfig({ focusCenter: undefined })
    }
  }, [focusCenter, map, updateConfig])

  useMapEvents({
    moveend() {
      const c = map.getCenter()
      const z = map.getZoom()
      updateConfig({ mapCenter: [c.lat, c.lng], mapZoom: z })
    },
  })

  return null
}

function LocateButton() {
  const map = useMap()

  useEffect(() => {
    const btn = new L.Control({ position: 'topleft' })
    btn.onAdd = () => {
      const div = L.DomUtil.create('div', 'leaflet-bar leaflet-control')
      div.innerHTML = '<a href="#" title="Locate me" style="font-size:18px;line-height:30px;text-align:center;display:block;width:30px;height:30px;">📍</a>'
      div.onclick = (e) => {
        e.preventDefault()
        e.stopPropagation()
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            const position = { lat: pos.coords.latitude, lon: pos.coords.longitude, timestamp: Date.now() }
            useConfigStore.getState().updateConfig({ myPosition: position })
          },
          (err) => {
            console.warn('[MapPanel] Geolocation error:', err.message)
            alert('Could not get your location. Check browser permissions.')
          },
          { enableHighAccuracy: true, timeout: 10000 },
        )
      }
      return div
    }
    btn.addTo(map)
    return () => { btn.remove() }
  }, [map])

  return null
}

// Gives the panel the map instance, so the cache run can read the bounds it is
// showing. MapPanel itself is outside the Leaflet context and cannot call useMap.
function MapBridge({ onMap }: { onMap: (map: L.Map) => void }) {
  const map = useMap()
  useEffect(() => {
    onMap(map)
  }, [map, onMap])
  return null
}

function TileCachePanel({
  map,
  layer,
  running,
  result,
  cachedCount,
  onRun,
  onStop,
  onClear,
}: {
  map: L.Map | null
  layer: MapLayer
  running: boolean
  result: CacheRunResult | null
  cachedCount: number | null
  onRun: (minZoom: number, maxZoom: number) => void
  onStop: () => void
  onClear: () => void
}) {
  const [minZoom, setMinZoom] = useState(map ? map.getZoom() : 12)
  const [maxZoom, setMaxZoom] = useState(map ? Math.min(layer.maxZoom, map.getZoom() + 2) : 14)

  const clamp = (z: number) => Math.max(0, Math.min(layer.maxZoom, z))

  if (!cacheAvailable) {
    return (
      <div className="map-toolbar">
        <span className="map-cache-status">
          The Cache API is not available in this browser context, so tiles cannot be stored for
          offline use — the map shows only what it fetched while online.
        </span>
      </div>
    )
  }

  const bounds = map ? tileBoundsOf(map.getBounds()) : null
  const total = bounds ? tileCount(bounds, clamp(minZoom), clamp(maxZoom), layer.maxZoom) : 0
  const planned = result?.planned ?? Math.min(total, TILE_CACHE_MAX_TILES)

  let status: string
  if (running) {
    status = `Processing ${result?.done ?? 0} of ${planned} tile(s)`
  } else if (result) {
    status =
      `Cached ${result.stored} new, ${result.alreadyCached} already in cache, ${result.failed} failed` +
      (result.stopped ? ' (stopped)' : '') +
      (result.truncated ? ` (plan capped at ${TILE_CACHE_MAX_TILES})` : '')
  } else {
    status = `${planned} tile(s) for this view (~${formatBytes(estimateCacheBytes(layer, planned))})`
  }

  return (
    <div className="map-toolbar">
      <label htmlFor="cache-min-zoom">Cache zooms</label>
      <input
        id="cache-min-zoom"
        type="number"
        min={0}
        max={layer.maxZoom}
        value={minZoom}
        onChange={(e) => setMinZoom(Number(e.target.value))}
      />
      <span>to</span>
      <input
        id="cache-max-zoom"
        type="number"
        min={0}
        max={layer.maxZoom}
        value={maxZoom}
        onChange={(e) => setMaxZoom(Number(e.target.value))}
      />
      <button
        className="btn"
        onClick={() => onRun(clamp(minZoom), clamp(maxZoom))}
        disabled={running || !map}
        title="Downloads the tiles for the area currently on screen and stores them for offline use"
      >
        {running ? 'Caching...' : 'Cache current view'}
      </button>
      {running ? (
        <button className="btn" onClick={onStop}>
          Stop
        </button>
      ) : null}
      <button
        className="btn"
        onClick={onClear}
        disabled={running || cachedCount === 0}
        title={`Removes every stored tile from the "${TILE_CACHE_NAME}" cache`}
      >
        Clear cache
      </button>
      <span className="map-cache-status">
        {status}
        {cachedCount !== null ? ` · ${cachedCount} tile(s) in cache` : ''}
      </span>
    </div>
  )
}

const STATUS_LABEL: Record<number, string> = {
  [StationStatus.Unknown]: 'Unknown',
  [StationStatus.Online]: 'Online',
  [StationStatus.Unattended]: 'Unattended',
  [StationStatus.Offline]: 'Offline',
}

export function MapPanel() {
  const stations = useStationStore((s) => s.stations)
  const config = useConfigStore((s) => s.config)
  const updateConfig = useConfigStore((s) => s.updateConfig)

  const myPosition = config.myPosition
  const layer = resolveLayer(config.mapLayer)
  const stationList = Object.values(stations).filter((s) => s.position)

  const handleDragEnd = useCallback((e: L.LeafletEvent) => {
    const marker = e.target
    const pos = marker.getLatLng()
    updateConfig({ myPosition: { lat: pos.lat, lon: pos.lng, timestamp: Date.now() } })
  }, [updateConfig])

  const [map, setMap] = useState<L.Map | null>(null)
  const [runResult, setRunResult] = useState<CacheRunResult | null>(null)
  const [running, setRunning] = useState(false)
  const [cachedCount, setCachedCount] = useState<number | null>(null)
  const stopRef = useRef(false)

  const readCacheCount = useCallback(async () => {
    if (!cacheAvailable) return
    const cache = await caches.open(TILE_CACHE_NAME)
    setCachedCount((await cache.keys()).length)
  }, [])

  useEffect(() => {
    void readCacheCount()
  }, [readCacheCount])

  const handleCacheRun = useCallback(async (minZoom: number, maxZoom: number) => {
    if (!cacheAvailable || running || !map) return
    const bounds = tileBoundsOf(map.getBounds())
    stopRef.current = false
    setRunning(true)
    setRunResult(null)

    // cacheTiles writes into TILE_CACHE_NAME, which is the cache the service
    // worker's CacheFirst route reads from, so these tiles are the ones an
    // offline map can show.
    const result = await cacheTiles(layer, bounds, minZoom, maxZoom, {
      shouldStop: () => stopRef.current,
      // A capped run can be 10000 tiles; reporting every one would re-render the
      // panel once per tile.
      onProgress: (done, r) => {
        if (done % 25 === 0 || done === r.planned) setRunResult({ ...r })
      },
    })

    setRunResult(result)
    setRunning(false)
    await readCacheCount()
    const line =
      `Tile cache: ${result.stored} stored, ${result.alreadyCached} already cached, ` +
      `${result.failed} failed${result.stopped ? ' (stopped)' : ''}`
    logEvent(line, result.failed > 0 ? 'error' : 'info')
  }, [map, layer, running, readCacheCount])

  const handleCacheClear = useCallback(async () => {
    if (!cacheAvailable) return
    await caches.delete(TILE_CACHE_NAME)
    setCachedCount(0)
    setRunResult(null)
    logEvent('Tile cache cleared', 'info')
  }, [])

  const [gpx, setGpx] = useState<GpxFile | null>(null)

  const handleGpxFile = useCallback(async (file: File) => {
    const parsed = parseGpx(await file.text(), file.name)
    const points = gpxPointCount(parsed)
    if (points === 0) {
      logEvent(`GPX ${file.name}: no usable point — the file has no track point or waypoint`, 'error')
      return
    }
    setGpx(parsed)
    const bounds = gpxBounds(parsed)
    if (map && bounds) {
      map.fitBounds(L.latLngBounds([bounds.south, bounds.west], [bounds.north, bounds.east]))
    }
    logEvent(
      `GPX ${file.name}: ${points} point(s) in ${parsed.tracks.length} track(s), ` +
        `${parsed.waypoints.length} waypoint(s)`,
      'info',
    )
  }, [map])

  return (
    <div>
      <h2>Map</h2>
      <div className="map-toolbar">
        <label htmlFor="map-layer-select">Map layer</label>
        <select
          id="map-layer-select"
          value={layer.id}
          onChange={(e) => updateConfig({ mapLayer: e.target.value as MapLayerId })}
        >
          {MAP_LAYERS.map((l) => (
            <option key={l.id} value={l.id}>{l.label}</option>
          ))}
        </select>
      </div>
      <TileCachePanel
        map={map}
        layer={layer}
        running={running}
        result={runResult}
        cachedCount={cachedCount}
        onRun={handleCacheRun}
        onStop={() => {
          stopRef.current = true
        }}
        onClear={handleCacheClear}
      />
      <div className="map-toolbar">
        <label htmlFor="gpx-file">GPX track</label>
        <input
          id="gpx-file"
          type="file"
          accept=".gpx"
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (file) void handleGpxFile(file)
          }}
        />
        <button
          className="btn"
          onClick={() => setGpx(null)}
          disabled={!gpx}
          title="Remove the loaded track from the map"
        >
          Clear track
        </button>
        <span className="map-cache-status">
          {gpx ? `${gpx.name}: ${gpxPointCount(gpx)} point(s)` : 'No track loaded'}
        </span>
      </div>
      <div className="map-container">
        <MapContainer
          center={myPosition ? [myPosition.lat, myPosition.lon] : config.mapCenter}
          zoom={config.mapZoom}
          maxZoom={layer.maxZoom}
          className="map-inner"
        >
          <TileLayer
            // key remounts the layer on change: Leaflet keeps the maxZoom it was
            // constructed with, so a layer switch has to rebuild the tile layer.
            key={layer.id}
            attribution={layer.attribution}
            url={layer.url}
            maxZoom={layer.maxZoom}
          />
          <MapController />
          <LocateButton />
          <MapBridge onMap={setMap} />

          {myPosition && (
            <Marker
              position={[myPosition.lat, myPosition.lon]}
              icon={ownIcon(config.myCallsign || 'ME')}
              draggable={true}
              eventHandlers={{ dragend: handleDragEnd }}
            >
              <Popup>
                <strong>{config.myCallsign || 'My Position'}</strong>
                <br />
                {myPosition.lat.toFixed(4)}, {myPosition.lon.toFixed(4)}
                <br />
                QTH: {toMaidenhead(myPosition.lat, myPosition.lon)}
                <br />
                <em>Drag to adjust</em>
              </Popup>
            </Marker>
          )}

          {stationList.map((s) => (
            <Marker
              key={s.callsign}
              position={[s.position!.lat, s.position!.lon]}
              icon={stationIcon(s.callsign)}
            >
              <Popup>
                <strong>{s.callsign}</strong>
                <br />
                {s.position!.lat.toFixed(4)}, {s.position!.lon.toFixed(4)}
                <br />
                QTH: {toMaidenhead(s.position!.lat, s.position!.lon)}
                <br />
                Status: {STATUS_LABEL[s.status] ?? 'Unknown'}
              </Popup>
            </Marker>
          ))}
          {gpx?.tracks.length
            ? gpx.tracks.map((track) => (
                <Polyline
                  key={track.name}
                  positions={track.points.map((p) => [p.lat, p.lon])}
                  pathOptions={{ color: '#7c3aed', weight: 3 }}
                >
                  <Popup>{track.name}</Popup>
                </Polyline>
              ))
            : null}
          {gpx?.waypoints.length
            ? gpx.waypoints.map((p, i) => (
                <CircleMarker
                  key={`wpt-${i}`}
                  center={[p.lat, p.lon]}
                  radius={4}
                  pathOptions={{ color: '#7c3aed', weight: 2 }}
                />
              ))
            : null}
        </MapContainer>
      </div>

      <div className="legend">
        <span className="legend-dot own" /> My Position
        <span className="legend-dot station" /> Stations
        <span className="legend-dot gpx" /> GPX track
      </div>

      <p className="note">
        Drag marker to adjust position, or use the 📍 button for GPS location.
        Set coordinates in the Config tab.
        Tiles stored with "Cache current view" are what the map can show offline.
        A loaded GPX track is drawn for this session only and is not stored.
      </p>
    </div>
  )
}
