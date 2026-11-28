import { create } from 'zustand'

export interface RatflectorServer {
  name: string
  description: string
  hostname: string
  port: number
  active: boolean
  /** ISO date of the last real TCP probe of this entry. */
  verifiedAt?: string
  /** Result of that probe. A point-in-time fact, not a promise it answers now. */
  reachable?: boolean
}

interface RatflectorListState {
  servers: RatflectorServer[]
  loading: boolean
  error: string | null
  /** Where the current list came from: the remote YAML or the built-in fallback. */
  source: 'remote' | 'builtin'
  fetchServers: () => Promise<void>
}

const YAML_URLS = [
  'https://raw.githubusercontent.com/ham-radio-software/ratflectors/main/ratflectors.yml',
  'https://cdn.jsdelivr.net/gh/ham-radio-software/ratflectors/ratflectors.yml',
]

export const VERIFIED_AT = '2026-11-28'

// Offline fallback for the picker: the app is meant to keep working without
// internet, so the list cannot depend on a fetch. Entries are the upstream YAML
// (last commit 2023-06-20) annotated with a TCP probe of 2026-11-28 — 4 of the
// 7 answered on port 9000 with "100 Authentication not required", 2 timed out
// and ae5he no longer resolves. `ref.d-rats.com`, the historical world-wide
// ratflector, does not resolve either, so it is not offered here.
export const DEFAULT_RATFLECTOR_HOST = 'sewx.ratflector.com'

export const BUILTIN_SERVERS: RatflectorServer[] = [
  { name: 'sewx', description: 'Southeastern Weather Net', hostname: DEFAULT_RATFLECTOR_HOST, port: 9000, active: true, verifiedAt: VERIFIED_AT, reachable: true },
  { name: 'gaares', description: 'Georgia ARES', hostname: 'gaares.ratflector.com', port: 9000, active: true, verifiedAt: VERIFIED_AT, reachable: true },
  { name: 'pldares', description: 'Paulding County ARES West Metro Atlanta', hostname: 'pldares.ratflector.com', port: 9000, active: true, verifiedAt: VERIFIED_AT, reachable: true },
  { name: 'StTammany', description: 'St Tammany Louisiana', hostname: 'sttammany.ratflector.com', port: 9000, active: true, verifiedAt: VERIFIED_AT, reachable: true },
  { name: 'gwinnettares', description: 'Gwinnett County ARES NE Metro Atlanta', hostname: 'gwinnettares.ratflector.com', port: 9000, active: true, verifiedAt: VERIFIED_AT, reachable: false },
  { name: 'k3pdr', description: 'Philadelphia Digital Radio Association', hostname: 'k3pdr.dstargateway.org', port: 9000, active: true, verifiedAt: VERIFIED_AT, reachable: false },
  { name: 'ae5he', description: 'El Paso, Texas', hostname: 'ae5he.ham-radio-op.net', port: 9000, active: true, verifiedAt: VERIFIED_AT, reachable: false },
]

function stripQuotes(s: string): string {
  if (s.length >= 2 && ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"')))) {
    return s.slice(1, -1)
  }
  return s
}

export function parseYamlServers(text: string): RatflectorServer[] {
  const servers: RatflectorServer[] = []
  const lines = text.split('\n')
  let inList = false
  let current: Partial<RatflectorServer> | null = null

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    if (line.startsWith('ratflectors:')) {
      inList = true
      continue
    }
    if (!inList) continue

    if (line.startsWith('  - ')) {
      if (current && current.name) {
        servers.push(current as RatflectorServer)
      }
      current = {}
      const kv = line.substring(4).trim()
      const colonIdx = kv.indexOf(':')
      if (colonIdx > 0) {
        const key = kv.substring(0, colonIdx).trim()
        let val: string | boolean = stripQuotes(kv.substring(colonIdx + 1).trim())
        if (val === 'true') val = true
        else if (val === 'false') val = false
        if (key === 'name') current.name = val as string
        else if (key === 'description') current.description = val as string
        else if (key === 'hostname') current.hostname = val as string
        else if (key === 'port') current.port = Number(val)
        else if (key === 'active') current.active = val as boolean
      }
      continue
    }

    if (current && line.startsWith('    ')) {
      const colonIdx = line.indexOf(':')
      if (colonIdx > 0) {
        const key = line.substring(4, colonIdx).trim()
        let val: string | boolean = stripQuotes(line.substring(colonIdx + 1).trim())
        if (val === 'true') val = true
        else if (val === 'false') val = false
        if (key === 'name') current.name = val as string
        else if (key === 'description') current.description = val as string
        else if (key === 'hostname') current.hostname = val as string
        else if (key === 'port') current.port = Number(val)
        else if (key === 'active') current.active = val as boolean
      }
    }
  }

  if (current && current.name) {
    servers.push(current as RatflectorServer)
  }

  // Carry the probe results over to whatever the upstream list contains, so a
  // newly added entry still shows as unverified rather than assumed working.
  const byHost = new Map(BUILTIN_SERVERS.map((s) => [s.hostname, s]))
  return servers
    .filter((s) => s.active !== false)
    .map((s) => {
      const probe = byHost.get(s.hostname)
      return probe ? { ...s, verifiedAt: probe.verifiedAt, reachable: probe.reachable } : s
    })
}

async function fetchWithFallback(urls: string[]): Promise<string> {
  let lastErr: Error | null = null
  for (const url of urls) {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(8000) })
      if (!resp.ok) throw new Error(`HTTP ${resp.status} from ${url}`)
      return await resp.text()
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error('Unknown error')
    }
  }
  throw lastErr ?? new Error('All URLs failed')
}

export const useRatflectorListStore = create<RatflectorListState>()((set, get) => ({
  servers: BUILTIN_SERVERS,
  loading: false,
  error: null,
  source: 'builtin',
  fetchServers: async () => {
    set({ loading: true, error: null })
    try {
      const text = await fetchWithFallback(YAML_URLS)
      const servers = parseYamlServers(text)
      set({ servers, loading: false, source: 'remote' })
    } catch (err) {
      // Keep the built-in list usable instead of leaving the picker empty.
      const msg = `${err instanceof Error ? err.message : 'Failed to fetch'} — using the built-in list (probe ${VERIFIED_AT})`
      set({ servers: get().servers.length > 0 ? get().servers : BUILTIN_SERVERS, loading: false, error: msg, source: 'builtin' })
    }
  },
}))
