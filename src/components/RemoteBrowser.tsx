import { useState, useCallback, useEffect } from 'react'
import { useRpcStore } from '../store/rpc-store'
import { useEventStore } from '../store/event-store'
import { useFileStore } from '../store/file-store'
import { useConfigStore } from '../store/config-store'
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

// The delete gate is not ours: it lives on the peer, in its own "Allow files delete from" list,
// which the reference checks *before* the password. So the confirmation has to name the exact string
// the peer compares, because that is what the peer's operator has to have on the list, and it is not
// always what our Config panel shows — the frame header carries 8 bytes of the callsign, and a blank
// callsign can never be matched by any list.
export const WIRE_CALLSIGN_BYTES = 8

export function deleteConfirmMessage(callsign: string, station: string, filename: string): string {
  const head = `Delete "${filename}" on ${station}? This cannot be undone.`

  if (!callsign) {
    // Saying this before sending saves a round trip on the air: with nothing to match, the only answer
    // the peer can give is a refusal.
    return `${head}

Your callsign is not configured, so the peer has nothing to match on its allow list and can only answer "Access denied". Add your callsign in the Config panel first.`
  }

  const wire = callsign.slice(0, WIRE_CALLSIGN_BYTES)
  // The reference compares the callsign as it arrives in the header, so a longer one is matched as its
  // first 8 bytes; naming the shape the peer sees is what makes a list entry work on the first try.
  const shape =
    wire === callsign
      ? callsign
      : `${callsign} — the header carries only its first ${WIRE_CALLSIGN_BYTES} bytes, so the peer compares "${wire}"`

  return `${head}

${station} only honours this if its own "Allow files delete from" list contains ${shape}. That list is on the peer: nothing here can change it. If the callsign is not on it, the peer answers "Access denied for ${callsign}" and nothing is deleted.`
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
  const myCallsign = useConfigStore((s) => s.config.myCallsign)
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
    // on the peer's disk with nothing left to recover. The confirmation also carries the
    // whitelist requirement, because that is the part the operator cannot fix from here: the peer
    // refuses a delete from a callsign it does not have on its own allow list, and a refusal looks
    // like a broken button rather than like a missing list entry.
    if (!window.confirm(deleteConfirmMessage(myCallsign, station, selectedFile))) return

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
      const cause = errorText(err)
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[RPC] Delete "${selectedFile}" on ${station} failed: ${cause}`,
        type: 'error',
      })

      // The absence of an answer is not a refusal: the peer may have deleted the file and simply not
      // replied, so the listing on screen is not known to be true. Asking the peer again is the only way
      // to find out, and when that also fails the line has to say the listing may be stale rather than
      // leave the file on screen as if the peer had refused.
      try {
        const files = await rpcRef.current.listFiles(station, port || undefined)
        setConnected(station, files)
        const stillThere = files.some((f) => f.name === selectedFile)
        if (!stillThere) setSelectedFile(null)
        useEventStore.getState().addEvent({
          time: Date.now(),
          text: stillThere
            ? `[RPC] Listing for ${station} refreshed after the unanswered delete: "${selectedFile}" is still there, so the peer did not delete it`
            : `[RPC] Listing for ${station} refreshed after the unanswered delete: "${selectedFile}" is gone, so the peer deleted it without answering`,
          type: 'frame',
        })
      } catch (refreshErr) {
        useEventStore.getState().addEvent({
          time: Date.now(),
          text:
            `[RPC] Listing for ${station} could not be refreshed after the unanswered delete (${errorText(refreshErr)}), ` +
            `so "${selectedFile}" may already be gone from the peer`,
          type: 'error',
        })
      }
    } finally {
      setBusy(null)
    }
  }, [station, selectedFile, port, rpcRef, setConnected, myCallsign])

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
