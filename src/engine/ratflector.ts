import { ENCODED_HEADER, ENCODED_TRAILER, decodeAttempt, encodeFrame } from './ddt2'
import type { DecodeFailure } from './decode-failure'
import type { DDT2Frame } from '../types'

export type RatflectorStatus = 'disconnected' | 'connecting' | 'connected' | 'error'

const AUTH_TIMEOUT = 10000
const DEFAULT_BRIDGE = 'ws://localhost:9001'

export class RatflectorConnection {
  private ws: WebSocket | null = null
  private bridge = DEFAULT_BRIDGE
  private target = ''
  private buffer = new Uint8Array(0)
  private onFrame: ((frame: DDT2Frame) => void) | null = null
  private onStatus: ((status: RatflectorStatus, message: string) => void) | null = null
  private onDecodeError: ((rawFrame: Uint8Array, failure: DecodeFailure) => void) | null = null
  private authenticated = false
  private errored = false
  private authQueue: Array<{ code: number; message: string }> = []
  private authResolve: ((value: { code: number; message: string } | null) => void) | null = null
  private authTimer: ReturnType<typeof setTimeout> | null = null
  private connectReject: ((err: Error) => void) | null = null

  setOnFrame(cb: (frame: DDT2Frame) => void): void {
    this.onFrame = cb
  }

  setOnStatus(cb: (status: RatflectorStatus, message: string) => void): void {
    this.onStatus = cb
  }

  setOnDecodeError(cb: (rawFrame: Uint8Array, failure: DecodeFailure) => void): void {
    this.onDecodeError = cb
  }

  private pageIsSecurePage(): boolean {
    const loc = (globalThis as { location?: { protocol?: string } }).location
    return loc?.protocol === 'https:'
  }

  // Single place for "this attempt failed": reports the status once and settles
  // the pending connect() promise, so a failure can never be reported as success.
  private fail(message: string): void {
    if (!this.errored) {
      this.errored = true
      this.onStatus?.('error', message)
    }
    const reject = this.connectReject
    this.connectReject = null
    if (reject) reject(new Error(message))
  }

  // Frames the bridge/reflector send during the handshake are auth codes, and the
  // bridge reports a TCP failure as plain text. Both can arrive as a text frame or
  // as binary payload, so decode and match in one place.
  private handleAuthText(text: string): boolean {
    const match = text.match(/^(\d{3})\s+(.*)/)
    if (match) {
      const item = { code: parseInt(match[1]!, 10), message: (match[2] ?? '').trim() }
      console.log(`[ratflector] auth code=${item.code} msg=${item.message}`)
      if (this.authResolve) {
        this.authResolve(item)
        this.authResolve = null
      } else {
        this.authQueue.push(item)
      }
      return true
    }

    if (/^ERROR:/i.test(text)) {
      console.log(`[ratflector] bridge error: ${text}`)
      this.fail(`Bridge reached, but ${this.target} failed: ${text.trim()}`)
      this.ws?.close()
      return true
    }

    return false
  }

  async connect(host: string, port: number, callsign: string, password: string, bridgeUrl?: string): Promise<void> {
    this.authenticated = false
    this.errored = false
    this.authQueue = []
    this.authResolve = null
    this.connectReject = null
    if (this.authTimer) clearTimeout(this.authTimer)
    this.authTimer = null

    this.bridge = bridgeUrl || DEFAULT_BRIDGE
    this.target = `${host}:${port}`
    const url = `${this.bridge.replace(/\/+$/, '')}/?host=${encodeURIComponent(host)}&port=${port}`

    // A page served over HTTPS cannot open an insecure WebSocket: the browser
    // blocks it before anything reaches the bridge, so "bridge not reachable"
    // would be a wrong diagnosis. Fail with the actual reason instead.
    if (this.pageIsSecurePage() && this.bridge.startsWith('ws://')) {
      const message = `Insecure WebSocket blocked: this page is served over HTTPS, so the browser refuses ${this.bridge}. The bridge must be reachable over wss://`
      this.onStatus?.('error', message)
      throw new Error(message)
    }

    this.onStatus?.('connecting', `Connecting to ${this.target} via ${this.bridge}...`)

    return new Promise((resolve, reject) => {
      this.connectReject = reject
      try {
        this.ws = new WebSocket(url)
      } catch {
        this.fail('Failed to create WebSocket to bridge')
        return
      }

      this.ws.binaryType = 'arraybuffer'

      this.ws.onopen = async () => {
        try {
          await this.doAuth(callsign, password)
          // The attempt may already have been settled by a bridge error frame or a
          // close while auth was waiting; do not report success on top of that.
          if (this.errored) return
          this.connectReject = null
          resolve()
        } catch (err) {
          // Report before closing: closing fires onclose, and if that were first the
          // user would see "bridge closed" instead of the reason that actually failed.
          this.fail(err instanceof Error ? err.message : String(err))
          this.ws?.close()
        }
      }

      this.ws.onmessage = (event) => {
        const data = event.data
        if (typeof data === 'string') {
          console.log(`[ratflector] onmessage text: ${data.slice(0, 60)}`)
          if (!this.authenticated) this.handleAuthText(data)
          return
        }
        console.log(`[ratflector] onmessage type=ArrayBuffer(${data.byteLength})`)
        if (!this.authenticated && this.handleAuthText(new TextDecoder().decode(data))) return
        this.buffer = concat(this.buffer, new Uint8Array(data))
        this.parseFrames()
      }

      this.ws.onclose = (ev) => {
        console.log(`[ratflector] onclose code=${ev.code} reason=${ev.reason} wasClean=${ev.wasClean}`)
        this.authenticated = false
        if (this.connectReject) {
          // Closed before the handshake/auth completed: the bridge can be running
          // while the target it proxies is not, so report what actually happened
          // instead of guessing that the bridge is down.
          this.fail(`Bridge closed before authentication (code ${ev.code}${ev.reason ? ` ${ev.reason}` : ''})`)
          return
        }
        if (!this.errored) {
          this.onStatus?.('disconnected', `Connection closed (${ev.reason || 'remote'})`)
        }
      }

      this.ws.onerror = () => {
        console.log('[ratflector] onerror')
        // The browser never says why a WebSocket failed (no status, no TCP error),
        // so this can only be a candidate cause, not a diagnosis.
        this.fail(
          this.pageIsSecurePage()
            ? `WebSocket to ${this.bridge} failed — the page is HTTPS, so an insecure ws:// bridge is blocked`
            : `WebSocket to ${this.bridge} failed — nothing answering on that bridge (or the browser blocked it)`,
        )
      }
    })
  }

  disconnect(): void {
    this.ws?.close()
    this.ws = null
    this.buffer = new Uint8Array(0)
    this.authenticated = false
    this.authQueue = []
    this.authResolve = null
    this.connectReject = null
    if (this.authTimer) clearTimeout(this.authTimer)
    this.authTimer = null
    this.onStatus?.('disconnected', 'Disconnected')
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.authenticated
  }

  async sendFrame(frame: DDT2Frame): Promise<void> {
    if (!this.isConnected) throw new Error('Not connected to ratflector')
    const wireData = await encodeFrame(frame)
    this.ws!.send(wireData.buffer as ArrayBuffer)
  }

  private waitForAuthLine(): Promise<{ code: number; message: string } | null> {
    if (this.authQueue.length > 0) {
      return Promise.resolve(this.authQueue.shift()!)
    }
    return new Promise((resolve) => {
      this.authResolve = resolve
      this.authTimer = setTimeout(() => {
        this.authTimer = null
        this.authResolve = null
        resolve(null)
      }, AUTH_TIMEOUT)
    })
  }

  private async doAuth(callsign: string, password: string): Promise<void> {
    console.log('[ratflector] doAuth waiting for welcome...')
    const welcome = await this.waitForAuthLine()

    if (!welcome) {
      // An ERROR frame or a close may already have settled this attempt; a silent
      // socket is not a connected link either way, so never claim success here.
      if (this.errored) return
      if (this.ws?.readyState === WebSocket.CLOSED || this.ws?.readyState === WebSocket.CLOSING) {
        throw new Error(`No welcome from ${this.bridge} and the socket is already closed — the bridge answered but ${this.target} did not`)
      }
      console.log('[ratflector] no welcome (timeout) - assuming connected')
      this.authenticated = true
      this.onStatus?.('connected', 'Connected (no auth)')
      return
    }

    console.log(`[ratflector] welcome code=${welcome.code} msg=${welcome.message}`)

    if (welcome.code === 100) {
      console.log('[ratflector] auth not required')
      this.authenticated = true
      this.onStatus?.('connected', 'Connected (no auth required)')
      return
    }

    if (welcome.code !== 101) {
      throw new Error(`Unexpected welcome code: ${welcome.code}`)
    }

    this.ws?.send(`USER ${callsign}\r\n`)
    const userResp = await this.waitForAuthLine()
    if (this.errored) return
    if (!userResp) {
      this.authenticated = true
      this.onStatus?.('connected', `Connected as ${callsign} (legacy)`)
      return
    }

    if (userResp.code === 200) {
      this.authenticated = true
      this.onStatus?.('connected', `Connected as ${callsign}`)
      return
    }

    if (userResp.code !== 102) {
      throw new Error(`Auth failed: code ${userResp.code} ${userResp.message}`)
    }

    this.ws?.send(`PASS ${password}\r\n`)
    const passResp = await this.waitForAuthLine()
    if (this.errored) return
    if (!passResp || passResp.code !== 200) {
      throw new Error(`Authentication failed: ${passResp?.message ?? 'no response'}`)
    }

    this.authenticated = true
    this.onStatus?.('connected', `Connected as ${callsign}`)
  }

  private parseFrames(): void {
    while (true) {
      const sobIdx = findSequence(this.buffer, ENCODED_HEADER)
      if (sobIdx === -1) break

      const eobIdx = findSequence(this.buffer, ENCODED_TRAILER, sobIdx + ENCODED_HEADER.length)
      if (eobIdx === -1) break

      const frameEnd = eobIdx + ENCODED_TRAILER.length
      const frameData = this.buffer.slice(sobIdx, frameEnd)
      this.buffer = this.buffer.slice(frameEnd)

      decodeAttempt(frameData).then((attempt) => {
        if (attempt.frame) {
          this.onFrame?.(attempt.frame)
        } else {
          this.onDecodeError?.(frameData, attempt.failure!)
        }
      })
    }
  }
}

function concat(a: Uint8Array<ArrayBuffer>, b: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(a.length + b.length)
  result.set(a, 0)
  result.set(b, a.length)
  return result
}

function findSequence(haystack: Uint8Array, needle: Uint8Array, start = 0): number {
  if (needle.length === 0) return start
  for (let i = start; i <= haystack.length - needle.length; i++) {
    let match = true
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        match = false
        break
      }
    }
    if (match) return i
  }
  return -1
}
