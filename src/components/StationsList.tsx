import { useCallback, useState, useEffect } from 'react'
import { useStationStore } from '../store/station-store'
import { usePingStore } from '../store/ping-store'
import { usePortStore } from '../store/port-store'
import { useConfigStore } from '../store/config-store'
import { StationStatus } from '../types'
import type { DDT2Frame } from '../types'
import type { ChatEngine } from '../engine/chat'
import type { SessionManager } from '../engine/session-mgr'
import { SESSION_POSITION } from '../engine/ddt2'
import { useEventStore } from '../store/event-store'
import type { EventLogEntry } from '../store/event-store'

// A request that does nothing has to be visible somewhere: the Pings panel records
// what was asked for, so an operator cannot tell an app-side no-op from a radio that
// never keyed up. Anything that stops a send is written to the Events panel too (#8).
function logEvent(text: string, type: EventLogEntry['type'] = 'error') {
  useEventStore.getState().addEvent({ time: Date.now(), text, type })
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

interface ContextMenu {
  x: number
  y: number
  callsign: string
}

interface StationsListProps {
  chatRef: React.MutableRefObject<ChatEngine | null>
  sessionMgrRef: React.MutableRefObject<SessionManager | null>
  onShowOnMap?: (callsign: string) => void
}

export function StationsList({ chatRef, sessionMgrRef, onShowOnMap }: StationsListProps) {
  const stations = useStationStore((s) => s.stations)
  const addPing = usePingStore((s) => s.addPing)
  const portStatuses = usePortStore((s) => s.statuses)
  const ports = useConfigStore((s) => s.config.ports)
  const myCallsign = useConfigStore((s) => s.config.myCallsign)
  const removeStation = useStationStore((s) => s.removeStation)
  const connectedPorts = ports.filter((p) => portStatuses[p.name] === 'connected')
  // Own callsign pinned at the top so it can't be confused with the rest of
  // the heard stations (#16)
  const stationList = Object.values(stations).sort((a, b) => {
    const aOwn = a.callsign === myCallsign ? 0 : 1
    const bOwn = b.callsign === myCallsign ? 0 : 1
    if (aOwn !== bOwn) return aOwn - bOwn
    return b.lastHeard - a.lastHeard
  })
  const [pingingAll, setPingingAll] = useState(false)
  const [requestingPos, setRequestingPos] = useState(false)
  const [ctxMenu, setCtxMenu] = useState<ContextMenu | null>(null)

  useEffect(() => {
    if (!ctxMenu) return
    const close = () => setCtxMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [ctxMenu])

  const handleContextMenu = useCallback((e: React.MouseEvent, callsign: string) => {
    e.preventDefault()
    e.stopPropagation()
    setCtxMenu({ x: e.clientX, y: e.clientY, callsign })
  }, [setCtxMenu])

  const handlePing = useCallback(
    async (callsign: string) => {
      addPing({ from: 'me', to: callsign, type: 'request', data: 'Ping Request', timestamp: Date.now() })
      const chat = chatRef.current
      if (!chat) {
        logEvent(`Ping ${callsign}: chat engine is not connected, nothing was written`)
        return
      }
      try {
        await chat.sendPing(callsign)
      } catch (err) {
        logEvent(`Ping ${callsign} failed: ${errorMessage(err)}`)
        console.error('[StationsList] Ping failed:', err)
      }
    },
    [chatRef, addPing],
  )

  const handlePingAll = useCallback(async () => {
    if (pingingAll) return
    setPingingAll(true)

    if (connectedPorts.length === 0) {
      logEvent('Ping All: no connected ports, nothing was written')
      setPingingAll(false)
      return
    }
    const chat = chatRef.current
    if (!chat) {
      logEvent('Ping All: chat engine is not connected, nothing was written')
      setPingingAll(false)
      return
    }

    for (const port of connectedPorts) {
      addPing({ from: 'me', to: 'CQCQCQ', type: 'request', data: 'Ping Request', timestamp: Date.now() })
      try {
        await chat.sendPing('CQCQCQ', undefined, port.name)
      } catch (err) {
        logEvent(`Ping All on ${port.name} failed: ${errorMessage(err)}`)
        console.error('[StationsList] Ping all failed on port', port.name, err)
      }
      await new Promise(r => setTimeout(r, 500))
    }

    setPingingAll(false)
  }, [connectedPorts, chatRef, addPing, pingingAll])

  const handleRequestPos = useCallback(async (callsign: string) => {
    const sessionMgr = sessionMgrRef.current
    if (!sessionMgr) {
      logEvent(`Request Position ${callsign}: session manager is not connected, nothing was written`)
      return
    }

    if (connectedPorts.length === 0) {
      logEvent(`Request Position ${callsign}: no connected ports, nothing was written`)
      return
    }
    const data = new TextEncoder().encode('position?')

    for (const port of connectedPorts) {
      addPing({ from: 'me', to: callsign, type: 'position_request', data: 'Position Request', timestamp: Date.now() })
      const frame: DDT2Frame = {
        header: {
          magic: 0x22,
          seq: 0,
          sessionId: SESSION_POSITION,
          type: 0,
          checksum: 0,
          length: data.length,
          sourceStation: sessionMgr.getStation(),
          destStation: callsign,
        },
        data,
      }
      try {
        await sessionMgr.outgoing(frame, port.name)
      } catch (err) {
        logEvent(`Request Position ${callsign} on ${port.name} failed: ${errorMessage(err)}`)
        console.error('[StationsList] Position request failed for', callsign, err)
      }
    }
  }, [connectedPorts, sessionMgrRef, addPing])

  const handleRequestAllPositions = useCallback(async () => {
    const sessionMgr = sessionMgrRef.current
    if (requestingPos) return
    if (!sessionMgr) {
      logEvent('Request All Pos: session manager is not connected, nothing was written')
      return
    }
    setRequestingPos(true)

    if (connectedPorts.length === 0) {
      logEvent('Request All Pos: no connected ports, nothing was written')
      setRequestingPos(false)
      return
    }
    const data = new TextEncoder().encode('position?')

    for (const port of connectedPorts) {
      addPing({ from: 'me', to: 'CQCQCQ', type: 'position_request', data: 'Position Request', timestamp: Date.now() })
      const frame: DDT2Frame = {
        header: {
          magic: 0x22,
          seq: 0,
          sessionId: SESSION_POSITION,
          type: 0,
          checksum: 0,
          length: data.length,
          sourceStation: sessionMgr.getStation(),
          destStation: 'CQCQCQ',
        },
        data,
      }
      try {
        await sessionMgr.outgoing(frame, port.name)
      } catch (err) {
        logEvent(`Request All Pos on ${port.name} failed: ${errorMessage(err)}`)
        console.error('[StationsList] Position request failed on port', port.name, err)
      }
      await new Promise(r => setTimeout(r, 500))
    }

    setRequestingPos(false)
  }, [connectedPorts, sessionMgrRef, addPing, requestingPos])

  const handleQrzLookup = useCallback((callsign: string) => {
    window.open(`https://www.qrz.com/db/${callsign}`, '_blank', 'noopener')
  }, [])

  const handleRemove = useCallback((callsign: string) => {
    removeStation(callsign)
    setCtxMenu(null)
  }, [removeStation, setCtxMenu])

  const handleClearAll = useCallback(() => {
    if (window.confirm('Remove all stations from the heard list?')) {
      const clearStations = useStationStore.getState().clearStations
      clearStations()
    }
  }, [])

  return (
    <div className="station-list-compact">
      <div className="station-list-toolbar">
        <button
          className="btn-ping-all"
          onClick={handlePingAll}
          disabled={pingingAll}
          title={connectedPorts.length
            ? `Writes to every connected port: ${connectedPorts.map((p) => p.name).join(', ')}`
            : 'No connected ports — nothing can be written'}
        >
          {pingingAll ? 'Pinging...' : 'Ping All'}
        </button>
        <button
          className="btn-reqpos-all"
          onClick={handleRequestAllPositions}
          disabled={requestingPos}
          title={connectedPorts.length
            ? `Writes to every connected port: ${connectedPorts.map((p) => p.name).join(', ')}`
            : 'No connected ports — nothing can be written'}
        >
          {requestingPos ? 'Requesting...' : 'Request All Pos'}
        </button>
        <button className="btn-clear-all" onClick={handleClearAll} title="Clear all stations">
          Clear All
        </button>
        <span className="station-list-ports" title="Requests are only written to connected ports">
          {connectedPorts.length} of {ports.length} port(s) connected
        </span>
      </div>
      {stationList.length === 0 ? (
        <p className="empty-state">No stations heard</p>
      ) : (
        stationList.map((s) => (
          <div key={s.callsign} className={`station-item ${s.callsign === myCallsign ? 'own' : ''}`} onContextMenu={(e) => handleContextMenu(e, s.callsign)}>
            <span
              className={`status-dot ${s.position ? 'gps' : s.status === StationStatus.Online ? 'online' : s.status === StationStatus.Unattended ? 'warning' : 'offline'}`}
              title={s.position ? 'GPS position available' : ''}
            />
            <span className="station-call">{s.callsign}{s.callsign === myCallsign ? <span className="me-badge"> (me)</span> : null}{s.position ? <span className="gps-badge"> GPS</span> : null}</span>
            <span className="station-time">{new Date(s.lastHeard).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
          </div>
        ))
      )}
      {ctxMenu && (
        <>
          <div className="ctx-backdrop" onClick={() => setCtxMenu(null)} onContextMenu={(e) => { e.preventDefault(); setCtxMenu(null) }} />
          <div className="ctx-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }}>
            <button className="ctx-item" onClick={() => { handlePing(ctxMenu.callsign); setCtxMenu(null) }}>Ping {ctxMenu.callsign}</button>
            <button className="ctx-item" onClick={() => { handleRequestPos(ctxMenu.callsign); setCtxMenu(null) }}>Request Position</button>
            {stations[ctxMenu.callsign]?.position && (
              <button className="ctx-item" onClick={() => { onShowOnMap?.(ctxMenu.callsign); setCtxMenu(null) }}>Show on Map</button>
            )}
            <button className="ctx-item" onClick={() => { handleQrzLookup(ctxMenu.callsign); setCtxMenu(null) }}>Lookup on QRZ</button>
            <button className="ctx-item ctx-danger" onClick={() => handleRemove(ctxMenu.callsign)}>Remove from List</button>
          </div>
        </>
      )}
    </div>
  )
}
