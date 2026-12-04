import { describe, it, expect } from 'vitest'
import {
  DEFAULT_TX_CHUNK_BYTES,
  DEFAULT_TX_CHUNK_PAUSE_MS,
  bitsPerByte,
  chunkDrainMs,
  clampTxChunkBytes,
  clampTxChunkPauseMs,
  txPacingFromConfig,
} from './tx-pacing'
import { RadioSerial, type RadioSerialConfig } from './serial'
import { Transport } from './transport'
import { TransportManager } from './transport-manager'
import { useConfigStore } from '../store/config-store'
import type { SerialConfig } from '../types'

function serialConfig(over: Partial<SerialConfig> = {}): SerialConfig {
  const base: SerialConfig = {
    baudRate: 9600,
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    flowControl: 'xon/xoff',
    chunkBytes: DEFAULT_TX_CHUNK_BYTES,
    chunkPauseMs: DEFAULT_TX_CHUNK_PAUSE_MS,
    ixany: true,
  }
  return { ...base, ...over }
}

describe('the drain estimate the wait is built from', () => {
  it('counts the start bit, so 8N1 is 10 bits per byte rather than 8', () => {
    // The figure an operator reasons with is "8 bits", but a byte on the wire is start + data +
    // parity + stop. Getting this wrong makes the wait short by 20% at the default framing.
    expect(bitsPerByte(serialConfig())).toBe(10)
    expect(bitsPerByte(serialConfig({ parity: 'even' }))).toBe(11)
    expect(bitsPerByte(serialConfig({ dataBits: 7, stopBits: 2 }))).toBe(10)
  })

  it('converts bits and baud rate into the time the link needs for a chunk', () => {
    expect(chunkDrainMs(9600, 10, 8)).toBe(8)
    // The same chunk is a shorter wait on a faster port, which is why pacing is per port: the framing
    // is what the estimate is computed from.
    expect(chunkDrainMs(115200, 10, 8)).toBe(1)
  })

  it('adds the configured pause on top of the physical part', () => {
    expect(txPacingFromConfig(serialConfig())).toEqual({ chunkBytes: 8, pauseMs: 10, totalMs: 18 })
    expect(txPacingFromConfig(serialConfig({ chunkPauseMs: 0 })).totalMs).toBe(8)
  })

  it('honours the pause without framing, because that half is a configured wait', () => {
    // A ratflector port has no baud rate: a TCP bridge delivers whatever the server sends, so there is
    // nothing to compute a drain time from. The pause the operator asked for still applies.
    expect(txPacingFromConfig()).toEqual({
      chunkBytes: DEFAULT_TX_CHUNK_BYTES,
      pauseMs: DEFAULT_TX_CHUNK_PAUSE_MS,
      totalMs: DEFAULT_TX_CHUNK_PAUSE_MS,
    })
  })

  it('clamps to the ranges the panel offers', () => {
    expect(clampTxChunkBytes(200)).toBe(64)
    expect(clampTxChunkBytes(0)).toBe(1)
    expect(clampTxChunkBytes(Number.NaN)).toBe(DEFAULT_TX_CHUNK_BYTES)
    expect(clampTxChunkPauseMs(150)).toBe(100)
    expect(clampTxChunkPauseMs(-5)).toBe(0)
    expect(clampTxChunkPauseMs(Number.NaN)).toBe(DEFAULT_TX_CHUNK_PAUSE_MS)
  })
})

// Only the driver boundary is faked: the write loop is the production code. A `write()` that resolves
// immediately is exactly the situation the pacing exists for — the browser accepts the bytes long
// before the radio has carried them.
function fakePort(chunksWritten: number[], stamps?: number[]) {
  const port = {
    open: async () => {},
    close: async () => {},
    setSignals: async () => {},
    addEventListener: () => {},
    readable: {
      getReader: () => ({
        read: async () => ({ done: true, value: undefined }),
        cancel: async () => {},
        releaseLock: () => {},
      }),
    },
    writable: {
      getWriter: () => ({
        write: async (data: Uint8Array) => {
          chunksWritten.push(data.length)
          if (stamps) stamps.push(Date.now())
        },
        close: async () => {},
        releaseLock: () => {},
      }),
    },
  }
  return port as unknown as Parameters<RadioSerial['connect']>[0]
}

describe('what the write loop does with the configured values', () => {
  it('writes a chunk, waits for the link to carry it, then writes the next', async () => {
    const chunks: number[] = []
    const serial = new RadioSerial()
    await serial.connect(fakePort(chunks), { ...serialConfig({ chunkBytes: 4, chunkPauseMs: 30 }) } as RadioSerialConfig)

    const started = Date.now()
    await serial.send(new Uint8Array(20))
    const elapsed = Date.now() - started

    // Five chunks of 4 bytes. The wait is only between chunks: after the last one there is nothing
    // left to send, so holding the send queue for a full drain would delay every frame behind it.
    expect(chunks).toEqual([4, 4, 4, 4, 4])
    const perGap = chunkDrainMs(9600, 10, 4) + 30
    expect(elapsed).toBeGreaterThanOrEqual(4 * perGap)
    expect(elapsed).toBeLessThan(5 * perGap + 50)
  })

  it('does not wait after the last chunk', async () => {
    const chunks: number[] = []
    const serial = new RadioSerial()
    await serial.connect(fakePort(chunks), {
      ...serialConfig({ chunkBytes: 8, chunkPauseMs: 40 }),
    } as RadioSerialConfig)

    const started = Date.now()
    await serial.send(new Uint8Array(8))
    expect(chunks).toEqual([8])
    expect(Date.now() - started).toBeLessThan(50)
  })

  it('with the pause at 0 the gap between chunks is the air time alone', async () => {
    // The no-pause case is what a field test is run with, so it has to be pinned: the loop still
    // cannot run ahead of the link, but nothing is added on top of the air time. This is the
    // difference between "the bytes reach the driver back to back at the link rate" and the
    // configured pause, which puts an idle gap on the line after every piece — the thing that makes
    // the radio flush a short data frame instead of a full one.
    const chunks: number[] = []
    const stamps: number[] = []
    const serial = new RadioSerial()
    await serial.connect(fakePort(chunks, stamps), {
      ...serialConfig({ chunkBytes: 4, chunkPauseMs: 0 }),
    } as RadioSerialConfig)

    const started = Date.now()
    await serial.send(new Uint8Array(20))
    const total = Date.now() - started

    const drain = chunkDrainMs(9600, 10, 4)
    expect(chunks).toEqual([4, 4, 4, 4, 4])
    expect(serial.txPacing).toEqual({ chunkBytes: 4, pauseMs: 0, totalMs: drain })

    const gaps = stamps.slice(1).map((t, i) => t - stamps[i]!)
    expect(gaps.length).toBe(4)
    for (const gap of gaps) {
      // The wait is the drain, so a gap shorter than the air time would mean the loop ran ahead of
      // the link anyway.
      expect(gap).toBeGreaterThanOrEqual(drain)
      // A configured pause would have made each gap drain + 10 ms, i.e. the total at least 56 ms.
      expect(gap).toBeLessThan(drain + 30)
    }
    expect(total).toBeGreaterThanOrEqual(4 * drain)
    expect(total).toBeLessThan(4 * (drain + 30))
  })

  it('uses the values pushed by a config change, not the ones captured at connect', async () => {
    const chunks: number[] = []
    const name = useConfigStore.getState().config.ports[0]!.name
    const mgr = new TransportManager()
    const serial = new RadioSerial()
    const transport = {
      setRawMode: () => {},
      setTransmitGateOptions: () => {},
    } as unknown as Transport
    await serial.connect(fakePort(chunks), { ...serialConfig() } as RadioSerialConfig)
    mgr.registerSerialTransport(name, serial, transport)

    // The production path: the panel writes the config, the manager resolves and pushes it. A reconnect
    // is not needed, because the framing that the estimate uses is already captured and only the
    // numbers on top of it changed.
    useConfigStore.getState().updatePort(0, {
      serial: serialConfig({ chunkBytes: 2, chunkPauseMs: 60 }),
    })
    mgr.applyPortFlags()

    // 2 bytes at 9600 8N1 is 2 ms of air time, so the loop sleeps 62 ms, not the 70 the two typed
    // numbers would suggest. The value reported is the value slept.
    expect(serial.txPacing).toEqual({ chunkBytes: 2, pauseMs: 60, totalMs: 62 })

    const started = Date.now()
    await serial.send(new Uint8Array(10))
    expect(chunks).toEqual([2, 2, 2, 2, 2])
    expect(Date.now() - started).toBeGreaterThanOrEqual(4 * 62)
  })
})
