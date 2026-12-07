export interface Station {
  callsign: string
  status: StationStatus
  lastHeard: number
  position?: GPSPosition
  port?: string
}

export const StationStatus = {
  Unknown: 0,
  Online: 1,
  Unattended: 2,
  Offline: 9,
} as const
export type StationStatus = (typeof StationStatus)[keyof typeof StationStatus]

export interface GPSPosition {
  lat: number
  lon: number
  alt?: number
  speed?: number
  direction?: number
  timestamp?: number
  source?: string
  symbolTableId?: string
  symbolCode?: string
}

export interface ChatMessage {
  id: string
  from: string
  to: string
  text: string
  timestamp: number
  direction: 'incoming' | 'outgoing'
  port?: string
  type?: 'chat' | 'status' | 'system'
}

export interface DDT2Header {
  magic: number
  seq: number
  sessionId: number
  type: number
  checksum: number
  length: number
  sourceStation: string
  destStation: string
}

export interface DDT2Frame {
  header: DDT2Header
  data: Uint8Array
  // How many bytes this frame occupied on the wire: [SOB] + escaped payload + [EOB].
  // Only a frame decoded from a real span has it, and the link-rate estimate needs it because
  // `data` is the inflated payload, not what the wire carried. The reference's rate is
  // `len(frame.get_packed())` — the escaped length plus the two markers — so a rate built from
  // `data.byteLength` alone is a different quantity and gives a different wait.
  wireBytes?: number
}

export const SessionType = {
  Stateless: 0,
  General: 1,
  FileTransfer: 5,
  FormTransfer: 6,
  RPC: 7,
} as const
export type SessionType = (typeof SessionType)[keyof typeof SessionType]

// What a transfer is actually sitting on, in order: the offer block not acknowledged, then the
// peer's answer not arriving (send side), or the answer sent and no data block coming back (receive
// side), then data. They are different faults on a half-duplex link and all of them show 0%, so the
// phase has to be a value the engine reports rather than something a row infers from a block number:
// `block 0` is the offer on the send side and our own answer on the receive side.
// 'awaiting-block' is the receive side after it has answered: the answer is on the air, and nothing
// has come back. 'failed' is the engine's word for a transfer that stopped; on a row it is `error`,
// and the phase it stopped in is kept in `failedPhase`.
export type FileTransferPhase =
  | 'offer-unacked'
  | 'awaiting-offer'
  // The engine's own phase between reading an offer and answering it. It is never shown on a row — a
  // row cannot sit in it for more than the microseconds the answer takes — but a failure that happened
  // in it still has to be reported with its real name, so it is part of the phase set.
  | 'awaiting-accept'
  | 'awaiting-response'
  | 'awaiting-block'
  | 'transferring'
  | 'complete'
  | 'failed'

// The row's own shape adds the two states only a row can be in — a download we have only requested
// (`offer`) and a session not negotiated yet (`negotiating`) — and shows a stalled transfer as
// `error`. One mapping decides it (`rowState()` in utils/format.ts), so a row cannot claim a state the
// engine is not in and the engine's `failed` and the row's `error` are not two wordings kept in two
// places.
export type TransferRowState =
  | Exclude<FileTransferPhase, 'failed'>
  | 'negotiating'
  | 'offer'
  | 'error'

// One stall, as the engine reports it: the phase it happened in and what the wire actually did. The
// phase is kept apart from the reason so the Files tab and the Events line read the same sentence
// without either one re-deriving it from a block number.
export interface FileTransferFailure {
  sessionId: number
  station: string
  // The phase the transfer was sitting in when the wait fired, captured before `failed` replaced it.
  phase: FileTransferPhase
  reason: string
}

export interface FileTransferItem {
  id: string
  sessionId: number
  filename: string
  size: number
  transferred: number
  direction: 'send' | 'receive'
  state: TransferRowState
  station: string
  timestamp: number
  // Set when a completed download was written to disk on its own. The row has to be able
  // to say where the bytes went, because "100%" on a download that still needs a click is
  // not a finished download.
  savedTo?: string
  // Why the row is in `error`, kept on the row itself. The engine already produces this
  // string (`file.ts`'s failure callback) and the components already hold the error they
  // caught; without it the Files tab shows `error` and the fact lives only in the Events tab,
  // which is the tab nobody looks at while a transfer is running. The wording is the engine's,
  // never reformulated here, so a field log reads the same sentence in both tabs. A Stop by
  // the operator is a different fact and is recorded as such.
  cause?: string
  // The phase the transfer was sitting in when it stopped. `state: 'error'` says something failed, and
  // `cause` says what the wire did, but neither says where it failed: `block 0` is the offer on the
  // send side and our own answer on the receive side, so a row that only says `error` cannot be read as
  // a handshake frame lost on the air or as a peer that never sent a block — and those are fixed
  // differently. It is kept apart from `state` because `state` is the display word for the failure and
  // would otherwise lose the phase.
  failedPhase?: FileTransferPhase
  // The two numbers the reference's own status line shows and a field test compares against:
  // bytes/s measured since the transfer started, and the blocks put on the air again. A row
  // that reads "0% (0 B/s) (23 retries)" is a link losing blocks; one that reads
  // "0% (0 B/s) (0 retries)" is a peer that is not answering. They are fixed differently.
  speedBps?: number
  retries?: number
  // Bytes the receiver took from an existing `<name>.part` before answering, so a resumed
  // transfer says where it started instead of looking like it began at 0.
  resumedFrom?: number
}

export interface RemoteFileEntry {
  name: string
  info: string
}

// Web Serial has no xonxoff option, so `open()` always gets `flowControl: 'none'` and this choice is
// about how the app interprets 0x11/0x13 in the incoming stream, not about what the driver does —
// see `applyFlowControl()` in engine/serial.ts.
export type FlowControlMode = 'xon/xoff' | 'none'

export interface SerialConfig {
  baudRate: number
  dataBits: number
  stopBits: number
  parity: 'none' | 'even' | 'odd'
  flowControl: FlowControlMode
  // Write-loop pacing, consumed by `RadioSerial.sendNow()` through `txPacingFromConfig()`: the loop
  // sleeps the slower of the two physical parts (serial drain, air time) plus this pause between
  // chunks. `writer.write()` resolves when the browser has accepted the bytes, not when the radio has
  // carried them, so without a wait the loop runs far ahead of the link.
  chunkBytes: number
  chunkPauseMs: number
  // Assumed rate of the radio's data channel, in bit/s. The serial baud rate only says how fast the PC
  // can hand bytes to the driver; the radio puts them on the air at its own rate, and the wait has to be
  // built from the slower of the two. 0 means no air part — the serial drain alone.
  airBitsPerSec: number
  // IXANY: any character resumes after an XOFF. The reference has it on by default, which is why a
  // peer that says XOFF once and then keeps sending data is not stuck for the whole XOFF budget.
  ixany: boolean
}

export interface RatflectorConfig {
  host: string
  port: number
  callsign: string
  password: string
  bridgeUrl?: string
}

export interface PortConfig {
  enabled: boolean
  type: 'serial' | 'ratflector'
  settings: string
  // Consumed by engine/port-flags.ts: sniff gates this port's packets in the Sniffer panel, raw gates
  // the text path in engine/transport.ts (the reference's compat mode). Both are read live, so a change
  // reaches a port that is already connected.
  sniff: boolean
  raw: boolean
  name: string
  // serial-specific
  serial?: SerialConfig
  // ratflector-specific
  ratflector?: RatflectorConfig
}

export interface PingInfo {
  from: string
  to: string
  type: 'request' | 'response' | 'echo_request' | 'echo_response' | 'position_request' | 'position_response'
  data: string
  timestamp: number
}

// Keyless tile layers available on the Map tab (#4). The registry with the URL
// templates, attributions and per-layer max zoom is in engine/tiles.ts.
export type MapLayerId = 'osm' | 'opentopomap' | 'esri'

// A rectangular area in degrees, in the order Leaflet reports bounds. Used by the
// offline tile cache (#3) and by a loaded GPX track (#5).
export interface TileBounds {
  south: number
  west: number
  north: number
  east: number
}

export interface AppConfig {
  myCallsign: string
  // A display label, not a wire field: the reference shows it next to the callsign in its own window,
  // so it has to appear somewhere here too — see `displayName()` in utils/format.ts.
  myName: string
  signOnMessage: string
  signOffMessage: string
  pingInfo: string
  // Which clock the panels print. The event log is what a field session is read from, so the clock on
  // screen has to be the clock the operator asked for — see `formatTime()` in utils/format.ts.
  showUtc: boolean
  ports: PortConfig[]
  mapCenter: [number, number]
  mapZoom: number
  // Tile layer picked on the Map tab. Optional because a config persisted before
  // #4 has no value, and zustand persist merges saved state over the defaults.
  mapLayer?: MapLayerId
  myPosition?: GPSPosition
  focusCenter?: [number, number]
  autoConnect: boolean
  // Matches D-RATS's "Remote file transfers" checkbox (prefs.allow_remote_files)
  // — gates RPC pull-file requests from other stations, not listing.
  allowRemoteFileTransfers: boolean
  // Matches D-RATS's remote_admin_passwd — empty means remote delete is
  // always rejected regardless of what a request sends.
  remoteDeletePassword: string
  // Matches D-RATS's settings/delete_from ("Allow file deletes from"): a comma-separated
  // callsign list checked before the password. Empty is the reference's default and denies
  // every remote delete, because no callsign matches an empty list.
  remoteDeleteAllowList: string
  // D-RATS's settings.ddt_block_size (config UI: 32–4096, steps of 32, default 512).
  // A block is an opaque slice of one zlib stream with no size field on the wire, so the
  // value cannot be negotiated: both ends have to be configured with the same number.
  // The reference's own hard limit is the 4 KB outstanding window, not the frame format —
  // what caps a block in practice is the D-STAR data channel, which carries ~29 payload
  // bytes per frame, so a 1 KB block is ~35 frames that all have to arrive.
  blockSizeBytes: number
  // D-RATS's settings.ddt_block_outlimit (config UI: 1–32, default 4): blocks outstanding
  // before an ack, still capped by the reference's 4 KB window.
  pipelineBlocks: number
  // D-RATS's settings.force_delay (config UI: -32..32, default -2). Negative means a random
  // wait between 0.5 s and abs(value) s before a transmit burst, positive exactly that long,
  // 0 no wait. It is not a wire rule — it is the radio's: the transmitter needs time from
  // key-up before its data channel carries the first bytes, which is the shape the field
  // failure has (block tails intact, block heads lost on every attempt).
  forceDelaySeconds: number
  // D-RATS's settings.warmup_timeout (config UI: 0..16, default 0): after this many idle
  // seconds the warm-up frame goes out before the first real frame of the burst, so the key-up
  // ramp falls on the warm-up and not on a frame that has to arrive. 0 keeps the reference's
  // current behaviour, warm-up at connect only.
  warmupIdleSeconds: number
  // D-RATS's settings.warmup_length (config UI: 0..64, steps of 8, default 16): bytes in the
  // warm-up frame's data.
  warmupLengthBytes: number
  // D-RATS's download_dir equivalent. A picked folder handle does not expose
  // its absolute path to the page, so this is the path the operator records for
  // the shared folder: it is what the Files tab and the event log display.
  fileTransferPath: string
}
