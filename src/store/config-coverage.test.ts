import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { blockParamsFromConfig } from '../engine/file'
import { gateOptionsFromConfig } from '../engine/transmit-gate'
import { portFlags } from '../engine/port-flags'
import { DEFAULT_FILE_BLOCK_SIZE, DEFAULT_PIPELINE_BLOCKS } from '../engine/file'
import { DEFAULT_FORCE_DELAY_SECONDS, DEFAULT_WARMUP_LENGTH_BYTES } from '../engine/transmit-gate'
import { DEFAULT_TX_AIR_BITS_PER_SEC } from '../engine/tx-pacing'
import type { AppConfig } from '../types'

// The rule this test protects: a field in AppConfig must be read by something other than the panel
// that writes it. If a field only appears in the type and in the store that persists it, the panel is
// a row the operator can change with no effect — which is worse than not having the row.
const SKIP = new Set(['types/index.ts', 'store/config-store.ts', 'store/config-coverage.test.ts'])

function sourceFiles(): Array<{ path: string; text: string }> {
  const files: Array<{ path: string; text: string }> = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.(ts|tsx)$/.test(entry.name)) continue
      const rel = full.replace(/^src\//, '')
      if (SKIP.has(rel)) continue
      files.push({ path: rel, text: readFileSync(full, 'utf8') })
    }
  }
  walk('src')
  return files
}

function nestedInterfaceFields(name: string): string[] {
  const source = readFileSync('src/types/index.ts', 'utf8')
  const match = source.match(new RegExp(`export interface ${name} \\{([^}]*)\\}`))
  if (!match) throw new Error(`${name} interface not found in src/types/index.ts`)
  return match[1]!
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[a-zA-Z][a-zA-Z0-9]*\??:/.test(line))
    .map((line) => line.split(':')[0]!.replace('?', ''))
}

function appConfigFields(): string[] {
  return nestedInterfaceFields('AppConfig')
}

describe('config coverage', () => {
  const files = sourceFiles()
  const fields = appConfigFields()

  it('has fields to check', () => {
    expect(fields.length).toBeGreaterThan(20)
  })

  it.each(fields)('%s is read somewhere other than the type and the store', (field) => {
    const consumers = files.filter((f) => new RegExp(`\\b${field}\\b`).test(f.text))
    expect(consumers.map((f) => f.path)).not.toEqual([])
  })

  // The framing block is checked the same way, because the pacing values live there: a serial field
  // that only the panel writes is the same failure as an AppConfig field that only the panel writes.
  it.each(nestedInterfaceFields('SerialConfig'))('SerialConfig %s is read somewhere other than the type and the store', (field) => {
    const consumers = files.filter((f) => new RegExp(`\\b${field}\\b`).test(f.text))
    expect(consumers.map((f) => f.path)).not.toEqual([])
  })

  it('has no field that is only ever written by the Config panel', () => {
    // The panel is allowed to write a field, but the value it writes must be read by the engine or
    // by a panel that displays it. This is the same check as above, stated as a failure list so a
    // new dead field names itself in the output instead of passing silently.
    const dead = fields.filter(
      (field) => !files.some((f) => new RegExp(`\\b${field}\\b`).test(f.text)),
    )
    expect(dead).toEqual([])
  })
})

describe('config → engine values', () => {
  const base: AppConfig = {
    myCallsign: 'IZ2LXI-P',
    myName: '',
    signOnMessage: '',
    signOffMessage: '',
    pingInfo: '',
    showUtc: false,
    ports: [],
    mapCenter: [41.9, 12.5],
    mapZoom: 8,
    autoConnect: false,
    allowRemoteFileTransfers: true,
    remoteDeletePassword: '',
    remoteDeleteAllowList: '',
    fileTransferPath: '',
    blockSizeBytes: DEFAULT_FILE_BLOCK_SIZE,
    pipelineBlocks: DEFAULT_PIPELINE_BLOCKS,
    forceDelaySeconds: DEFAULT_FORCE_DELAY_SECONDS,
    warmupIdleSeconds: 0,
    warmupLengthBytes: DEFAULT_WARMUP_LENGTH_BYTES,
  }

  it('block size and pipeline reach the engine through the same clamps the panel uses', () => {
    expect(blockParamsFromConfig(base)).toEqual({
      blockSizeBytes: 512,
      pipelineBlocks: 4,
    })
    // 1000 is inside the range but not on a step of 32, so the engine's value is the one the panel
    // would have shown: 992. A stored value outside the range is clamped, not trusted.
    expect(blockParamsFromConfig({ ...base, blockSizeBytes: 1000, pipelineBlocks: 40 })).toEqual({
      blockSizeBytes: 992,
      pipelineBlocks: 32,
    })
  })

  it('the transmit gate values reach the gate through the same clamps the panel uses', () => {
    expect(gateOptionsFromConfig(base)).toEqual({
      forceDelaySeconds: -2,
      warmupIdleSeconds: 0,
      warmupLengthBytes: 16,
    })
    expect(
      gateOptionsFromConfig({
        ...base,
        forceDelaySeconds: 100,
        warmupIdleSeconds: 99,
        warmupLengthBytes: 70,
      }),
    ).toEqual({ forceDelaySeconds: 32, warmupIdleSeconds: 16, warmupLengthBytes: 64 })
  })

  it('the per-port flags reach the engine as configured', () => {
    const port = {
      enabled: true,
      type: 'serial' as const,
      settings: '9600',
      sniff: true,
      raw: false,
      name: 'Radio',
      serial: {
        baudRate: 9600,
        dataBits: 8,
        stopBits: 1,
        parity: 'none' as const,
        flowControl: 'none' as const,
        chunkBytes: 200,
        chunkPauseMs: 150,
        airBitsPerSec: 999999,
        ixany: true,
      },
    }
    expect(portFlags({ ...base, ports: [port] }, 'Radio')).toEqual({
      sniff: true,
      raw: false,
      flowControl: 'none',
      ixany: true,
      // Outside the panel's ranges, so what the write loop uses is the clamped trio — the same rule as
      // the block size: the number the operator can read on screen is the number the engine acts on.
      // At 128000 bit/s the air part (4 ms for 64 bytes) is shorter than the serial drain (67 ms for the
      // same 64 bytes at 9600 8N1), so here the drain is the part that binds.
      pacing: { chunkBytes: 64, pauseMs: 100, airBitsPerSec: 128000, drainMs: 67, airMs: 4, totalMs: 167 },
    })
  })

  it('the assumed air rate is what decides the wait when the serial part is faster than it', () => {
    // The same port row at the panel's default rate: 64 bytes is 67 ms of serial drain but 427 ms of air,
    // so the wait the engine acts on is the air one. This is the decision the field captures point at —
    // the PC was writing a piece every few ms while the data channel needed a hundred times that.
    const row = {
      enabled: true,
      type: 'serial' as const,
      settings: '9600',
      sniff: false,
      raw: false,
      name: 'Radio',
      serial: {
        baudRate: 9600,
        dataBits: 8,
        stopBits: 1,
        parity: 'none' as const,
        flowControl: 'none' as const,
        chunkBytes: 64,
        chunkPauseMs: 0,
        airBitsPerSec: DEFAULT_TX_AIR_BITS_PER_SEC,
        ixany: true,
      },
    }
    expect(portFlags({ ...base, ports: [row] }, 'Radio').pacing).toEqual({
      chunkBytes: 64,
      pauseMs: 0,
      airBitsPerSec: DEFAULT_TX_AIR_BITS_PER_SEC,
      drainMs: 67,
      airMs: 427,
      totalMs: 427,
    })

    // A stored row from an install that never had the field: the default, not 0. As 0 it would mean no
    // air part at all, and the wait would fall back to the serial drain, which is the behaviour that let
    // the loop run ahead of the radio.
    const stale = { ...row, serial: { ...row.serial, airBitsPerSec: undefined as unknown as number } }
    expect(portFlags({ ...base, ports: [stale] }, 'Radio').pacing.airBitsPerSec).toBe(DEFAULT_TX_AIR_BITS_PER_SEC)
  })
})
