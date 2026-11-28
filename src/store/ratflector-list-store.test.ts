import { describe, it, expect, afterEach } from 'vitest'
import {
  parseYamlServers,
  BUILTIN_SERVERS,
  DEFAULT_RATFLECTOR_HOST,
  VERIFIED_AT,
  useRatflectorListStore,
} from './ratflector-list-store'

const YAML = `---
ratflectors:
  - name: sewx
    description: 'Southeastern Weather Net'
    hostname: sewx.ratflector.com
    port: 9000
    active: true
  - name: brandnew
    description: 'Not probed'
    hostname: new.ratflector.com
    port: 9000
    active: true
  - name: gone
    description: 'Decommissioned'
    hostname: gone.ratflector.com
    port: 9000
    active: false
`

describe('ratflector list store', () => {
  afterEach(() => {
    useRatflectorListStore.setState({ servers: BUILTIN_SERVERS, loading: false, error: null, source: 'builtin' })
  })

  it('parses the upstream list and carries the probe results over', () => {
    const servers = parseYamlServers(YAML)
    expect(servers.map((s) => s.name)).toEqual(['sewx', 'brandnew'])

    const probed = servers.find((s) => s.name === 'sewx')
    expect(probed?.reachable).toBe(true)
    expect(probed?.verifiedAt).toBe(VERIFIED_AT)

    // An entry added after the probe is not assumed working.
    const fresh = servers.find((s) => s.name === 'brandnew')
    expect(fresh?.reachable).toBeUndefined()
  })

  it('keeps a built-in list so the picker still works offline', () => {
    const state = useRatflectorListStore.getState()
    expect(state.source).toBe('builtin')
    expect(state.servers.length).toBeGreaterThan(0)
    expect(state.servers.some((s) => s.hostname === DEFAULT_RATFLECTOR_HOST && s.reachable === true)).toBe(true)
  })

  it('reports a failed fetch instead of leaving the picker empty', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = () => Promise.reject(new Error('no internet')) as Promise<Response>
    try {
      await useRatflectorListStore.getState().fetchServers()
      const state = useRatflectorListStore.getState()
      expect(state.error).toContain('no internet')
      expect(state.source).toBe('builtin')
      expect(state.servers.length).toBeGreaterThan(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
