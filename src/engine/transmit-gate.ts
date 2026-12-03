import { MAGIC_UNCOMPRESSED, SESSION_CONTROL } from './ddt2'
import type { AppConfig, DDT2Frame } from '../types'

// The two transmit-side rules the reference has and this port did not. Neither is part of the
// wire format — they are about the radio: the transmitter takes time from key-up before its
// data channel carries the first bytes, so the reference waits before a burst and, after an
// idle gap, sends a warm-up frame first so the ramp falls on the warm-up instead of on the
// frame that has to arrive.
//
// This is the reference's own answer to the shape of the 2026-11-29 field failure: every
// failed span shared its last 62 bytes while its first ~50 differed, so the part that arrives
// on every attempt is the tail and the part lost on every attempt is the beginning of the
// transmission. A decoder cannot fix that; waiting before the burst is what the reference does
// about it.

// D-RATS's settings.force_delay (config UI: -32..32, default -2). Negative means a random
// wait between 0.5 s and abs(value) s before a burst, positive means exactly that long,
// 0 means no wait. Applied once per burst, not once per frame.
export const FORCE_DELAY_MIN = -32
export const FORCE_DELAY_MAX = 32
export const DEFAULT_FORCE_DELAY_SECONDS = -2

// D-RATS's settings.warmup_timeout (config UI: 0..16, default 0). When more than this many
// seconds have passed since the last transmit, the warm-up frame goes out before the real one.
export const WARMUP_IDLE_MIN = 0
export const WARMUP_IDLE_MAX = 16
export const DEFAULT_WARMUP_IDLE_SECONDS = 0

// D-RATS's settings.warmup_length (config UI: 0..64, steps of 8, default 16) — the number of
// bytes in the warm-up frame's data.
export const WARMUP_LENGTH_MIN = 0
export const WARMUP_LENGTH_MAX = 64
export const DEFAULT_WARMUP_LENGTH_BYTES = 16

// Warm-up frames carry the reference's own convention: type 254 on the control session,
// uncompressed, sent between two '!' stations, so no peer reads them as a message.
export const WARMUP_FRAME_TYPE = 254

// A burst is a run of frames written back to back. The reference applies the delay once per
// pass over its output queue, so the equivalent here is a new run: the burst ends when the gate
// has been quiet longer than one frame's worth of air time. At 9600 baud an 8-byte chunk is
// about 8 ms, so 250 ms is comfortably inside a single burst.
const BURST_QUIET_MS = 250

export function clampForceDelay(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_FORCE_DELAY_SECONDS
  return Math.min(FORCE_DELAY_MAX, Math.max(FORCE_DELAY_MIN, Math.round(value)))
}

export function clampWarmupIdleSeconds(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_WARMUP_IDLE_SECONDS
  return Math.min(WARMUP_IDLE_MAX, Math.max(WARMUP_IDLE_MIN, Math.round(value)))
}

export function clampWarmupLength(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_WARMUP_LENGTH_BYTES
  return Math.min(
    WARMUP_LENGTH_MAX,
    Math.max(WARMUP_LENGTH_MIN, Math.round(value / 8) * 8),
  )
}

// Config → engine, in one place. The Config panel clamps through these same functions, so the number
// on screen is the number the gate uses; a value that arrives here from a persisted config is clamped
// the same way, which is what keeps a stored value from being outside the range a real peer expects.
export function gateOptionsFromConfig(config: AppConfig): TransmitGateOptions {
  return {
    forceDelaySeconds: clampForceDelay(config.forceDelaySeconds),
    warmupIdleSeconds: clampWarmupIdleSeconds(config.warmupIdleSeconds),
    warmupLengthBytes: clampWarmupLength(config.warmupLengthBytes),
  }
}

// The reference's rule for the wait before a burst. Kept as a pure function so a field test can
// be reproduced: with the configured default (-2) the wait is a whole number of tenths of a
// second between 0.5 s and 2 s, which is what a real D-RATS peer sees from us and what we see
// from it.
export function preTransmitDelayMs(
  forceDelaySeconds: number,
  rng: () => number = Math.random,
): number {
  if (forceDelaySeconds === 0) return 0
  if (forceDelaySeconds > 0) return forceDelaySeconds * 1000

  const minTenths = 5
  const maxTenths = Math.abs(forceDelaySeconds) * 10
  if (maxTenths < minTenths) return minTenths * 100
  const tenths = minTenths + Math.floor(rng() * (maxTenths - minTenths + 1))
  return tenths * 100
}

export function warmupFrame(lengthBytes: number): DDT2Frame {
  return {
    header: {
      magic: MAGIC_UNCOMPRESSED,
      seq: 0,
      sessionId: SESSION_CONTROL,
      type: WARMUP_FRAME_TYPE,
      checksum: 0,
      length: lengthBytes,
      sourceStation: '!',
      destStation: '!',
    },
    data: new Uint8Array(lengthBytes).fill(0x01),
  }
}

export interface TransmitGateOptions {
  forceDelaySeconds: number
  warmupIdleSeconds: number
  warmupLengthBytes: number
  // Injectable so a test can watch what the gate would do on air without waiting for it.
  sleep?: (ms: number) => Promise<void>
  rng?: () => number
  now?: () => number
}

export class TransmitGate {
  private lastTransmitAt = 0
  private delayedForBurst = false
  private writeFrame: (frame: DDT2Frame, compress: boolean) => Promise<void>
  private options: TransmitGateOptions

  constructor(
    writeFrame: (frame: DDT2Frame, compress: boolean) => Promise<void>,
    options: TransmitGateOptions,
  ) {
    this.writeFrame = writeFrame
    this.options = options
  }

  async transmit(frame: DDT2Frame, compress = true): Promise<void> {
    const now = this.now()
    const forceDelay = Number.isFinite(this.options.forceDelaySeconds)
      ? this.options.forceDelaySeconds
      : 0
    const idle = Number.isFinite(this.options.warmupIdleSeconds)
      ? this.options.warmupIdleSeconds
      : 0

    if (this.lastTransmitAt > 0 && now - this.lastTransmitAt > BURST_QUIET_MS) {
      this.delayedForBurst = false
    }

    const delay = preTransmitDelayMs(forceDelay, this.options.rng)
    if (delay > 0 && !this.delayedForBurst) {
      await (this.options.sleep ?? sleep)(delay)
      this.delayedForBurst = true
    }

    if (
      idle > 0 &&
      (this.lastTransmitAt === 0 || now - this.lastTransmitAt > idle * 1000)
    ) {
      const length = Number.isFinite(this.options.warmupLengthBytes)
        ? this.options.warmupLengthBytes
        : DEFAULT_WARMUP_LENGTH_BYTES
      await this.writeFrame(warmupFrame(length), false)
      this.lastTransmitAt = this.now()
    }

    await this.writeFrame(frame, compress)
    this.lastTransmitAt = this.now()
  }

  get lastTransmitAtMs(): number {
    return this.lastTransmitAt
  }

  get forceDelayMs(): number {
    const forceDelay = Number.isFinite(this.options.forceDelaySeconds)
      ? this.options.forceDelaySeconds
      : 0
    return preTransmitDelayMs(forceDelay)
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
