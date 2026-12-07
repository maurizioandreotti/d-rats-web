import { useCallback, useEffect } from 'react'
import { useFileStore } from '../store/file-store'
import { useStationStore } from '../store/station-store'
import { useConfigStore } from '../store/config-store'
import { usePortStore } from '../store/port-store'
import { useRpcStore } from '../store/rpc-store'
import { useLocalFilesStore } from '../store/local-files-store'
import { useEventStore } from '../store/event-store'
import type { FileTransferEngine } from '../engine/file'
import type { RPCEngine } from '../engine/rpc'
import { formatFileSize as formatSize, shortCause, phaseHint, stallLine } from '../utils/format'
import { clampBlocksize, clampPipelineBlocks, windowBlocksFor } from '../engine/file'
import { clampForceDelay, clampWarmupIdleSeconds, clampWarmupLength } from '../engine/transmit-gate'
import { txPacingFromConfig } from '../engine/tx-pacing'
import { SharedFiles } from './SharedFiles'
import { RemoteBrowser } from './RemoteBrowser'

interface FileTransferProps {
  fileRef: React.MutableRefObject<FileTransferEngine | null>
  rpcRef: React.MutableRefObject<RPCEngine | null>
}

function formatPct(transferred: number, total: number): string {
  if (total === 0) return '0%'
  return `${Math.min(100, Math.round((transferred / total) * 100))}%`
}

export function FileTransfer({ fileRef, rpcRef }: FileTransferProps) {
  const transfers = useFileStore((s) => s.transfers)
  const updateTransfer = useFileStore((s) => s.updateTransfer)
  const clearTransfers = useFileStore((s) => s.clearTransfers)

  const stations = useStationStore((s) => s.stations)
  const heardStations = Object.keys(stations).sort()

  const config = useConfigStore((s) => s.config)
  const portStatuses = usePortStore((s) => s.statuses)
  const connectedPorts = config.ports.filter((p) => portStatuses[p.name] === 'connected')

  // Clamped the same way the engine clamps them, so the numbers shown here are the ones that go
  // on the wire and the ones the failure lines quote.
  const blockSizeBytes = clampBlocksize(config.blockSizeBytes)
  const windowBlocks = windowBlocksFor(blockSizeBytes, clampPipelineBlocks(config.pipelineBlocks))

  // The transmit gate is the other half of what a field test has to see from one screen: the wait
  // before a burst and the idle warm-up decide whether the first bytes of a transmission reach the
  // peer, and the failure lines quote the block size they were sent with.
  const forceDelay = clampForceDelay(config.forceDelaySeconds)
  const warmupIdle = clampWarmupIdleSeconds(config.warmupIdleSeconds)
  const warmupLength = clampWarmupLength(config.warmupLengthBytes)
  const delayText = forceDelay < 0 ? `0.5–${Math.abs(forceDelay)} s` : forceDelay > 0 ? `${forceDelay} s` : 'no wait'
  const warmupText = warmupIdle > 0 ? `after ${warmupIdle} s idle` : 'at connect only'

  // Shared between the Local pane (Upload target) and the Remote pane
  // (Connect/Download/Delete target) — one station selector drives both,
  // matching D-RATS's single Files tab. Lives in rpc-store, not component
  // state, so it (and the Remote pane's connection) survives switching to
  // another tab and back.
  const station = useRpcStore((s) => s.selectedStation)
  const setStation = useRpcStore((s) => s.setSelectedStation)
  const port = useRpcStore((s) => s.selectedPort)
  const setPort = useRpcStore((s) => s.setSelectedPort)

  // The write pacing is per port, so this line names the port it describes (the same selector the two
  // panes use). Shown as the clamped values plus both physical parts, because the wait the loop sleeps is
  // the slower of them and that is what decides whether a block is fully on the air before the next piece
  // is written. It has to read the selected port, so it comes after the rpc-store reads above.
  const pacingPort = config.ports.find((p) => p.name === port && p.type === 'serial')
    ?? config.ports.find((p) => p.type === 'serial')
  const pacing = pacingPort?.serial ? txPacingFromConfig(pacingPort.serial) : null
  const framingText = pacingPort?.serial
    ? `${pacingPort.serial.baudRate} ${pacingPort.serial.dataBits}${pacingPort.serial.parity === 'none' ? 'N' : pacingPort.serial.parity[0]}${pacingPort.serial.stopBits}`
    : ''

  useEffect(() => {
    if (!port && connectedPorts.length > 0) setPort(connectedPorts[0]!.name)
  }, [connectedPorts, port, setPort])

  const handleAbort = useCallback(
    (id: string, sessionId: number) => {
      // A row with sessionId -1 is a download we have only requested: the engine has
      // no transfer for it yet, so there is nothing to cancel on the wire — Stop just
      // drops the pending row.
      if (sessionId !== -1) fileRef.current?.cancelTransfer(sessionId)
      // A Stop is our own action, not a link failure, and the row has to say which. Without this the
      // Files tab shows a red `error` for something the operator did, and a field log reads it as a
      // peer that stopped answering.
      updateTransfer(id, { state: 'error', timestamp: Date.now(), cause: 'stopped by the operator' })
    },
    [fileRef, updateTransfer],
  )

  const handleSave = useCallback(
    async (id: string, sessionId: number, filename: string) => {
      const data = fileRef.current?.getCompletedData(sessionId)
      if (!data) return

      const { handle, files, addFile, folderName } = useLocalFilesStore.getState()
      if (handle) {
        const exists = files.some((f) => f.name === filename)
        if (exists && !window.confirm(`"${filename}" already exists in the shared folder. Overwrite it?`)) {
          useEventStore.getState().addEvent({
            time: Date.now(),
            text: `[File] Save of "${filename}" skipped — already exists in the shared folder`,
            type: 'frame',
          })
          return
        }

        // Save alongside the shared files, same as D-RATS's download_dir —
        // not the browser's generic Downloads folder.
        await addFile(filename, data)
        const path = useConfigStore.getState().config.fileTransferPath || folderName || 'the shared folder'
        updateTransfer(id, { savedTo: path, timestamp: Date.now() })
        useEventStore.getState().addEvent({
          time: Date.now(),
          text: `[File] Saved "${filename}" to ${path}${exists ? ' (overwritten)' : ''}`,
          type: 'frame',
        })
        return
      }

      // No shared folder configured (Config → File Transfer) — fall back to
      // a normal browser save/download.
      const buffer = new ArrayBuffer(data.byteLength)
      new Uint8Array(buffer).set(data)
      const blob = new Blob([buffer])
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      a.click()
      URL.revokeObjectURL(url)
      updateTransfer(id, { savedTo: "the browser's downloads folder", timestamp: Date.now() })
    },
    [fileRef, updateTransfer],
  )

  return (
    <div>
      <h2>File Transfer</h2>

      <div className="panel-card">
        <div className="card-header-row">
          <h3>Transfers</h3>
          {transfers.length > 0 && (
            <button className="btn btn-secondary btn-sm" onClick={clearTransfers}>
              Clear
            </button>
          )}
        </div>

        {/* Values the write loop and the file engine are actually using, taken from the same
            clamped config the engine is set from. A block that cannot complete on the link is the
            failure this panel is for, so the numbers on screen have to be the numbers on the wire. */}
        <p className="help-text">
          Active block size {blockSizeBytes} bytes, window {windowBlocks} blocks. The peer must be
          set to the same block size — it is not negotiated on the air.
        </p>
        <p className="help-text">
          Transmit gate: {delayText} before each burst, warm-up frame {warmupText} ({warmupLength} bytes).
          Both are what the reference does about the beginning of a transmission, and the field
          capture shows the head of every block is the part that never arrives.
        </p>
        {pacing && (
          <p className="help-text">
            Write pacing for {pacingPort!.name}: {pacing.chunkBytes} bytes per write, then {pacing.totalMs} ms
            — the slower of the two links for that piece, plus the {pacing.pauseMs} ms pause. Serial part{' '}
            {pacing.drainMs} ms at {framingText}; air part {pacing.airMs} ms at {pacing.airBitsPerSec} bit/s,
            which is {pacing.airMs >= pacing.drainMs ? 'the part that binds here' : 'not enough to bind here'}.
            A write resolving is the browser having accepted the bytes, not the radio having carried them, so
            this wait is what decides whether a whole block is on the air before the next one is written. The
            air rate is an assumption: the app cannot see the TDAT framing, only the XON/XOFF the radio sends
            back, so the number is configurable and 0 turns that part off. Serial ports only — a ratflector
            port has no framing to compute a drain time from and no data channel, so for it only the
            configured pause applies.
          </p>
        )}

        {transfers.length === 0 && (
          <p className="empty-state">No file transfers yet.</p>
        )}

        {transfers.map((t) => (
          <div key={t.id} className="transfer-item">
            <div className="transfer-info">
              <span className="transfer-name">{t.filename}</span>
              <span className={`transfer-badge ${t.direction}`}>
                {t.direction === 'send' ? '↑ Send' : '↓ Receive'}
              </span>
              <span className="transfer-size">{formatSize(t.size)}</span>
              <span className="transfer-station">{t.station}</span>
            </div>
            <div className="transfer-progress-row">
              <div className="progress-bar">
                <div
                  className={`progress-fill ${t.state === 'complete' ? 'complete' : t.state === 'error' ? 'error' : ''}`}
                  style={{ width: formatPct(t.transferred, t.size) }}
                />
              </div>
              <span className="transfer-pct">
                {formatPct(t.transferred, t.size)}
                {t.transferred > 0 && ` (${formatSize(t.transferred)})`}
                {t.speedBps !== undefined && ` (${t.speedBps} B/s)`}
                {t.retries ? ` (${t.retries} retries)` : ''}
              </span>
            </div>
            <div className="transfer-state">
              {t.state}
              {t.cause && (
                <span className="transfer-cause" title={stallLine(t.failedPhase, t.cause)}>
                  {shortCause(stallLine(t.failedPhase, t.cause))}
                </span>
              )}
              {t.resumedFrom ? (
                <span className="transfer-hint">
                  resumed from {formatSize(t.resumedFrom)} kept in the shared folder from an earlier attempt
                </span>
              ) : null}
              {(t.state === 'negotiating' || t.state === 'awaiting-offer') && t.sessionId === -1 && (
                <span className="transfer-hint">{phaseHint(t.state)}</span>
              )}
              {(t.state === 'offer-unacked' ||
                t.state === 'awaiting-response' ||
                t.state === 'awaiting-block') &&
                t.transferred === 0 && (
                <span className="transfer-hint">{phaseHint(t.state)}</span>
              )}
              {/* A row that went red keeps the hint of the phase it stopped in. `error` alone says
                  something failed, not where: block 0 is the offer on the send side and our own answer
                  on the receive side, and the two are fixed differently. */}
              {t.state === 'error' && t.failedPhase && phaseHint(t.failedPhase) && (
                <span className="transfer-hint">{phaseHint(t.failedPhase)}</span>
              )}
              {(t.state === 'negotiating' ||
                t.state === 'awaiting-offer' ||
                t.state === 'transferring' ||
                t.state === 'offer' ||
                t.state === 'offer-unacked' ||
                t.state === 'awaiting-response' ||
                t.state === 'awaiting-block') && (
                <button className="btn btn-danger-outline btn-sm" onClick={() => handleAbort(t.id, t.sessionId)}>
                  Stop
                </button>
              )}
              {t.state === 'complete' && t.direction === 'receive' && (
                <>
                  {t.savedTo && <span className="transfer-hint">saved to {t.savedTo}</span>}
                  <button className="btn btn-secondary btn-sm" onClick={() => void handleSave(t.id, t.sessionId, t.filename)}>
                    Save
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="file-explorer">
        <SharedFiles fileRef={fileRef} station={station} />
        <RemoteBrowser
          rpcRef={rpcRef}
          heardStations={heardStations}
          station={station}
          onStationChange={setStation}
          connectedPorts={connectedPorts}
          port={port}
          onPortChange={setPort}
        />
      </div>
    </div>
  )
}
