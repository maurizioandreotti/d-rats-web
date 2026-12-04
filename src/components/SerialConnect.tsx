import { useState, useCallback, useEffect, useMemo } from 'react'
import { useConfigStore } from '../store/config-store'
import { usePortStore } from '../store/port-store'
import { useRatflectorListStore, DEFAULT_RATFLECTOR_HOST, VERIFIED_AT } from '../store/ratflector-list-store'
import type { FlowControlMode, PortConfig } from '../types'
import {
  DEFAULT_TX_CHUNK_BYTES,
  DEFAULT_TX_CHUNK_PAUSE_MS,
  DEFAULT_TX_AIR_BITS_PER_SEC,
  MAX_TX_AIR_BITS_PER_SEC,
  clampTxAirBitsPerSec,
  clampTxChunkBytes,
  clampTxChunkPauseMs,
  txPacingFromConfig,
} from '../engine/tx-pacing'

interface SerialConnectProps {
  onConnect: (name: string, config: PortConfig) => Promise<void>
  onDisconnect: (name: string) => Promise<void>
}

export function SerialConnect({ onConnect, onDisconnect }: SerialConnectProps) {
  const { config, updatePort, addPort, removePort } = useConfigStore()
  const portStatuses = usePortStore((s) => s.statuses)
  const portMessages = usePortStore((s) => s.messages)
  const [connecting, setConnecting] = useState<string | null>(null)
  const [showAdd, setShowAdd] = useState(false)
  const [newType, setNewType] = useState<'serial' | 'ratflector'>('serial')
  const [newName, setNewName] = useState('')
  const [newHost, setNewHost] = useState(DEFAULT_RATFLECTOR_HOST)
  const [newPort, setNewPort] = useState('9000')
  const [newPass, setNewPass] = useState('')
  const [newBaud, setNewBaud] = useState('9600')
  const [newServerName, setNewServerName] = useState('')
  const [newBridgeUrl, setNewBridgeUrl] = useState('ws://localhost:9001')
  const [editingIndex, setEditingIndex] = useState<number | null>(null)

  const ratflectorServers = useRatflectorListStore((s) => s.servers)
  const rfLoading = useRatflectorListStore((s) => s.loading)
  const rfError = useRatflectorListStore((s) => s.error)
  const rfSource = useRatflectorListStore((s) => s.source)
  const fetchServers = useRatflectorListStore((s) => s.fetchServers)

  useEffect(() => {
    // The built-in list is only a fallback: when the form is opened for a
    // ratflector port, try to refresh it from upstream once. A failure keeps the
    // built-in entries usable, so the picker still works offline.
    if (showAdd && newType === 'ratflector' && !rfLoading && !rfError && rfSource === 'builtin') {
      fetchServers()
    }
  }, [showAdd, newType, rfLoading, rfError, rfSource, fetchServers])

  // Reachability is the result of a TCP probe on a fixed date, not a live check:
  // a browser page cannot open a raw TCP socket, so it cannot re-verify a server.
  // Sort so the servers that answered come first.
  const sortedServers = useMemo(
    () =>
      [...ratflectorServers].sort(
        (a, b) => Number(b.reachable ?? false) - Number(a.reachable ?? false),
      ),
    [ratflectorServers],
  )

  const handleServerSelect = useCallback((name: string) => {
    setNewServerName(name)
    const server = ratflectorServers.find(s => s.name === name)
    if (server) {
      setNewHost(server.hostname)
      setNewPort(String(server.port))
    }
  }, [ratflectorServers])

  const handleConnect = useCallback(
    async (port: PortConfig, index: number) => {
      setConnecting(port.name)
      try {
        await onConnect(port.name, port)
        updatePort(index, { enabled: true })
      } catch {
        // error already set in store by engine
      } finally {
        setConnecting(null)
      }
    },
    [onConnect, updatePort],
  )

  const handleDisconnect = useCallback(
    async (name: string) => {
      await onDisconnect(name)
    },
    [onDisconnect],
  )

  const handleDelete = useCallback(
    async (name: string, index: number) => {
      if (portStatuses[name] === 'connected') {
        await onDisconnect(name)
      }
      removePort(index)
    },
    [onDisconnect, removePort, portStatuses],
  )

  const handleEdit = useCallback((index: number) => {
    const port = config.ports[index]
    if (!port) return
    setEditingIndex(index)
    setNewType(port.type)
    setNewName(port.name)
    setNewBaud(port.type === 'serial' ? port.settings : '9600')
    setNewHost(port.ratflector?.host ?? DEFAULT_RATFLECTOR_HOST)
    setNewPort(String(port.ratflector?.port ?? 9000))
    setNewPass(port.ratflector?.password ?? '')
    setNewBridgeUrl(port.ratflector?.bridgeUrl ?? 'ws://localhost:9001')
    // Preselect the list entry the saved host came from, so its probe marker shows.
    setNewServerName(ratflectorServers.find((s) => s.hostname === port.ratflector?.host)?.name ?? '')
    setShowAdd(true)
  }, [config.ports, ratflectorServers])

  const cancelForm = useCallback(() => {
    setShowAdd(false)
    setEditingIndex(null)
    setNewName('')
    setNewPass('')
  }, [])

  const handleAddPort = useCallback(() => {
    if (!newName) return

    const port: PortConfig = {
      enabled: editingIndex === null ? true : config.ports[editingIndex]?.enabled ?? true,
      type: newType,
      settings: newType === 'serial' ? newBaud : newPass,
      sniff: false,
      raw: false,
      name: newName,
    }

    if (newType === 'serial') {
      port.serial = {
        baudRate: parseInt(newBaud, 10),
        dataBits: 8,
        stopBits: 1,
        parity: 'none',
        flowControl: 'xon/xoff',
        chunkBytes: DEFAULT_TX_CHUNK_BYTES,
        chunkPauseMs: DEFAULT_TX_CHUNK_PAUSE_MS,
        airBitsPerSec: DEFAULT_TX_AIR_BITS_PER_SEC,
        ixany: true,
      }
    } else {
      port.ratflector = {
        host: newHost,
        port: parseInt(newPort, 10),
        callsign: config.myCallsign,
        password: newPass,
        bridgeUrl: newBridgeUrl || undefined,
      }
    }

    if (editingIndex !== null) {
      updatePort(editingIndex, port)
    } else {
      addPort(port)
    }
    cancelForm()
  }, [newType, newName, newBaud, newHost, newPort, newPass, newBridgeUrl, config.myCallsign, config.ports, editingIndex, addPort, updatePort, cancelForm])

  return (
    <div>
      <h2>Ports</h2>

      <div className="port-list">
        {config.ports.map((port, i) => {
          const status = portStatuses[port.name] ?? 'disconnected'
          const msg = portMessages[port.name] ?? ''
          const isConnecting = connecting === port.name || status === 'connecting'
          const isConnected = status === 'connected'
          // Shown per port because the drain part is computed from that port's framing: the same chunk
          // size is a shorter wait on a 115200 port than on a 9600 one.
          const pacing = port.serial ? txPacingFromConfig(port.serial) : null

          return (
            <div key={i} className={`port-card ${isConnected ? 'active' : ''}`}>
              <div className="port-header">
                <span className="port-type-badge">{port.type === 'ratflector' ? 'RAT' : 'SER'}</span>
                <span className={`status-dot ${status === 'connected' ? 'online' : status === 'connecting' ? 'warning' : status === 'error' ? 'offline' : 'unknown'}`} />
                <strong className="port-name">{port.name}</strong>
                <span className="port-settings">
                  {port.type === 'serial' ? `${port.settings} baud` : port.ratflector ? `${port.ratflector.host}:${port.ratflector.port}` : ''}
                </span>
              </div>
              <div className="port-status-text">
                {isConnected
                  ? `Connected${port.type === 'serial' ? ` at ${port.settings} baud` : ` to ${port.ratflector?.host}:${port.ratflector?.port}`}`
                  : msg || (status === 'disconnected' ? (port.type === 'ratflector' ? 'Run: python3 ratflector-bridge.py' : 'Not connected') : status)}
              </div>
              {port.type === 'serial' && port.serial && (
                <div className="port-flags">
                  <label>
                    <input
                      type="checkbox"
                      checked={port.sniff}
                      onChange={(e) => updatePort(i, { sniff: e.target.checked })}
                    />
                    Sniff
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={port.raw}
                      onChange={(e) => updatePort(i, { raw: e.target.checked })}
                    />
                    Raw text
                  </label>
                  <label>
                    Flow control
                    <select
                      value={port.serial.flowControl}
                      onChange={(e) =>
                        updatePort(i, {
                          serial: { ...port.serial!, flowControl: e.target.value as FlowControlMode },
                        })
                      }
                    >
                      <option value="xon/xoff">XON/XOFF</option>
                      <option value="none">None</option>
                    </select>
                  </label>
                  <label title="IXANY: any character received after an XOFF releases the XOFF state, and is still delivered as data">
                    <input
                      type="checkbox"
                      checked={port.serial.ixany}
                      onChange={(e) => updatePort(i, { serial: { ...port.serial!, ixany: e.target.checked } })}
                    />
                    IXANY
                  </label>
                  <label title="Bytes handed to the driver at a time">
                    Chunk
                    <input
                      type="number"
                      min={1}
                      max={64}
                      value={port.serial.chunkBytes}
                      onChange={(e) =>
                        updatePort(i, {
                          serial: { ...port.serial!, chunkBytes: clampTxChunkBytes(Number(e.target.value)) },
                        })
                      }
                    />
                    B
                  </label>
                  <label title="Pause after each chunk, on top of the time the link needs to carry it">
                    Pause
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={port.serial.chunkPauseMs}
                      onChange={(e) =>
                        updatePort(i, {
                          serial: { ...port.serial!, chunkPauseMs: clampTxChunkPauseMs(Number(e.target.value)) },
                        })
                      }
                    />
                    ms
                  </label>
                  <label title="Assumed rate of the radio's data channel, in bit/s. 0 means no air part and the wait is the serial drain alone">
                    Air
                    <input
                      type="number"
                      min={0}
                      max={MAX_TX_AIR_BITS_PER_SEC}
                      value={port.serial.airBitsPerSec}
                      onChange={(e) =>
                        updatePort(i, {
                          serial: {
                            ...port.serial!,
                            airBitsPerSec: clampTxAirBitsPerSec(Number(e.target.value)),
                          },
                        })
                      }
                    />
                    bit/s
                  </label>
                  {pacing && (
                    <span className="port-flag-readout">
                      {pacing.totalMs} ms between writes: {pacing.airMs >= pacing.drainMs
                        ? `${pacing.airMs} ms is the air time for ${pacing.chunkBytes} B at ${pacing.airBitsPerSec} bit/s, more than the ${pacing.drainMs} ms the port itself needs`
                        : `${pacing.drainMs} ms is what this port's framing needs for ${pacing.chunkBytes} B, more than the ${pacing.airMs} ms of air time`}
                      {' + '}
                      {pacing.pauseMs} ms pause
                    </span>
                  )}
                </div>
              )}
              {port.type === 'serial' && port.serial && !isConnected && (
                <div className="port-serial-config">
                  <select
                    value={port.serial.baudRate}
                    onChange={(e) => updatePort(i, { serial: { ...port.serial!, baudRate: Number(e.target.value) }, settings: e.target.value })}
                    disabled={isConnecting}
                  >
                    {[4800, 9600, 19200, 38400, 57600, 115200].map((b) => (
                      <option key={b} value={b}>{b}</option>
                    ))}
                  </select>
                </div>
              )}
              <div className="port-actions">
                {!isConnected ? (
                  <button className="btn btn-sm btn-primary" onClick={() => handleConnect(port, i)} disabled={isConnecting}>
                    {isConnecting ? 'Connecting...' : 'Connect'}
                  </button>
                ) : (
                  <button className="btn btn-sm btn-danger" onClick={() => handleDisconnect(port.name)}>
                    Disconnect
                  </button>
                )}
                <button className="btn btn-sm btn-danger-outline" onClick={() => handleDelete(port.name, i)}>
                  Delete
                </button>
                <button className="btn btn-sm" onClick={() => handleEdit(i)}>
                  Edit
                </button>
              </div>
            </div>
          )
        })}
      </div>

      <p className="help-text">
        These settings are read at the moment they are used, so a change applies to a port that is
        already connected. Sniff decides whether this port's bytes reach the Sniffer panel; Raw text
        decides whether bytes that do not form a decodable DDT2 frame are handled as chat text; Flow
        control decides whether 0x11/0x13 in what arrives are control bytes or data; IXANY decides
        whether any character received after an XOFF releases that state. They are columns of the
        reference's radio panel, so they are shown for serial ports only: a ratflector port has no text
        path, and its packets are not captured.
      </p>
      <p className="help-text">
        Raw text is off by default. That is a change from the previous build, where text from a peer that
        does not frame was always shown in chat: now it is shown only for a port with the box ticked.
      </p>
      <p className="help-text">
        Chunk, Air and Pause are the write side. The app hands the driver a small piece, then waits for the
        slower of the two links to have carried it before the next piece: the time the serial port needs for
        that piece at its framing, and the time the radio's data channel needs for the same piece at the
        assumed air rate — then the configured pause on top. A write resolving is not the radio having sent
        the bytes, the browser accepts them immediately, so without this wait the loop runs far ahead of the
        link, which is what the ~0.5 KB upload failure in issue #18 looks like from the sender's side. The
        field captures say which part binds: at 8 bytes on a 9600 port the radio answered with an XOFF after
        almost every piece, so the port was delivering them far faster than the air could carry them. The air
        rate is an assumption rather than a measurement — the app cannot see the TDAT framing, only the flow
        bytes the radio sends back — so it is configurable, and 0 turns that part off for a link with no data
        channel. The number shown on each row is what the loop sleeps, not what was typed.
      </p>
      <p className="help-text">
        The app never asserts PTT itself. DTR/RTS are set once when the port opens and stay asserted, as
        the reference does: the radio keys up when its data channel has something to carry. The wait above
        is the only pacing the app can offer — it gives the transmitter time from key-up, it does not
        control the key.
      </p>

      {showAdd && (
        <div className="panel-card">
          <h3>{editingIndex !== null ? 'Edit Port' : 'Add Port'}</h3>
          <div className="form-row">
            <label>Type</label>
            <select value={newType} onChange={(e) => setNewType(e.target.value as 'serial' | 'ratflector')}>
              <option value="serial">Serial</option>
              <option value="ratflector">Ratflector</option>
            </select>
          </div>
          <div className="form-row">
            <label>Name</label>
            <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="e.g. Radio, RAT" />
          </div>
          {newType === 'serial' ? (
            <div className="form-row">
              <label>Baud Rate</label>
              <select value={newBaud} onChange={(e) => setNewBaud(e.target.value)}>
                {[4800, 9600, 19200, 38400, 57600, 115200].map((b) => (
                  <option key={b} value={b}>{b}</option>
                ))}
              </select>
            </div>
          ) : (
            <>
              <div className="form-row">
                <label>Server</label>
                <select value={newServerName} onChange={(e) => handleServerSelect(e.target.value)}>
                  <option value="">-- Custom --</option>
                  {rfError ? (
                    <option value="" disabled>Failed to load</option>
                  ) : rfLoading ? (
                    <option value="" disabled>Loading...</option>
                  ) : (
                    sortedServers.map((s) => (
                      <option key={s.name} value={s.name}>
                        {s.name} — {s.description}
                        {s.reachable === true ? ' (probe ok)' : s.reachable === false ? ' (probe failed)' : ''}
                      </option>
                    ))
                  )}
                </select>
                {rfError && (
                  <button className="btn btn-xs" onClick={fetchServers} title="Retry">
                    Retry
                  </button>
                )}
                <p className="help-text">
                  {rfSource === 'remote' ? 'Upstream list' : 'Built-in list'} — probe of {VERIFIED_AT}. A browser cannot re-check these over TCP, so the marker is a point-in-time fact, not a live status.
                </p>
              </div>
              <div className="form-row">
                <label>Host</label>
                <input value={newHost} onChange={(e) => setNewHost(e.target.value)} />
              </div>
              <div className="form-row">
                <label>Port</label>
                <input value={newPort} onChange={(e) => setNewPort(e.target.value)} />
              </div>
              <div className="form-row">
                <label>Password</label>
                <input value={newPass} type="password" onChange={(e) => setNewPass(e.target.value)} />
              </div>
              <div className="form-row">
                <label>Bridge URL</label>
                <input value={newBridgeUrl} onChange={(e) => setNewBridgeUrl(e.target.value)} placeholder="ws://localhost:9001" />
              </div>
              <p className="help-text">
                Ratflector uses raw TCP — run <code>python3 ratflector-bridge.py</code> locally
              </p>
              <p className="help-text">
                An insecure ws:// bridge is blocked when this page is served over HTTPS; there the bridge must
                be reachable as wss://. It works as-is from a local http:// page.
              </p>
            </>
          )}
          <div className="button-row">
            <button className="btn btn-primary" onClick={handleAddPort}>{editingIndex !== null ? 'Save' : 'Add'}</button>
            <button className="btn" onClick={cancelForm}>Cancel</button>
          </div>
        </div>
      )}

      {!showAdd && (
        <button className="btn btn-sm" onClick={() => { setShowAdd(true); setEditingIndex(null); setNewName(''); setNewPass(''); }}>+ Add Port</button>
      )}
    </div>
  )
}
