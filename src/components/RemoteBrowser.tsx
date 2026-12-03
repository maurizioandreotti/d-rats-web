import { useState, useCallback, useEffect } from 'react'
import { useRpcStore } from '../store/rpc-store'
import { useEventStore } from '../store/event-store'
import { useFileStore } from '../store/file-store'
import type { RPCEngine } from '../engine/rpc'
import type { PortConfig } from '../types'
import { errorText } from '../utils/format'

interface RemoteBrowserProps {
  rpcRef: React.MutableRefObject<RPCEngine | null>
  heardStations: string[]
  station: string
  onStationChange: (station: string) => void
  connectedPorts: PortConfig[]
  port: string
  onPortChange: (port: string) => void
}

// The wire format packs size and date into one string, e.g.
// "52.0 KB (01:53:01 2012-09-26)" — split it back apart for display only.
function splitInfo(info: string): { size: string; date: string } {
  const match = info.match(/^(.*?)\s*\((.*)\)\s*$/)
  return match ? { size: match[1]!, date: match[2]! } : { size: info, date: '' }
}

export function RemoteBrowser({
  rpcRef,
  heardStations,
  station,
  onStationChange,
  connectedPorts,
  port,
  onPortChange,
}: RemoteBrowserProps) {
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const [busy, setBusy] = useState<'download' | 'delete' | null>(null)

  const listings = useRpcStore((s) => s.listings)
  const setConnecting = useRpcStore((s) => s.setConnecting)
  const setConnected = useRpcStore((s) => s.setConnected)
  const setError = useRpcStore((s) => s.setError)
  const setDisconnected = useRpcStore((s) => s.setDisconnected)
  const addTransfer = useFileStore((s) => s.addTransfer)
  const updateTransfer = useFileStore((s) => s.updateTransfer)
  const listing = station ? listings[station] : undefined
  const isConnected = listing?.status === 'connected'

  useEffect(() => {
    setSelectedFile(null)
  }, [station])

  const handleConnect = useCallback(async () => {
    if (!station || !rpcRef.current) return
    setConnecting(station)
    try {
      const files = await rpcRef.current.listFiles(station, port || undefined)
      setConnected(station, files)
    } catch (err) {
      setError(station, err instanceof Error ? err.message : String(err))
    }
  }, [station, port, rpcRef, setConnecting, setConnected, setError])

  const handleDisconnect = useCallback(() => {
    if (!station) return
    setDisconnected(station)
    setSelectedFile(null)
  }, [station, setDisconnected])

  const handleDownload = useCallback(async () => {
    if (!station || !selectedFile || !rpcRef.current) return
    setBusy('download')

    // A row is put here at the moment we ask. The Transfers card would otherwise
    // stay empty during the whole wait, because a receive row is normally created by
    // the peer's offer — and on a real link that offer is exactly the thing that gets
    // lost. The same row is filled when the offer arrives: setOnOffer updates the
    // pending row for the same station + filename instead of adding a second one.
    const id = crypto.randomUUID()
    addTransfer({
      id,
      sessionId: -1,
      filename: selectedFile,
      size: 0,
      transferred: 0,
      direction: 'receive',
      state: 'awaiting-offer',
      station,
      timestamp: Date.now(),
    })

    try {
      const result = await rpcRef.current.pullFile(station, selectedFile, port || undefined)
      // The refusal the peer gave is the fact the row has to carry. A row that only says `error`
      // cannot be read after the fact without the Events tab, and a refused pull and a download that
      // stalled on the air are different failures.
      if (!result.ok) updateTransfer(id, { state: 'error', timestamp: Date.now(), cause: result.message })
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: result.ok
          ? `[RPC] Download "${selectedFile}" from ${station} accepted — incoming transfer will appear in Transfers above`
          : `[RPC] Download "${selectedFile}" from ${station} failed: ${result.message}`,
        type: 'frame',
      })
    } catch (err) {
      const cause = errorText(err)
      updateTransfer(id, { state: 'error', timestamp: Date.now(), cause })
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[RPC] Download "${selectedFile}" from ${station} failed: ${cause}`,
        type: 'frame',
      })
    } finally {
      setBusy(null)
    }
  }, [station, selectedFile, port, rpcRef, addTransfer, updateTransfer])

  const handleDelete = useCallback(async () => {
    if (!station || !selectedFile || !rpcRef.current) return

    // The password prompt is not a confirmation: typing it is not the same as
    // deciding to remove the file, and on a remote station the deletion happens
    // on the peer's disk with nothing left to recover.
    if (!window.confirm(`Delete "${selectedFile}" on ${station}? This cannot be undone.`)) return

    const password = window.prompt(`Password to delete "${selectedFile}" on ${station}:`)
    if (password === null) return

    setBusy('delete')
    try {
      const result = await rpcRef.current.deleteFile(station, selectedFile, password, port || undefined)
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: result.ok
          ? `[RPC] Delete "${selectedFile}" on ${station} accepted: ${result.message}`
          : `[RPC] Delete "${selectedFile}" on ${station} failed: ${result.message}`,
        type: 'frame',
      })
      if (!result.ok) return
      setSelectedFile(null)
      const files = await rpcRef.current.listFiles(station, port || undefined)
      setConnected(station, files)
    } catch (err) {
      // A delete that never answers is a rejection, not a `result`, so without this the pane showed
      // nothing at all after 30 s and the only trace was the console — which is exactly what
      // "the Delete button does nothing" looks like from the UI. Same shape as handleDownload.
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[RPC] Delete "${selectedFile}" on ${station} failed: ${err instanceof Error ? err.message : String(err)}`,
        type: 'error',
      })
    } finally {
      setBusy(null)
    }
  }, [station, selectedFile, port, rpcRef, setConnected])

  return (
    <div className="file-pane">
      <div className="file-pane-header file-pane-header-wrap">
        <h3>Remote</h3>
        <select value={station} onChange={(e) => onStationChange(e.target.value)}>
          <option value="">-- Station --</option>
          {heardStations.map((call) => (
            <option key={call} value={call}>{call}</option>
          ))}
        </select>
        {connectedPorts.length > 0 && (
          <select value={port} onChange={(e) => onPortChange(e.target.value)}>
            {connectedPorts.map((p) => (
              <option key={p.name} value={p.name}>{p.name}</option>
            ))}
          </select>
        )}
        <div className="file-pane-toolbar">
          <button className="btn btn-sm btn-primary" onClick={handleConnect} disabled={!station || listing?.status === 'connecting'}>
            {listing?.status === 'connecting' ? 'Connecting…' : isConnected ? 'Refresh' : 'Connect'}
          </button>
          <button className="btn btn-sm" onClick={handleDisconnect} disabled={!isConnected}>
            Disconnect
          </button>
          <button className="btn btn-sm" onClick={handleDownload} disabled={!isConnected || !selectedFile || busy !== null}>
            {busy === 'download' ? 'Downloading…' : 'Download'}
          </button>
          <button className="btn btn-sm btn-danger-outline" onClick={handleDelete} disabled={!isConnected || !selectedFile || busy !== null}>
            {busy === 'delete' ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      </div>

      {heardStations.length === 0 && (
        <p className="empty-state">No stations heard yet — a station must be heard before you can browse its files.</p>
      )}
      {listing?.status === 'error' && <p className="empty-state">{listing.error}</p>}
      {isConnected && listing.files.length === 0 && (
        <p className="empty-state">{station} has no shared files.</p>
      )}

      {isConnected && listing.files.length > 0 && (
        <table className="file-table">
          <thead>
            <tr>
              <th></th>
              <th>Filename</th>
              <th>Size</th>
              <th>Date</th>
            </tr>
          </thead>
          <tbody>
            {listing.files.map((f) => {
              const { size, date } = splitInfo(f.info)
              return (
                <tr key={f.name} className={selectedFile === f.name ? 'selected' : ''} onClick={() => setSelectedFile(f.name)}>
                  <td><input type="radio" checked={selectedFile === f.name} onChange={() => setSelectedFile(f.name)} onClick={(e) => e.stopPropagation()} /></td>
                  <td>{f.name}</td>
                  <td>{size}</td>
                  <td>{date}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </div>
  )
}
