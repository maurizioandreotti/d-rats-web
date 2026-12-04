import type { FlowControlMode } from '../types'
import {
  DEFAULT_TX_CHUNK_BYTES,
  DEFAULT_TX_CHUNK_PAUSE_MS,
  DEFAULT_TX_AIR_BITS_PER_SEC,
  bitsPerByte,
  chunkAirMs,
  chunkDrainMs,
  clampTxAirBitsPerSec,
  clampTxChunkBytes,
  clampTxChunkPauseMs,
  type TxPacingOptions,
} from './tx-pacing'

export const XON = 0x11
export const XOFF = 0x13

// The flow-control choice in the Config panel has to decide what happens to 0x11/0x13 in the
// incoming stream. Web Serial has no xonxoff option, so `open()` always gets `flowControl: 'none'`
// and the interpretation is ours: with the mode set to 'none' those bytes are data and must reach
// the transport, with 'xon/xoff' they are control bytes and are consumed here.
//
// It is a separate function so a test can prove the configured value is what decides it.
//
// IXANY is the other half of the choice. A peer that says XOFF and then keeps sending data does not
// send the XON that would release us; with IXANY the first character after the XOFF releases us, and
// that character is still data, so it reaches the transport instead of being eaten as a control byte.
// Without IXANY we sit on the XOFF state until the write-side budget runs out.
export function applyFlowControl(
  data: Uint8Array,
  xonState: boolean,
  mode: FlowControlMode,
  ixany = true,
): { data: Uint8Array; xonState: boolean } {
  if (mode === 'none') return { data, xonState }

  const filtered: number[] = []
  let xon = xonState
  for (const byte of data) {
    if (byte === XOFF) {
      xon = false
      continue
    }
    if (byte === XON) {
      xon = true
      continue
    }
    if (!xon && ixany) xon = true
    filtered.push(byte)
  }
  return { data: new Uint8Array(filtered), xonState: xon }
}

export interface RadioSerialConfig {
  baudRate: number
  dataBits: number
  stopBits: number
  parity: 'none' | 'even' | 'odd'
  // The panel's choice for this port. It is not passed to `open()` (Web Serial has no xonxoff), it
  // decides how the read loop interprets 0x11/0x13.
  flowControl: FlowControlMode
  chunkBytes: number
  chunkPauseMs: number
  // Assumed rate of the radio's data channel. A serial port can only hand bytes to the driver at the
  // baud rate; the radio carries them on the air at its own rate, and the wait between chunks has to be
  // built from the slower of the two. 0 = no air part.
  airBitsPerSec: number
  ixany: boolean
}

interface SerialPortRequestOptions {
  filters?: Array<{ usbVendorId?: number; usbProductId?: number }>
}

interface SerialPortInfo {
  usbVendorId?: number
  usbProductId?: number
}

interface SerialOptions {
  baudRate: number
  dataBits?: number
  stopBits?: number
  parity?: 'none' | 'even' | 'odd'
  flowControl?: 'none' | 'hardware'
  bufferSize?: number
}

interface SerialOutputSignals {
  dataTerminalReady?: boolean
  requestToSend?: boolean
  break?: boolean
}

interface SerialPort {
  readonly readable: ReadableStream<Uint8Array<ArrayBuffer>> | null
  readonly writable: WritableStream<Uint8Array<ArrayBuffer>> | null
  open(options: SerialOptions): Promise<void>
  close(): Promise<void>
  getInfo(): SerialPortInfo
  setSignals(signals: SerialOutputSignals): Promise<void>
  addEventListener(type: 'disconnect', listener: (event: Event) => void): void
  removeEventListener(type: 'disconnect', listener: (event: Event) => void): void
}

interface NavigatorSerial {
  getPorts(): Promise<SerialPort[]>
  requestPort(options?: SerialPortRequestOptions): Promise<SerialPort>
}

export function getSerialApi(): NavigatorSerial | undefined {
  const nav = navigator as Navigator & { serial?: NavigatorSerial }
  return nav.serial
}

export type SniffListener = (direction: 'rx' | 'tx', data: Uint8Array, portName: string) => void

export class RadioSerial {
  static onSniffCallbacks: Array<SniffListener> = []

  static addSniffListener(cb: SniffListener): void {
    RadioSerial.onSniffCallbacks.push(cb)
  }

  static removeSniffListener(cb: SniffListener): void {
    RadioSerial.onSniffCallbacks = RadioSerial.onSniffCallbacks.filter(c => c !== cb)
  }

  static clearSniffListeners(): void {
    RadioSerial.onSniffCallbacks = []
  }

  private port: SerialPort | null = null
  private reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | null = null
  private writer: WritableStreamDefaultWriter<Uint8Array<ArrayBuffer>> | null = null

  private onDataCallbacks: Array<(data: Uint8Array) => void> = []
  private onDisconnect: (() => void) | null = null

  addDataCallback(cb: (data: Uint8Array) => void): void {
    this.onDataCallbacks.push(cb)
  }

  removeDataCallback(cb: (data: Uint8Array) => void): void {
    this.onDataCallbacks = this.onDataCallbacks.filter(c => c !== cb)
  }

  private xonState = true
  private xoffTimeoutMs = 15000
  private ixany = true
  private chunkBytes = DEFAULT_TX_CHUNK_BYTES
  private chunkPauseMs = DEFAULT_TX_CHUNK_PAUSE_MS
  private airBitsPerSec = DEFAULT_TX_AIR_BITS_PER_SEC
  // The framing the drain estimate is computed from is fixed by `open()`, so it is captured at
  // connect. The pacing numbers sitting on top of it can change without a reconnect.
  private framing = { baudRate: 9600, bitsPerByte: 10, airBitsPerSec: DEFAULT_TX_AIR_BITS_PER_SEC }
  private readLoopActive = false
  private closed = false
  private disconnectNotified = false
  private portName = ''
  private flowMode: FlowControlMode = 'xon/xoff'

  // The sniffer gate is per port, so the listener has to know which port a packet came from.
  // The name is set by TransportManager at connect; a listener that receives '' is a packet it cannot
  // attribute, and the gate treats an unknown port as "capture it" rather than dropping it.
  setPortName(name: string): void {
    this.portName = name
  }

  get name(): string {
    return this.portName
  }

  // Set at connect and again whenever the config changes, so the panel choice reaches a port that is
  // already connected without a reconnect.
  setFlowControlMode(mode: FlowControlMode): void {
    this.flowMode = mode
  }

  get flowControlMode(): FlowControlMode {
    return this.flowMode
  }

  setIxany(enabled: boolean): void {
    this.ixany = enabled
  }

  get ixanyEnabled(): boolean {
    return this.ixany
  }

  // The numbers the write loop will use for this port, as clamped by the same functions the Config
  // panel clamps through — so the wait shown in the Files tab is the wait the loop sleeps.
  setTxPacing(options: TxPacingOptions): void {
    this.chunkBytes = clampTxChunkBytes(options.chunkBytes)
    this.chunkPauseMs = clampTxChunkPauseMs(options.pauseMs)
    this.airBitsPerSec = clampTxAirBitsPerSec(options.airBitsPerSec)
  }

  get txPacing(): TxPacingOptions {
    return {
      chunkBytes: this.chunkBytes,
      pauseMs: this.chunkPauseMs,
      airBitsPerSec: this.airBitsPerSec,
      drainMs: chunkDrainMs(this.framing.baudRate, this.framing.bitsPerByte, this.chunkBytes),
      airMs: chunkAirMs(this.airBitsPerSec, this.chunkBytes),
      totalMs: this.waitMs(),
    }
  }

  // The slower of the two physical parts, plus the configured pause. This is the number the write loop
  // sleeps, and the same number the panels report, so a row on screen and a gap on the wire are the
  // same gap.
  private waitMs(): number {
    return (
      Math.max(
        chunkDrainMs(this.framing.baudRate, this.framing.bitsPerByte, this.chunkBytes),
        chunkAirMs(this.airBitsPerSec, this.chunkBytes),
      ) + this.chunkPauseMs
    )
  }

  setOnData(cb: (data: Uint8Array) => void): void {
    // Replace all (keeps existing behavior for callers that use setOnData)
    this.onDataCallbacks = [cb]
  }

  setOnDisconnect(cb: () => void): void {
    this.onDisconnect = cb
  }

  static async requestPort(): Promise<SerialPort> {
    const api = getSerialApi()
    if (!api) {
      throw new Error('Web Serial API not available. Use Chrome or Edge.')
    }
    return api.requestPort()
  }

  static async getKnownPorts(): Promise<SerialPort[]> {
    const api = getSerialApi()
    if (!api) return []
    return api.getPorts()
  }

  async connect(port: SerialPort, config: RadioSerialConfig): Promise<void> {
    this.closed = false
    this.disconnectNotified = false
    this.flowMode = config.flowControl
    this.ixany = config.ixany
    this.framing = {
      baudRate: config.baudRate,
      bitsPerByte: bitsPerByte(config),
      airBitsPerSec: clampTxAirBitsPerSec(config.airBitsPerSec),
    }
    this.chunkBytes = clampTxChunkBytes(config.chunkBytes)
    this.chunkPauseMs = clampTxChunkPauseMs(config.chunkPauseMs)
    this.xonState = true

    if (port.readable || port.writable) {
      try {
        const oldReader = port.readable?.getReader()
        oldReader?.cancel()
        oldReader?.releaseLock()
      } catch { /* ignore */ }
      try {
        const oldWriter = port.writable?.getWriter()
        await oldWriter?.close()
        oldWriter?.releaseLock()
      } catch { /* ignore */ }
      try { await port.close() } catch { /* ignore */ }
    }

    await port.open({
      baudRate: config.baudRate,
      dataBits: config.dataBits,
      stopBits: config.stopBits,
      parity: config.parity,
      flowControl: 'none',
    })

    this.port = port

    // Set DTR and RTS — many ICOM USB cables need these for power.
    // Retry a few times because some USB-serial drivers are flaky.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await port.setSignals({ dataTerminalReady: true, requestToSend: true })
        console.log('[RadioSerial] setSignals(DTR=1, RTS=1) OK on attempt', attempt + 1)
        break
      } catch (err) {
        console.warn('[RadioSerial] setSignals() attempt', attempt + 1, 'failed:', err)
        await sleep(200)
      }
    }

    // Verify DTR/RTS state by reading back (not supported by all browsers)
    try {
      await port.setSignals({ dataTerminalReady: true })
      console.log('[RadioSerial] DTR re-verified')
    } catch { /* ignore */ }

    port.addEventListener('disconnect', () => {
      if (!this.disconnectNotified) {
        this.disconnectNotified = true
        this.closed = true
        this.onDisconnect?.()
      }
    })

    if (!port.writable || !port.readable) {
      throw new Error('Serial port opened but readable/writable streams not available')
    }

    this.writer = port.writable.getWriter()

    console.log('[RadioSerial] Connection established, starting read loop')
    this.startReadLoop()
  }

  async disconnect(): Promise<void> {
    this.closed = true
    this.xonState = true

    try { this.reader?.cancel() } catch { /* ignore */ }
    this.reader = null

    try { this.writer?.close() } catch { /* ignore */ }
    this.writer = null

    try { if (this.port) await this.port.close() } catch { /* ignore */ }
    this.port = null
  }

  // Serializes all send() calls onto a single queue. Without this, two
  // frames sent around the same time (e.g. a position-ping reply firing
  // while a file-transfer ACK is also going out) would both be mid-flight
  // in sendNow()'s chunked write loop at once — their 8-byte chunks
  // interleave on the wire since they share one writer, corrupting both
  // frames. Chaining through .catch(() => {}) lets a failed send still
  // reject for its own caller without wedging the queue for the next one.
  private sendQueue: Promise<void> = Promise.resolve()

  send(data: Uint8Array): Promise<void> {
    const run = this.sendQueue.then(() => this.sendNow(data))
    this.sendQueue = run.catch(() => {})
    return run
  }

  private async sendNow(data: Uint8Array): Promise<void> {
    if (!this.writer || this.closed) {
      console.error('[RadioSerial] send() failed: not connected')
      throw new Error('Serial port not connected')
    }

    console.log('[RadioSerial] send() called with', data.length, 'bytes')
    const chunk = this.chunkBytes
    // The slower of the two physical parts plus the configured pause. `write()` resolves when the
    // browser has accepted the bytes, so this wait is the only thing that keeps the loop from running
    // ahead of the radio. It is counted from the write rather than from when the driver actually took
    // the bytes, so the gap on the wire is at least this long — never shorter.
    const waitMs = this.waitMs()
    // One XOFF budget for the whole frame, not per chunk. Per-chunk it was
    // xoffTimeoutMs *times the chunk count* — a 1KB frame could sit here for
    // half an hour — and since send() now queues, that stalls every other
    // frame behind it (RPC replies included) long past any peer's timeout.
    const xoffDeadline = Date.now() + this.xoffTimeoutMs
    for (let pos = 0; pos < data.length; pos += chunk) {
      const end = Math.min(pos + chunk, data.length)
      const slice = data.subarray(pos, end)

      for (const cb of RadioSerial.onSniffCallbacks) cb('tx', slice, this.portName)

      try {
        await this.writer.write(slice as Uint8Array<ArrayBuffer>)
      } catch (err) {
        console.error('[RadioSerial] write() error at pos', pos, ':', err)
        throw err
      }

      while (!this.xonState) {
        if (Date.now() > xoffDeadline) {
          console.warn('[RadioSerial] XOFF budget exhausted, resuming send anyway')
          this.xonState = true
          break
        }
        await sleep(10)
      }

      if (this.closed) {
        throw new Error('Serial port disconnected during write')
      }

      // Only between chunks. Waiting after the last one would hold the send queue for a full drain
      // with nothing left to send.
      if (end < data.length && waitMs > 0) await sleep(waitMs)
    }
    console.log('[RadioSerial] send() completed')
  }

  private startReadLoop(): void {
    if (this.readLoopActive) return
    this.readLoopActive = true

    console.log('[RadioSerial] Read loop started')

    const loop = async () => {
      console.log('[RadioSerial] Reader:', !!this.reader, 'Closed:', this.closed)

      // Poll: some Chrome versions need delay before readable is ready
      if (!this.reader && this.port) {
        for (let i = 0; i < 100; i++) {
          await sleep(100)
          if (this.closed) {
            console.log('[RadioSerial] Poll aborted: closed')
            this.readLoopActive = false
            return
          }
          if (this.port.readable) {
            this.reader = this.port.readable.getReader()
            console.log('[RadioSerial] Reader obtained after poll (attempt', i + 1, ')')
            break
          }
        }
      }

      while (!this.closed && this.reader) {
        try {
          const { value, done } = await this.reader.read()
          if (done) {
            console.log('[RadioSerial] Reader done')
            break
          }
          if (!value) {
            console.log('[RadioSerial] Empty read')
            continue
          }

          console.log('[RadioSerial] Read', value.length, 'bytes:', Array.from(value.slice(0, 16)).map(b => b.toString(16).padStart(2, '0')).join(' '))

          const gate = applyFlowControl(value, this.xonState, this.flowMode, this.ixany)
          this.xonState = gate.xonState

          for (const cb of RadioSerial.onSniffCallbacks) {
            try {
              cb('rx', value, this.portName)
            } catch (err) {
              console.error('[RadioSerial] Sniff callback threw, continuing read loop:', err)
            }
          }

          if (gate.data.length > 0) {
            for (const cb of this.onDataCallbacks) {
              try {
                cb(gate.data)
              } catch (err) {
                console.error('[RadioSerial] Data callback threw, continuing read loop:', err)
              }
            }
          }
        } catch (err) {
          console.log('[RadioSerial] Read error:', err)
          break
        }
      }

      console.log('[RadioSerial] Read loop ended')
      this.reader = null
      this.readLoopActive = false

      // Auto-restart if still connected
      if (!this.closed && this.port) {
        console.log('[RadioSerial] Restarting read loop in 500ms...')
        await sleep(500)
        this.startReadLoop()
      }
    }

    loop()
  }

  get isConnected(): boolean {
    return this.port !== null && !this.closed
  }

  get portInfo(): { usbVendorId?: number; usbProductId?: number } | null {
    if (!this.port) return null
    return this.port.getInfo()
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
