import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { AppConfig, PortConfig } from '../types'
import { DEFAULT_RATFLECTOR_HOST } from './ratflector-list-store'
import {
  DEFAULT_FILE_BLOCK_SIZE,
  DEFAULT_PIPELINE_BLOCKS,
  clampBlocksize,
  clampPipelineBlocks,
} from '../engine/file'
import { DEFAULT_MAP_LAYER } from '../engine/tiles'
import {
  DEFAULT_FORCE_DELAY_SECONDS,
  DEFAULT_WARMUP_IDLE_SECONDS,
  DEFAULT_WARMUP_LENGTH_BYTES,
  clampForceDelay,
  clampWarmupIdleSeconds,
  clampWarmupLength,
} from '../engine/transmit-gate'
import {
  DEFAULT_TX_CHUNK_BYTES,
  DEFAULT_TX_CHUNK_PAUSE_MS,
  DEFAULT_TX_AIR_BITS_PER_SEC,
  clampTxAirBitsPerSec,
  clampTxChunkBytes,
  clampTxChunkPauseMs,
} from '../engine/tx-pacing'

interface ConfigState {
  config: AppConfig
  updateConfig: (partial: Partial<AppConfig>) => void
  updatePort: (index: number, port: Partial<AppConfig['ports'][0]>) => void
  addPort: (port: AppConfig['ports'][0]) => void
  removePort: (index: number) => void
  resetConfig: () => void
}

const CURRENT_VERSION = 7

const DEFAULT_CONFIG: AppConfig = {
  myCallsign: '',
  myName: '',
  signOnMessage: '',
  signOffMessage: '',
  pingInfo: '',
  showUtc: false,
  ports: [
    {
      enabled: true,
      type: 'serial',
      settings: '9600',
      sniff: false,
      raw: false,
      name: 'Radio',
      serial: {
        baudRate: 9600,
        dataBits: 8,
        stopBits: 1,
        parity: 'none',
        flowControl: 'xon/xoff',
        chunkBytes: DEFAULT_TX_CHUNK_BYTES,
        chunkPauseMs: DEFAULT_TX_CHUNK_PAUSE_MS,
        airBitsPerSec: DEFAULT_TX_AIR_BITS_PER_SEC,
        ixany: true,
      },
    },
    {
      enabled: true,
      type: 'ratflector',
      settings: '',
      sniff: false,
      raw: false,
      name: 'RAT',
      ratflector: {
        host: DEFAULT_RATFLECTOR_HOST,
        port: 9000,
        callsign: '',
        password: '',
      },
    },
  ],
  mapCenter: [41.9, 12.5],
  mapZoom: 8,
  mapLayer: DEFAULT_MAP_LAYER,
  myPosition: undefined,
  autoConnect: false,
  allowRemoteFileTransfers: true,
  remoteDeletePassword: '',
  remoteDeleteAllowList: '',
  fileTransferPath: '',
  // The reference's configured defaults (config_defaults.py: 512 / 4). Block size is a wire
  // parameter both ends must share — it is not negotiated on the link.
  blockSizeBytes: DEFAULT_FILE_BLOCK_SIZE,
  pipelineBlocks: DEFAULT_PIPELINE_BLOCKS,
  forceDelaySeconds: DEFAULT_FORCE_DELAY_SECONDS,
  warmupIdleSeconds: DEFAULT_WARMUP_IDLE_SECONDS,
  warmupLengthBytes: DEFAULT_WARMUP_LENGTH_BYTES,
}

// Exported so the audit test can assert what the migration does. Two things happen here:
//
// - `units` is dropped. It was the only field with no consumer, and the reference uses it only for
//   GPS distances, which nothing here displays. A stored config from before v6 still carries it, so
//   without this the value would come back as a field that changes nothing.
// - The per-port flags and the engine defaults are filled in for a stored config that predates them,
//   rather than left undefined, because the gates read them on every byte. Version 7 adds the write-
//   loop pacing and IXANY, which older installs never stored.
export function migrateConfig(persisted: unknown): { config: AppConfig } {
  const stored = (persisted as { config?: Partial<AppConfig> })?.config
  const merged: Record<string, unknown> = { ...DEFAULT_CONFIG, ...stored }
  delete merged.units

  merged.blockSizeBytes = clampBlocksize(Number(merged.blockSizeBytes))
  merged.pipelineBlocks = clampPipelineBlocks(Number(merged.pipelineBlocks))
  merged.forceDelaySeconds = clampForceDelay(Number(merged.forceDelaySeconds))
  merged.warmupIdleSeconds = clampWarmupIdleSeconds(Number(merged.warmupIdleSeconds))
  merged.warmupLengthBytes = clampWarmupLength(Number(merged.warmupLengthBytes))
  merged.ports = ((stored?.ports as PortConfig[]) ?? DEFAULT_CONFIG.ports).map((p) => ({
    ...p,
    sniff: p.sniff ?? false,
    raw: p.raw ?? false,
    serial: p.serial
      ? {
        ...p.serial,
        flowControl: p.serial.flowControl ?? 'xon/xoff',
        // The same clamps the panel clamps through, so a stored value outside the range reads on
        // screen as the value the write loop will actually use. An older install that never stored
        // the air rate gets the default rather than NaN, which would make the wait 0.
        chunkBytes: clampTxChunkBytes(Number(p.serial.chunkBytes)),
        chunkPauseMs: clampTxChunkPauseMs(Number(p.serial.chunkPauseMs)),
        airBitsPerSec: clampTxAirBitsPerSec(Number(p.serial.airBitsPerSec)),
        ixany: p.serial.ixany ?? true,
      }
      : p.serial,
  }))

  // Through `unknown`: `merged` is the shape a v5 or older install stored, which is AppConfig plus
  // whatever extra keys it had. Asserting it as AppConfig directly would be the same mistake the
  // migration exists to prevent.
  return { config: merged as unknown as AppConfig }
}

export const useConfigStore = create<ConfigState>()(
  persist(
    (set) => ({
      config: DEFAULT_CONFIG,
      updateConfig: (partial) =>
        set((state) => ({ config: { ...state.config, ...partial } })),
      updatePort: (index, port) =>
        set((state) => {
          const ports = [...state.config.ports]
          const existing = ports[index]!
          ports[index] = { ...existing, ...port, enabled: port.enabled ?? existing.enabled, type: port.type ?? existing.type }
          return { config: { ...state.config, ports } }
        }),
      addPort: (port) =>
        set((state) => ({
          config: { ...state.config, ports: [...state.config.ports, port] },
        })),
      removePort: (index) =>
        set((state) => ({
          config: {
            ...state.config,
            ports: state.config.ports.filter((_, i) => i !== index),
          },
        })),
      resetConfig: () => set({ config: DEFAULT_CONFIG }),
    }),
    {
      name: 'drats-config',
      version: CURRENT_VERSION,
      // The persisted shape is the store state, so the migration has to hand back `{ config }`.
      migrate: (persisted) => migrateConfig(persisted),
    },
  ),
)
