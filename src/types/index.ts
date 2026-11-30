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
}

export const SessionType = {
  Stateless: 0,
  General: 1,
  FileTransfer: 5,
  FormTransfer: 6,
  RPC: 7,
} as const
export type SessionType = (typeof SessionType)[keyof typeof SessionType]

export interface FileTransferItem {
  id: string
  sessionId: number
  filename: string
  size: number
  transferred: number
  direction: 'send' | 'receive'
  state:
    | 'negotiating'
    | 'awaiting-offer'
    | 'offer'
    | 'offer-unacked'
    | 'awaiting-response'
    // The engine's own phase names are mirrored here, so the row can never claim a
    // state the engine is not in. 'awaiting-block' is the receive side after it has
    // answered: the answer is on the air, and nothing has come back.
    | 'awaiting-block'
    | 'transferring'
    | 'complete'
    | 'error'
  station: string
  timestamp: number
  // Set when a completed download was written to disk on its own. The row has to be able
  // to say where the bytes went, because "100%" on a download that still needs a click is
  // not a finished download.
  savedTo?: string
}

export interface RemoteFileEntry {
  name: string
  info: string
}

export interface SerialConfig {
  baudRate: number
  dataBits: number
  stopBits: number
  parity: 'none' | 'even' | 'odd'
  flowControl: 'xon/xoff' | 'none'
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

export interface AppConfig {
  myCallsign: string
  myName: string
  signOnMessage: string
  signOffMessage: string
  pingInfo: string
  units: 'imperial' | 'metric'
  showUtc: boolean
  ports: PortConfig[]
  mapCenter: [number, number]
  mapZoom: number
  myPosition?: GPSPosition
  focusCenter?: [number, number]
  autoConnect: boolean
  // Matches D-RATS's "Remote file transfers" checkbox (prefs.allow_remote_files)
  // — gates RPC pull-file requests from other stations, not listing.
  allowRemoteFileTransfers: boolean
  // Matches D-RATS's remote_admin_passwd — empty means remote delete is
  // always rejected regardless of what a request sends.
  remoteDeletePassword: string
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
