import type { SerialConfig } from '../types'

// What the write loop does with the bytes it hands to the driver.
//
// `writer.write()` resolves when the browser has accepted the bytes, not when the radio has carried
// them. Without a wait the loop runs far ahead of the link: a 512-byte block becomes 64 chunks
// delivered in a fraction of a second, while the data channel is still carrying the first few. That
// is the shape of the 2026-11-29 failure — the head of every block was the part that never arrived.
//
// There are two links here, and the wait has to be built from the slower one:
//   - the serial port, whose speed comes from the framing (the drain part);
//   - the radio's data channel, which carries whatever the serial port delivered at its own rate (the
//     air part).
// The field captures say which one is the limit. At 8 bytes per write on a 9600 port the radio answers
// with an XOFF after almost every piece and releases it 200-780 ms later, so the PC is writing faster
// than the air can carry those bytes. A wait built from the serial drain alone (8 ms for 8 bytes at
// 9600 8N1) is far shorter than the air time for the same bytes, so the pause was doing the work the
// drain was supposed to do — and with the pause at 0 nothing was pacing the loop at all.
export const DEFAULT_TX_CHUNK_BYTES = 8
export const DEFAULT_TX_CHUNK_PAUSE_MS = 10

// D-STAR's low-speed data channel, which is what a handheld in data mode uses. The app cannot measure
// it: the radio does the framing and the app only sees the flow bytes, so this is a configured
// assumption rather than a measurement. 0 turns the air part off and the wait is the serial drain
// alone, which is the behaviour a serial-only link (no radio) wants.
export const DEFAULT_TX_AIR_BITS_PER_SEC = 1200
export const MAX_TX_AIR_BITS_PER_SEC = 128000

export function clampTxChunkBytes(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TX_CHUNK_BYTES
  return Math.min(64, Math.max(1, Math.round(value)))
}

export function clampTxChunkPauseMs(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TX_CHUNK_PAUSE_MS
  return Math.min(100, Math.max(0, Math.round(value)))
}

export function clampTxAirBitsPerSec(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TX_AIR_BITS_PER_SEC
  return Math.min(MAX_TX_AIR_BITS_PER_SEC, Math.max(0, Math.round(value)))
}

// Bits the serial link has to carry for one byte with the configured framing: data bits, a parity bit
// when parity is on, stop bits. Start bit is the same for every framing, so it is the +1 that turns
// "8 bits" into the 10 bits per byte a 9600 8N1 link actually transmits.
export function bitsPerByte(serial: SerialConfig): number {
  const parityBits = serial.parity === 'none' ? 0 : 1
  return 1 + serial.dataBits + parityBits + serial.stopBits
}

export function chunkDrainMs(baudRate: number, bits: number, chunkBytes: number): number {
  if (baudRate <= 0 || bits <= 0 || chunkBytes <= 0) return 0
  return Math.round((chunkBytes * bits * 1000) / baudRate)
}

// Payload bits only, not the 10 bits per byte of the serial framing: the air framing (the TDAT header
// the radio puts in front of each piece) is the radio's own and the app never writes it, so counting it
// here would charge the app for bytes it did not send.
export function chunkAirMs(bitsPerSecond: number, chunkBytes: number): number {
  if (bitsPerSecond <= 0 || chunkBytes <= 0) return 0
  return Math.round((chunkBytes * 8 * 1000) / bitsPerSecond)
}

export interface TxPacingOptions {
  chunkBytes: number
  pauseMs: number
  // The assumed data-channel rate, as clamped from the config.
  airBitsPerSec: number
  // Time the serial port needs to deliver one chunk to the driver.
  drainMs: number
  // Time the data channel needs to carry that chunk on the air.
  airMs: number
  // The wait the loop actually sleeps: the slower of the two, plus the configured pause. Reported
  // through this object so the Files tab can show what the loop will do, rather than the numbers the
  // operator typed.
  totalMs: number
}

// The framing is what the drain estimate is computed from, so the pacing values live with it in
// `SerialConfig`. Without framing (a ratflector port, or a port name the config does not have) both
// physical parts are 0 — a TCP bridge delivers whatever the server sends and has no data channel — but
// the configured pause still applies, because that half is a wait the operator asked for rather than a
// physical one.
export function txPacingFromConfig(serial?: SerialConfig): TxPacingOptions {
  const chunkBytes = clampTxChunkBytes(serial?.chunkBytes ?? DEFAULT_TX_CHUNK_BYTES)
  const pauseMs = clampTxChunkPauseMs(serial?.chunkPauseMs ?? DEFAULT_TX_CHUNK_PAUSE_MS)
  const airBitsPerSec = clampTxAirBitsPerSec(serial?.airBitsPerSec ?? DEFAULT_TX_AIR_BITS_PER_SEC)
  const drainMs = serial ? chunkDrainMs(serial.baudRate, bitsPerByte(serial), chunkBytes) : 0
  const airMs = serial ? chunkAirMs(airBitsPerSec, chunkBytes) : 0
  return {
    chunkBytes,
    pauseMs,
    airBitsPerSec,
    drainMs,
    airMs,
    totalMs: Math.max(drainMs, airMs) + pauseMs,
  }
}
