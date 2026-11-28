import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { RatflectorConnection } from './ratflector'

// Test-only WebSocket: the class only needs the event handlers and the readyState
// constants, so the whole handshake can be driven from the test.
class FakeSocket {
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3

  static created: FakeSocket[] = []

  url: string
  binaryType = ''
  readyState = FakeSocket.OPEN
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null
  onerror: (() => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeSocket.created.push(this)
  }

  send(data: unknown): void {
    this.sent.push(String(data))
  }

  close(): void {
    this.readyState = FakeSocket.CLOSED
    this.onclose?.({ code: 1006, reason: '', wasClean: false })
  }

  open(): void {
    this.onopen?.()
  }

  deliverText(text: string): void {
    this.onmessage?.({ data: text })
  }

  deliverBinary(text: string): void {
    this.onmessage?.({ data: new TextEncoder().encode(text).buffer })
  }

  closed(code = 1006, reason = ''): void {
    this.readyState = FakeSocket.CLOSED
    this.onclose?.({ code, reason, wasClean: false })
  }

  errored(): void {
    this.onerror?.()
  }
}

function newConnection(): { conn: RatflectorConnection; statuses: Array<[string, string]> } {
  const statuses: Array<[string, string]> = []
  const conn = new RatflectorConnection()
  conn.setOnStatus((status, message) => statuses.push([status, message]))
  return { conn, statuses }
}

function setProtocol(protocol: string): void {
  // The class reads globalThis.location, which a Node test process does not have.
  Object.defineProperty(globalThis, 'location', { value: { protocol }, configurable: true })
}

describe('RatflectorConnection', () => {
  const originalWebSocket = globalThis.WebSocket

  beforeEach(() => {
    FakeSocket.created = []
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
  })

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket
  })

  it('refuses an insecure bridge on an HTTPS page before connecting', async () => {
    setProtocol('https:')
    const { conn, statuses } = newConnection()

    await expect(conn.connect('sewx.ratflector.com', 9000, 'IZ2LXI', 'pw', 'ws://localhost:9001')).rejects.toThrow(
      /Insecure WebSocket blocked/,
    )
    expect(FakeSocket.created).toHaveLength(0)
    expect(statuses[0]?.[0]).toBe('error')
    expect(statuses[0]?.[1]).toContain('wss://')
  })

  it('connects when a welcome says no auth is required', async () => {
    setProtocol('http:')
    const { conn, statuses } = newConnection()
    const promise = conn.connect('sewx.ratflector.com', 9000, 'IZ2LXI', 'pw', 'ws://localhost:9001')

    const ws = FakeSocket.created[0]!
    ws.open()
    ws.deliverBinary('100 Authentication not required')

    await promise
    expect(ws.url).toContain('?host=sewx.ratflector.com&port=9000')
    expect(conn.isConnected).toBe(true)
    expect(statuses.at(-1)?.[0]).toBe('connected')
  })

  it('runs the USER/PASS exchange when the welcome asks for auth', async () => {
    setProtocol('http:')
    const { conn } = newConnection()
    const promise = conn.connect('IZ2LXI', 9000, 'IZ2LXI', 'secret', 'ws://localhost:9001')
    const ws = FakeSocket.created[0]!

    ws.open()
    ws.deliverText('101 User required')
    await new Promise((r) => setTimeout(r, 0))
    expect(ws.sent).toContain('USER IZ2LXI\r\n')

    ws.deliverText('102 Password required')
    await new Promise((r) => setTimeout(r, 0))
    expect(ws.sent).toContain('PASS secret\r\n')

    ws.deliverText('200 OK')
    await promise
    expect(conn.isConnected).toBe(true)
  })

  it('reports the target failing when the bridge sends an ERROR frame', async () => {
    setProtocol('http:')
    const { conn, statuses } = newConnection()
    const promise = conn.connect('gwinnettares.ratflector.com', 9000, 'IZ2LXI', '', 'ws://localhost:9001')
    const ws = FakeSocket.created[0]!

    ws.open()
    ws.deliverText('ERROR: Cannot connect to gwinnettares.ratflector.com:9000 - timed out')

    await expect(promise).rejects.toThrow(/Bridge reached, but .* failed/)
    expect(statuses[0]?.[0]).toBe('connecting')
    expect(statuses.at(-1)?.[0]).toBe('error')
    // The bridge is up; only the target is not. Nothing here should read as "connected".
    expect(statuses.some(([s]) => s === 'connected')).toBe(false)
    expect(conn.isConnected).toBe(false)
  })

  it('rejects a close that happens before authentication', async () => {
    setProtocol('http:')
    const { conn, statuses } = newConnection()
    const promise = conn.connect('sewx.ratflector.com', 9000, 'IZ2LXI', '', 'ws://localhost:9001')
    const ws = FakeSocket.created[0]!

    ws.open()
    ws.closed(1006, 'tcp closed')

    await expect(promise).rejects.toThrow(/Bridge closed before authentication/)
    expect(statuses.at(-1)?.[0]).toBe('error')
  })

  it('reports a plain close after a successful auth as a disconnect, not an error', async () => {
    setProtocol('http:')
    const { conn, statuses } = newConnection()
    const promise = conn.connect('sewx.ratflector.com', 9000, 'IZ2LXI', '', 'ws://localhost:9001')
    const ws = FakeSocket.created[0]!

    ws.open()
    ws.deliverText('100 Authentication not required')
    await promise

    ws.closed(1000, 'bye')
    expect(statuses.at(-1)?.[0]).toBe('disconnected')
  })

  it('does not claim success when the auth wait ends on an already closed socket', async () => {
    setProtocol('http:')
    vi.useFakeTimers()
    try {
      const { conn, statuses } = newConnection()
      const promise = conn.connect('sewx.ratflector.com', 9000, 'IZ2LXI', '', 'ws://localhost:9001')
      const ws = FakeSocket.created[0]!

      ws.open()
      // The bridge answers (so no onerror) but the target never sends a welcome,
      // and the proxy closes: the socket is closed while the auth wait is pending.
      ws.readyState = FakeSocket.CLOSED
      vi.advanceTimersByTime(10_000)

      await expect(promise).rejects.toThrow(/already closed/)
      expect(statuses.at(-1)?.[0]).toBe('error')
      expect(conn.isConnected).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
