import { describe, it, expect } from 'vitest'
import {
  clampForceDelay,
  clampWarmupIdleSeconds,
  clampWarmupLength,
  preTransmitDelayMs,
  TransmitGate,
  WARMUP_FRAME_TYPE,
  warmupFrame,
} from './transmit-gate'
import type { DDT2Frame } from '../types'

const chatFrame: DDT2Frame = {
  header: {
    magic: 0x22,
    seq: 0,
    sessionId: 1,
    type: 0,
    checksum: 0,
    length: 2,
    sourceStation: 'IZ2LXI-P',
    destStation: 'CQCQCQ',
  },
  data: new TextEncoder().encode('hi'),
}

describe('the wait before a transmit burst', () => {
  it('follows the reference rule for the configured default', () => {
    // settings.force_delay = -2: a whole number of tenths of a second between 0.5 s and 2 s.
    expect(preTransmitDelayMs(-2, () => 0)).toBe(500)
    expect(preTransmitDelayMs(-2, () => 0.9999)).toBe(2000)
    for (let i = 0; i < 200; i++) {
      const ms = preTransmitDelayMs(-2)
      expect(ms).toBeGreaterThanOrEqual(500)
      expect(ms).toBeLessThanOrEqual(2000)
      expect(ms % 100).toBe(0)
    }

    // A positive value waits exactly that long; 0 waits, which is the reference's constructor
    // default but not what its shipped configuration says.
    expect(preTransmitDelayMs(3)).toBe(3000)
    expect(preTransmitDelayMs(0)).toBe(0)
  })

  it('clamps to the ranges the reference config UI accepts', () => {
    expect(clampForceDelay(-40)).toBe(-32)
    expect(clampForceDelay(40)).toBe(32)
    expect(clampWarmupIdleSeconds(20)).toBe(16)
    expect(clampWarmupIdleSeconds(-1)).toBe(0)
    expect(clampWarmupLength(20)).toBe(24) // rounded to the UI's steps of 8
    expect(clampWarmupLength(68)).toBe(64)
  })
})

describe('the gate', () => {
  it('waits once per burst, not once per frame', async () => {
    const waits: number[] = []
    const sent: DDT2Frame[] = []
    let clock = 0

    const gate = new TransmitGate(
      async (frame) => {
        sent.push(frame)
        clock += 60 // one block's worth of air time at 9600 baud
      },
      {
        forceDelaySeconds: -2,
        warmupIdleSeconds: 0,
        warmupLengthBytes: 16,
        rng: () => 0,
        now: () => clock,
        sleep: async (ms) => {
          waits.push(ms)
          clock += ms
        },
      },
    )

    await gate.transmit(chatFrame)
    expect(waits).toEqual([500])

    // Back-to-back frames are one transmission, so the wait is not repeated for them.
    await gate.transmit(chatFrame)
    await gate.transmit(chatFrame)
    expect(waits).toEqual([500])

    // A gap longer than one frame's worth of air time is a new burst.
    clock += 400
    await gate.transmit(chatFrame)
    expect(waits.length).toBe(2)
    expect(sent.length).toBe(4)
  })

  it('sends the warm-up before the first frame after an idle gap, when that is configured', async () => {
    const sent: DDT2Frame[] = []
    let clock = 0

    const gate = new TransmitGate(
      async (frame) => {
        sent.push(frame)
        clock += 60
      },
      {
        forceDelaySeconds: 0,
        warmupIdleSeconds: 3,
        warmupLengthBytes: 16,
        now: () => clock,
      },
    )

    await gate.transmit(chatFrame)
    // The first transmit has no earlier transmit to be idle from, so the reference sends the
    // warm-up here too: its last_xmit starts at 0.
    expect(sent[0]!.header.type).toBe(WARMUP_FRAME_TYPE)
    expect(sent[0]!.header.sessionId).toBe(0)
    expect(sent[0]!.header.sourceStation).toBe('!')
    expect(sent.length).toBe(2)

    // Frames inside the same burst do not get another warm-up.
    await gate.transmit(chatFrame)
    expect(sent.length).toBe(3)

    // After more than the configured idle time, the next frame is preceded by a warm-up again.
    clock += 4000
    await gate.transmit(chatFrame)
    expect(sent.length).toBe(5)
    expect(sent[3]!.header.type).toBe(WARMUP_FRAME_TYPE)

    // The warm-up frame itself is what the reference's log shows: type 254, uncompressed, and
    // the configured number of data bytes.
    const frame = warmupFrame(16)
    expect(frame.header.length).toBe(16)
    expect(frame.data.length).toBe(16)
    expect(frame.header.magic).toBe(0x22)
  })

  it('does not warm up when the reference current default (0) is in use', async () => {
    const sent: DDT2Frame[] = []
    let clock = 0
    const gate = new TransmitGate(
      async (frame) => {
        sent.push(frame)
        clock += 60
      },
      {
        forceDelaySeconds: 0,
        warmupIdleSeconds: 0,
        warmupLengthBytes: 16,
        now: () => clock,
      },
    )

    await gate.transmit(chatFrame)
    clock += 10000
    await gate.transmit(chatFrame)
    expect(sent.map((f) => f.header.type)).toEqual([0, 0])
  })
})
