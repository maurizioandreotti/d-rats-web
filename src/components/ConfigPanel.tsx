import { useConfigStore } from '../store/config-store'
import { useLocalFilesStore } from '../store/local-files-store'
import { isSupported as folderPickerSupported } from '../engine/local-files'
import { useState, useRef, useCallback } from 'react'
import { MapContainer, TileLayer, useMapEvents } from 'react-leaflet'
import 'leaflet/dist/leaflet.css'
import { toMaidenhead } from '../engine/gps'
import {
  clampBlocksize,
  clampPipelineBlocks,
  FILE_BLOCK_SIZE_MAX,
  FILE_BLOCK_SIZE_MIN,
  PIPELINE_BLOCKS_MAX,
  PIPELINE_BLOCKS_MIN,
} from '../engine/file'
import {
  clampForceDelay,
  clampWarmupIdleSeconds,
  clampWarmupLength,
  FORCE_DELAY_MIN,
  FORCE_DELAY_MAX,
  WARMUP_IDLE_MIN,
  WARMUP_IDLE_MAX,
  WARMUP_LENGTH_MIN,
  WARMUP_LENGTH_MAX,
} from '../engine/transmit-gate'

function PickerMap({ onPick }: { onPick: (lat: number, lon: number) => void }) {
  useMapEvents({
    click(e) {
      onPick(e.latlng.lat, e.latlng.lng)
    },
  })
  return null
}

export function ConfigPanel() {
  const { config, updateConfig, resetConfig } = useConfigStore()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [showPicker, setShowPicker] = useState(false)
  const [showSaved, setShowSaved] = useState(false)
  const myPos = config.myPosition

  const handleApply = useCallback(() => {
    setShowSaved(true)
    setTimeout(() => setShowSaved(false), 2000)
  }, [])

  const folderName = useLocalFilesStore((s) => s.folderName)
  const folderPermission = useLocalFilesStore((s) => s.permission)
  const pickFolder = useLocalFilesStore((s) => s.pick)
  const reconnectFolder = useLocalFilesStore((s) => s.reconnect)

  const handleExport = () => {
    const json = JSON.stringify(config, null, 2)
    const blob = new Blob([json], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'd-rats-config.json'
    a.click()
    URL.revokeObjectURL(url)
  }

  const handleImport = () => {
    fileInputRef.current?.click()
  }

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = (ev) => {
      try {
        const parsed = JSON.parse(ev.target?.result as string)
        updateConfig(parsed)
      } catch (err) {
        console.error('[ConfigPanel] Failed to parse config file:', err)
        alert('Invalid configuration file')
      }
    }
    reader.readAsText(file)
    e.target.value = ''
  }

  const setLat = useCallback((lat: number) => {
    const lon = config.myPosition?.lon ?? config.mapCenter[1]
    updateConfig({ myPosition: { lat, lon, timestamp: Date.now() } })
  }, [config, updateConfig])

  const setLon = useCallback((lon: number) => {
    const lat = config.myPosition?.lat ?? config.mapCenter[0]
    updateConfig({ myPosition: { lat, lon, timestamp: Date.now() } })
  }, [config, updateConfig])

  const handlePick = useCallback((lat: number, lon: number) => {
    updateConfig({ myPosition: { lat, lon, timestamp: Date.now() } })
    setShowPicker(false)
  }, [updateConfig])

  return (
    <div>
      <div className="panel-header">
        <h2>Configuration</h2>
        <div className="config-apply-row">
          {showSaved && <span className="config-saved-badge">✓ Saved</span>}
          <button className="btn btn-primary btn-sm" onClick={handleApply}>Apply</button>
        </div>
      </div>
      <p className="help-text">Changes save automatically as you type — Apply just confirms the current values are saved.</p>

      <div className="panel-card">
        <h3>Station</h3>
        <div className="form-row">
          <label htmlFor="callsign">Callsign</label>
          <input
            id="callsign"
            type="text"
            value={config.myCallsign}
            onChange={(e) => updateConfig({ myCallsign: e.target.value.toUpperCase() })}
            placeholder="N0CALL"
            maxLength={8}
          />
        </div>
        <div className="form-row">
          <label htmlFor="name">Name</label>
          <input
            id="name"
            type="text"
            value={config.myName}
            onChange={(e) => updateConfig({ myName: e.target.value })}
            placeholder="Optional"
          />
        </div>
        <p className="help-text">
          Display label only: it appears next to your callsign on your own chat lines. It is not put on the
          wire — the DDT2 header carries the 8-byte callsign and nothing else.
        </p>
        <div className="form-row">
          <label htmlFor="signon">Sign-on Message</label>
          <input
            id="signon"
            type="text"
            value={config.signOnMessage}
            onChange={(e) => updateConfig({ signOnMessage: e.target.value })}
            placeholder="e.g. D-RATS Web online"
          />
        </div>
        <div className="form-row">
          <label htmlFor="signoff">Sign-off Message</label>
          <input
            id="signoff"
            type="text"
            value={config.signOffMessage}
            onChange={(e) => updateConfig({ signOffMessage: e.target.value })}
            placeholder="e.g. D-RATS Web offline"
          />
        </div>
        <p className="help-text">
          Sent as a status message on the chat channel when a port is disconnected, before the port closes,
          so the peer sees the exit rather than only the silence. Empty sends nothing.
        </p>
        <div className="form-row">
          <label htmlFor="pinginfo">Ping Reply</label>
          <input
            id="pinginfo"
            type="text"
            value={config.pingInfo}
            onChange={(e) => updateConfig({ pingInfo: e.target.value })}
            placeholder="e.g. Running D-RATS Web"
          />
        </div>
        <div className="form-row">
          <label htmlFor="autoconnect">Auto-Connect at Launch</label>
          <input
            id="autoconnect"
            type="checkbox"
            checked={config.autoConnect}
            onChange={(e) => updateConfig({ autoConnect: e.target.checked })}
          />
        </div>
      </div>

      <div className="panel-card">
        <h3>Appearance</h3>
        <div className="form-row">
          <label htmlFor="utc">Show Time in UTC</label>
          <input
            id="utc"
            type="checkbox"
            checked={config.showUtc}
            onChange={(e) => updateConfig({ showUtc: e.target.checked })}
          />
        </div>
        <p className="help-text">
          Applies to every timestamp the app prints: Event Log, Chat, Pings, Stations, Sniffer. The stored
          instant does not change, only the clock it is displayed with — so a log exported while this is
          ticked is in UTC, and one exported unticked is in the local zone.
        </p>
      </div>

      <div className="panel-card">
        <h3>Map</h3>
        <div className="form-row">
          <label htmlFor="myLat">My Latitude</label>
          <input
            id="myLat"
            type="number"
            step="0.0001"
            value={myPos?.lat ?? ''}
            onChange={(e) => setLat(Number(e.target.value))}
          />
        </div>
        <div className="form-row">
          <label htmlFor="myLon">My Longitude</label>
          <input
            id="myLon"
            type="number"
            step="0.0001"
            value={myPos?.lon ?? ''}
            onChange={(e) => setLon(Number(e.target.value))}
          />
        </div>
        {myPos && (
          <div className="form-row">
            <label>QTH Locator</label>
            <span>{toMaidenhead(myPos.lat, myPos.lon)}</span>
          </div>
        )}
        {!showPicker ? (
          <button className="btn btn-secondary" onClick={() => setShowPicker(true)}>
            Pick on Map
          </button>
        ) : (
          <div className="inline-map-picker">
            <div className="inline-map-picker-header">
              <span>Click anywhere on the map to set your position.</span>
              <button className="btn btn-sm" onClick={() => setShowPicker(false)}>Close</button>
            </div>
            <div className="inline-map-picker-map">
              <MapContainer
                center={myPos ? [myPos.lat, myPos.lon] : config.mapCenter}
                zoom={config.mapZoom}
                className="map-inner"
              >
                <TileLayer
                  attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
                  url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
                />
                <PickerMap onPick={handlePick} />
              </MapContainer>
            </div>
          </div>
        )}
        <div className="form-row">
          <label htmlFor="mapZoom">Default Zoom</label>
          <input
            id="mapZoom"
            type="number"
            min="1"
            max="19"
            value={config.mapZoom}
            onChange={(e) => updateConfig({ mapZoom: Number(e.target.value) })}
          />
        </div>
      </div>

      <div className="panel-card">
        <h3>File Transfer</h3>
        <div className="form-row">
          <label>Shared Folder</label>
          {!folderPickerSupported() ? (
            <span className="help-text">Not supported in this browser — try Chrome or Edge.</span>
          ) : folderName ? (
            <>
              <span>{folderName}</span>
              {folderPermission === 'needs-permission' && (
                <button className="btn btn-sm" onClick={() => void reconnectFolder()}>Reconnect</button>
              )}
              <button className="btn btn-sm btn-secondary" onClick={() => void pickFolder()}>Change…</button>
            </>
          ) : (
            <button className="btn btn-sm btn-primary" onClick={() => void pickFolder()}>Choose Folder…</button>
          )}
        </div>
        <p className="help-text">The folder listed in the Files tab's Local pane and served to other stations.</p>
        <div className="form-row">
          <label htmlFor="file-transfer-path">File Transfer Path</label>
          <input
            id="file-transfer-path"
            type="text"
            value={config.fileTransferPath}
            onChange={(e) => updateConfig({ fileTransferPath: e.target.value })}
            placeholder="absolute path of the shared folder"
          />
        </div>
        <p className="help-text">
          A picked folder does not expose its absolute path to the page, so this is the path you
          record for it — the Files tab and the event log show it, and it travels with
          Export/Load Config.
        </p>
        <div className="form-row">
          <label htmlFor="block-size">Block size</label>
          <input
            id="block-size"
            type="number"
            min={FILE_BLOCK_SIZE_MIN}
            max={FILE_BLOCK_SIZE_MAX}
            step={32}
            value={config.blockSizeBytes}
            onChange={(e) => updateConfig({ blockSizeBytes: clampBlocksize(Number(e.target.value)) })}
          />
        </div>
        <p className="help-text">
          Same range as D-RATS&apos;s config UI (32–4096, steps of 32). It is not negotiated on the
          air, so both stations have to be set to the same number — a block is a byte slice of one
          zlib stream with no size field in the frame. The DDT2 format does not cap it; the D-STAR
          data channel does: ~29 payload bytes per frame, so a 1024-byte block is ~35 frames that
          all have to arrive for the CRC to verify. On a link that only delivers ~120 bytes per
          attempt, 1024 can never complete.
        </p>
        <div className="form-row">
          <label htmlFor="pipeline-blocks">Pipeline blocks</label>
          <input
            id="pipeline-blocks"
            type="number"
            min={PIPELINE_BLOCKS_MIN}
            max={PIPELINE_BLOCKS_MAX}
            step={1}
            value={config.pipelineBlocks}
            onChange={(e) => updateConfig({ pipelineBlocks: clampPipelineBlocks(Number(e.target.value)) })}
          />
        </div>
        <p className="help-text">
          Blocks outstanding before an ack (D-RATS: 1–32). The reference still caps the window at
          4 KB, i.e. min(this, 4096 / block size) with a floor of 2.
        </p>
        <div className="form-row">
          <label htmlFor="force-delay">Force transmission delay</label>
          <input
            id="force-delay"
            type="number"
            min={FORCE_DELAY_MIN}
            max={FORCE_DELAY_MAX}
            step={1}
            value={config.forceDelaySeconds}
            onChange={(e) => updateConfig({ forceDelaySeconds: clampForceDelay(Number(e.target.value)) })}
          />
        </div>
        <p className="help-text">
          D-RATS&apos;s settings.force_delay (-32..32, default -2): a negative value waits a random
          0.5–2 s before each transmit burst, a positive one waits exactly that long, 0 does not
          wait. The wire format does not need this; a radio does, because the transmitter takes time
          from key-up before its data channel carries the first bytes. The 2026-11-29 capture is the
          shape it is for — every failed span shared its last 62 bytes while its first ~50 differed,
          so the beginning of each transmission is the part that never arrives. This is the
          reference&apos;s configured default, and the port had no wait at all.
        </p>
        <div className="form-row">
          <label htmlFor="warmup-timeout">Warmup timeout</label>
          <input
            id="warmup-timeout"
            type="number"
            min={WARMUP_IDLE_MIN}
            max={WARMUP_IDLE_MAX}
            step={1}
            value={config.warmupIdleSeconds}
            onChange={(e) => updateConfig({ warmupIdleSeconds: clampWarmupIdleSeconds(Number(e.target.value)) })}
          />
        </div>
        <p className="help-text">
          After this many idle seconds the warm-up frame (type 254, session 0, between the two
          &apos;!&apos; stations) goes out before the first real frame, so the key-up ramp falls on the
          warm-up instead of on a frame that has to arrive. 0 is the reference&apos;s current default:
          warm-up at connect only.
        </p>
        <div className="form-row">
          <label htmlFor="warmup-length">Warmup length</label>
          <input
            id="warmup-length"
            type="number"
            min={WARMUP_LENGTH_MIN}
            max={WARMUP_LENGTH_MAX}
            step={8}
            value={config.warmupLengthBytes}
            onChange={(e) => updateConfig({ warmupLengthBytes: clampWarmupLength(Number(e.target.value)) })}
          />
        </div>
        <p className="help-text">Bytes in the warm-up frame&apos;s data (D-RATS: 0..64, steps of 8, default 16).</p>
        <div className="form-row">
          <label htmlFor="allow-remote-files">Remote file transfers</label>
          <input
            id="allow-remote-files"
            type="checkbox"
            checked={config.allowRemoteFileTransfers}
            onChange={(e) => updateConfig({ allowRemoteFileTransfers: e.target.checked })}
          />
        </div>
        <p className="help-text">Allow remote stations to pull files from your Local folder.</p>
        <div className="form-row">
          <label htmlFor="delete-from">Allow file deletes from</label>
          <input
            id="delete-from"
            type="text"
            value={config.remoteDeleteAllowList}
            onChange={(e) => updateConfig({ remoteDeleteAllowList: e.target.value })}
            placeholder="Comma-separated callsigns, blank denies everyone"
          />
        </div>
        <p className="help-text">
          D-RATS checks this list before the password, so a station that is not on it is refused
          even with the right password. Blank is the reference default and denies every remote delete.
          Entries are matched exactly as written, so "IW2HJT, IW3ABC" matches only the first one: the
          space after the comma is part of the entry.
        </p>
        <div className="form-row">
          <label htmlFor="delete-passwd">Remote Delete Password</label>
          <input
            id="delete-passwd"
            type="password"
            value={config.remoteDeletePassword}
            onChange={(e) => updateConfig({ remoteDeletePassword: e.target.value })}
            placeholder="Blank means the password is not checked"
          />
        </div>
        <p className="help-text">
          Blank does not disable remote delete — it skips this check, which is what the reference does.
          With a blank password any password is accepted for a station already on the list above, so the
          allow list is the only guard. Set a password here, or keep the list blank.
        </p>
      </div>

      <div className="button-row">
        <input ref={fileInputRef} type="file" accept=".json" style={{ display: 'none' }} onChange={handleFileChange} />
        <button className="btn btn-secondary" onClick={handleExport}>
          Export Config
        </button>
        <button className="btn btn-secondary" onClick={handleImport}>
          Load Config
        </button>
        <button className="btn btn-secondary" onClick={resetConfig}>
          Reset to Defaults
        </button>
        {showSaved && <span className="config-saved-badge">✓ Saved</span>}
        <button className="btn btn-primary btn-sm" onClick={handleApply}>Save</button>
      </div>
    </div>
  )
}
