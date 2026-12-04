import { describe, it, expect } from 'vitest'
import {
  DEFAULT_TX_CHUNK_BYTES,
  DEFAULT_TX_CHUNK_PAUSE_MS,
  DEFAULT_TX_AIR_BITS_PER_SEC,
  MAX_TX_AIR_BITS_PER_SEC,
  bitsPerByte,
  chunkAirMs,
  chunkDrainMs,
  clampTxAirBitsPerSec,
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
    airBitsPerSec: DEFAULT_TX_AIR_BITS_PER_SEC,
    ixany: true,
  }
  return { ...base, ...over }
}

describe('the two physical parts the wait is built from', () => {
  it('the serial part counts the start bit, so 8N1 is 10 bits per byte rather than 8', () => {
    // The figure an operator reasons with is "8 bits", but a byte on the wire is start + data +
    // parity + stop. Getting this wrong makes the wait short by 20% at the default framing.
    expect(bitsPerByte(serialConfig())).toBe(10)
    expect(bitsPerByte(serialConfig({ parity: 'even' }))).toBe(11)
    expect(bitsPerByte(serialConfig({ dataBits: 7, stopBits: 2 }))).toBe(10)
    expect(chunkDrainMs(9600, 10, 8)).toBe(8)
    // The same chunk is a shorter wait on a faster port, which is why pacing is per port: the framing
    // is what the estimate is computed from.
    expect(chunkDrainMs(115200, 10, 8)).toBe(1)
  })

  it('the air part counts payload bits only, because the app does not write the radio framing', () => {
    // The TDAT header the radio puts in front of each piece is the radio's own, so charging the app for
    // it would make the wait longer than the air actually needs. At the same numbers, the air part is
    // the payload bits and the drain part is the 10-bits-per-byte serial framing.
    expect(chunkAirMs(9600, 8)).toBe(7)
    expect(chunkAirMs(1200, 8)).toBe(53)
    // 0 is the "no data channel" setting, so nothing is charged for the air.
    expect(chunkAirMs(0, 8)).toBe(0)
  })

  it('the wait is the slower link, so at the default the air time decides it rather than the serial drain', () => {
    // This is the whole point of the rule: a 9600 port hands 8 bytes to the driver in 8 ms, but the
    // data channel needs ~53 ms to carry them. A wait built from the drain alone lets the loop run
    // ahead of the radio, which is what the field captures show (the radio answers with XOFF after
    // almost every piece).
    const pacing = txPacingFromConfig(serialConfig())
    expect(pacing).toEqual({
      chunkBytes: 8,
      pauseMs: 10,
      airBitsPerSec: 1200,
      drainMs: 8,
      airMs: 53,
      totalMs: 63,
    })
    expect(pacing.totalMs).not.toBe(pacing.drainMs + pacing.pauseMs)
  })

  it('a faster serial port does not make the wait shorter, because the radio is still the slower link', () => {
    // The case that would otherwise be read as "the port is fast, so pacing is not needed": at 115200
    // the drain for the same chunk is 1 ms, and the air part is unchanged.
    const pacing = txPacingFromConfig(serialConfig({ baudRate: 115200, chunkPauseMs: 0 }))
    expect(pacing.drainMs).toBe(1)
    expect(pacing.airMs).toBe(53)
    expect(pacing.totalMs).toBe(53)
  })

  it('turning the air part off falls back to the serial drain alone', () => {
    // A link with no radio data channel (a plain serial connection, or a peer reached over a bridge)
    // should not be paced by an assumed air rate.
    const pacing = txPacingFromConfig(serialConfig({ airBitsPerSec: 0, chunkPauseMs: 0 }))
    expect(pacing.airMs).toBe(0)
    expect(pacing.totalMs).toBe(pacing.drainMs)
  })

  it('the configured pause is added on top of the physical part', () => {
    expect(txPacingFromConfig(serialConfig({ chunkPauseMs: 0 })).totalMs).toBe(53)
    expect(txPacingFromConfig(serialConfig({ chunkPauseMs: 100 })).totalMs).toBe(153)
  })

  it('honours the pause without framing, because that half is a configured wait', () => {
    // A ratflector port has no baud rate and no data channel: a TCP bridge delivers whatever the server
    // sends, so there is nothing to compute either physical part from. The pause the operator asked for
    // still applies.
    const pacing = txPacingFromConfig()
    expect(pacing).toEqual({
      chunkBytes: DEFAULT_TX_CHUNK_BYTES,
      pauseMs: DEFAULT_TX_CHUNK_PAUSE_MS,
      airBitsPerSec: DEFAULT_TX_AIR_BITS_PER_SEC,
      drainMs: 0,
      airMs: 0,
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
    expect(clampTxAirBitsPerSec(999999)).toBe(MAX_TX_AIR_BITS_PER_SEC)
    expect(clampTxAirBitsPerSec(-100)).toBe(0)
    expect(clampTxAirBitsPerSec(Number.NaN)).toBe(DEFAULT_TX_AIR_BITS_PER_SEC)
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
  it('writes a chunk, waits for the air to carry it, then writes the next', async () => {
    const chunks: number[] = []
    const serial = new RadioSerial()
    await serial.connect(fakePort(chunks), { ...serialConfig({ chunkBytes: 4, chunkPauseMs: 30 }) } as RadioSerialConfig)

    const started = Date.now()
    await serial.send(new Uint8Array(20))
    const elapsed = Date.now() - started

    // Five chunks of 4 bytes. The wait is only between chunks: after the last one there is nothing
    // left to send, so holding the send queue for a full drain would delay every frame behind it.
    expect(chunks).toEqual([4, 4, 4, 4, 4])
    const perGap = chunkAirMs(DEFAULT_TX_AIR_BITS_PER_SEC, 4) + 30
    expect(perGap).toBeGreaterThan(chunkDrainMs(9600, 10, 4) + 30)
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

  it('with the pause at 0 the gap between chunks is still the air time, not the serial drain', async () => {
    // The no-pause case is what a field test is run with, so it has to be pinned: the loop still
    // cannot run ahead of the link, but nothing is added on top of the air time. At 4 bytes on a 9600
    // port the drain is 4 ms and the air is 27 ms — a gap of 4 ms would mean the loop paced itself by
    // the port, which is the behaviour the field captures say is not enough.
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
    const air = chunkAirMs(DEFAULT_TX_AIR_BITS_PER_SEC, 4)
    expect(air).toBeGreaterThan(drain)
    expect(chunks).toEqual([4, 4, 4, 4, 4])
    expect(serial.txPacing).toEqual({
      chunkBytes: 4,
      pauseMs: 0,
      airBitsPerSec: DEFAULT_TX_AIR_BITS_PER_SEC,
      drainMs: drain,
      airMs: air,
      totalMs: air,
    })

    const gaps = stamps.slice(1).map((t, i) => t - stamps[i]!)
    expect(gaps.length).toBe(4)
    for (const gap of gaps) {
      expect(gap).toBeGreaterThanOrEqual(air)
      // A configured pause would have made each gap air + 10 ms.
      expect(gap).toBeLessThan(air + 30)
    }
    expect(total).toBeGreaterThanOrEqual(4 * air)
    expect(total).toBeLessThan(4 * (air + 30))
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

    // 2 bytes is 2 ms of serial drain and 13 ms of air, so the loop sleeps the air plus the pause — 73,
    // not the 62 the drain alone would give. The value reported is the value slept.
    expect(serial.txPacing).toEqual({
      chunkBytes: 2,
      pauseMs: 60,
      airBitsPerSec: DEFAULT_TX_AIR_BITS_PER_SEC,
      drainMs: 2,
      airMs: 13,
      totalMs: 73,
    })

    const started = Date.now()
    await serial.send(new Uint8Array(10))
    expect(chunks).toEqual([2, 2, 2, 2, 2])
    expect(Date.now() - started).toBeGreaterThanOrEqual(4 * 73)
  })
})
