import type { SerialConfig } from '../types'

// What the write loop does with the bytes it hands to the driver.
//
// `writer.write()` resolves when the browser has accepted the bytes, not when the radio has carried
// them. Without a wait the loop runs far ahead of the link: a 512-byte block becomes 64 chunks
// delivered in a fraction of a second, while the data channel is still carrying the first few. That
// is the shape of the 2026-11-29 failure — the head of every block was the part that never arrived.
//
// So the loop writes a small piece, then waits long enough for the link to have carried it. The wait
// has two parts: the physical drain time, computed from the port's framing, and the pause the
// operator configures on top of it.
export const DEFAULT_TX_CHUNK_BYTES = 8
export const DEFAULT_TX_CHUNK_PAUSE_MS = 10

export function clampTxChunkBytes(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TX_CHUNK_BYTES
  return Math.min(64, Math.max(1, Math.round(value)))
}

export function clampTxChunkPauseMs(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TX_CHUNK_PAUSE_MS
  return Math.min(100, Math.max(0, Math.round(value)))
}

// Bits the link has to carry for one byte with the configured framing: data bits, a parity bit when
// parity is on, stop bits. Start bit is the same for every framing, so it is the +1 that turns
// "8 bits" into the 10 bits per byte a 9600 8N1 link actually transmits.
export function bitsPerByte(serial: SerialConfig): number {
  const parityBits = serial.parity === 'none' ? 0 : 1
  return 1 + serial.dataBits + parityBits + serial.stopBits
}

export function chunkDrainMs(baudRate: number, bits: number, chunkBytes: number): number {
  if (baudRate <= 0 || bits <= 0 || chunkBytes <= 0) return 0
  return Math.round((chunkBytes * bits * 1000) / baudRate)
}

export interface TxPacingOptions {
  chunkBytes: number
  pauseMs: number
  // The wait the loop actually sleeps between chunks: drain time for the configured framing plus
  // the configured pause. Reported through this object so the Files tab can show what the loop will
  // do, rather than the two numbers the operator typed.
  totalMs: number
}

// The framing is what the drain estimate is computed from, so the pacing values live with it in
// `SerialConfig`. Without framing (a ratflector port, or a port name the config does not have) the
// drain part is 0 — a TCP bridge delivers whatever the server sends — but the configured pause still
// applies, because that half is a wait the operator asked for rather than a physical one.
export function txPacingFromConfig(serial?: SerialConfig): TxPacingOptions {
  const chunkBytes = clampTxChunkBytes(serial?.chunkBytes ?? DEFAULT_TX_CHUNK_BYTES)
  const pauseMs = clampTxChunkPauseMs(serial?.chunkPauseMs ?? DEFAULT_TX_CHUNK_PAUSE_MS)
  const drainMs = serial ? chunkDrainMs(serial.baudRate, bitsPerByte(serial), chunkBytes) : 0
  return { chunkBytes, pauseMs, totalMs: drainMs + pauseMs }
}
