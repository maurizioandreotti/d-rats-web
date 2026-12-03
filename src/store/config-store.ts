import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { AppConfig } from '../types'
import { DEFAULT_RATFLECTOR_HOST } from './ratflector-list-store'
import { DEFAULT_FILE_BLOCK_SIZE, DEFAULT_PIPELINE_BLOCKS } from '../engine/file'
import { DEFAULT_MAP_LAYER } from '../engine/tiles'
import { DEFAULT_FORCE_DELAY_SECONDS, DEFAULT_WARMUP_IDLE_SECONDS, DEFAULT_WARMUP_LENGTH_BYTES } from '../engine/transmit-gate'

interface ConfigState {
  config: AppConfig
  updateConfig: (partial: Partial<AppConfig>) => void
  updatePort: (index: number, port: Partial<AppConfig['ports'][0]>) => void
  addPort: (port: AppConfig['ports'][0]) => void
  removePort: (index: number) => void
  resetConfig: () => void
}

const CURRENT_VERSION = 5

const DEFAULT_CONFIG: AppConfig = {
  myCallsign: '',
  myName: '',
  signOnMessage: '',
  signOffMessage: '',
  pingInfo: '',
  units: 'imperial',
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
      // The persisted shape is the store state, so the migration has to hand back
      // `{ config }` — returning the bare AppConfig would merge its fields next to
      // `config` instead of into it. A stored config from before v4 has no block size and one
      // from before v5 has no transmit-gate values; both are defaulted rather than left
      // undefined, because the gate reads them on every send and the two ends of a field link
      // have to agree on the block size.
      migrate: (persisted) => {
        const stored = (persisted as { config?: Partial<AppConfig> })?.config
        const config: AppConfig = {
          ...DEFAULT_CONFIG,
          ...stored,
          blockSizeBytes: stored?.blockSizeBytes ?? DEFAULT_FILE_BLOCK_SIZE,
          pipelineBlocks: stored?.pipelineBlocks ?? DEFAULT_PIPELINE_BLOCKS,
          forceDelaySeconds: stored?.forceDelaySeconds ?? DEFAULT_FORCE_DELAY_SECONDS,
          warmupIdleSeconds: stored?.warmupIdleSeconds ?? DEFAULT_WARMUP_IDLE_SECONDS,
          warmupLengthBytes: stored?.warmupLengthBytes ?? DEFAULT_WARMUP_LENGTH_BYTES,
        }
        return { ...(persisted as object), config }
      },
    },
  ),
)
