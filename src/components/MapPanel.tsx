import { useEffect, useRef, useCallback } from 'react'
import { MapContainer, TileLayer, Marker, Popup, useMap, useMapEvents } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { useStationStore } from '../store/station-store'
import { useConfigStore } from '../store/config-store'
import { StationStatus } from '../types'
import { toMaidenhead } from '../engine/gps'
import { toMaidenhead as toMaidenheadFormat } from '../utils/format'

// Maidenhead grid overlay - draws field/square grid lines and labels
function MaidenheadGrid() {
  const map = useMap()
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const draw = () => {
      const size = map.getSize()
      canvas.width = size.x * window.devicePixelRatio
      canvas.height = size.y * window.devicePixelRatio
      canvas.style.width = `${size.x}px`
      canvas.style.height = `${size.y}px`
      ctx.scale(window.devicePixelRatio, window.devicePixelRatio)

      const bounds = map.getBounds()
      const zoom = map.getZoom()

      // Clear
      ctx.clearRect(0, 0, size.x, size.y)

      // Grid parameters: field (20°x10°), square (2°x1°), subsquare (5'x2.5')
      // Draw fields at zoom < 6, squares at zoom < 9, subsquares at zoom >= 9
      let lonStep: number, latStep: number, labelStep: number, showLabels: boolean
      if (zoom < 6) {
        lonStep = 20; latStep = 10; labelStep = 1; showLabels = true
      } else if (zoom < 9) {
        lonStep = 2; latStep = 1; labelStep = 1; showLabels = true
      } else {
        lonStep = 5/60; latStep = 2.5/60; labelStep = 12; showLabels = zoom >= 11
      }

      const lonStart = Math.floor(bounds.getWest() / lonStep) * lonStep
      const lonEnd = Math.ceil(bounds.getEast() / lonStep) * lonStep
      const latStart = Math.floor(bounds.getSouth() / latStep) * latStep
      const latEnd = Math.ceil(bounds.getNorth() / latStep) * latStep

      ctx.strokeStyle = zoom < 6 ? 'rgba(255,255,255,0.3)' : 'rgba(255,255,255,0.2)'
      ctx.lineWidth = zoom < 6 ? 2 : 1
      ctx.fillStyle = 'rgba(255,255,255,0.9)'
      ctx.font = '10px monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'

      // Draw longitude lines
      for (let lon = lonStart; lon <= lonEnd; lon += lonStep) {
        const pts = []
        for (let lat = latStart; lat <= latEnd; lat += Math.max(latStep, 0.1)) {
          const p = map.latLngToContainerPoint([lat, lon])
          pts.push(p)
        }
        if (pts.length > 1) {
          ctx.beginPath()
          ctx.moveTo(pts[0].x, pts[0].y)
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y)
          ctx.stroke()
        }
      }

      // Draw latitude lines
      for (let lat = latStart; lat <= latEnd; lat += latStep) {
        const pts = []
        for (let lon = lonStart; lon <= lonEnd; lon += Math.max(lonStep, 0.1)) {
          const p = map.latLngToContainerPoint([lat, lon])
          pts.push(p)
        }
        if (pts.length > 1) {
          ctx.beginPath()
          ctx.moveTo(pts[0].x, pts[0].y)
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y)
          ctx.stroke()
        }
      }

      // Draw labels at grid intersections (every labelStep)
      if (showLabels) {
        for (let lon = lonStart; lon <= lonEnd; lon += lonStep * labelStep) {
          for (let lat = latStart; lat <= latEnd; lat += latStep * labelStep) {
            const center = map.latLngToContainerPoint([lat, lon])
            // Only label if center is visible on screen
            if (center.x >= 0 && center.x <= size.x && center.y >= 0 && center.y <= size.y) {
              const grid = toMaidenheadFormat(lat, lon)
              ctx.fillText(grid, center.x, center.y)
            }
          }
        }
      }
    }

    map.on('moveend zoomend resize', draw)
    draw()
    return () => { map.off('moveend zoomend resize', draw) }
  }, [map])

  return <canvas ref={canvasRef} className="maidenhead-grid" style={{position: 'absolute', top: 0, left: 0, pointerEvents: 'none'}} />
}

// Need to import useMap and useEffect
import { useMap } from 'react-leaflet'
import { useEffect, useRef, useCallback } from 'react'
  html: `<div style="display:flex;flex-direction:column;align-items:center;"><div style="background:var(--accent);width:16px;height:16px;border-radius:50%;border:3px solid white;box-shadow:0 1px 4px rgba(0,0,0,0.4);"></div><span style="margin-top:2px;padding:1px 4px;font-size:10px;font-weight:700;color:#fff;background:rgba(0,0,0,0.55);border-radius:3px;white-space:nowrap;line-height:1.3;">${callsign}</span></div>`,
  iconSize: [28, 44],
  iconAnchor: [14, 32],
  popupAnchor: [0, -32],
  className: '',
})

// Red for other stations, matching the map legend's existing "station" color
// (the legend already defined blue/red for own/station — the markers just
// weren't using them).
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
  const stationList = Object.values(stations).filter((s) => s.position)

  const handleDragEnd = useCallback((e: L.LeafletEvent) => {
    const marker = e.target
    const pos = marker.getLatLng()
    updateConfig({ myPosition: { lat: pos.lat, lon: pos.lng, timestamp: Date.now() } })
  }, [updateConfig])

  return (
    <div>
      <h2>Map</h2>
      <div className="map-container">
        <MapContainer
          center={myPosition ? [myPosition.lat, myPosition.lon] : config.mapCenter}
          zoom={config.mapZoom}
          className="map-inner"
        >
          <TileLayer
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
            url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
          />
          <MapController />
          <LocateButton />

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
        </MapContainer>
      </div>

      <div className="legend">
        <span className="legend-dot own" /> My Position
        <span className="legend-dot station" /> Stations
      </div>

      <p className="note">
        Drag marker to adjust position, or use the 📍 button for GPS location.
        Set coordinates in the Config tab.
      </p>
    </div>
  )
}
