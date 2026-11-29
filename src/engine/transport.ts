import { RadioSerial } from './serial'
import { ENCODED_HEADER, ENCODED_TRAILER, decodeAttempt, encodeFrame } from './ddt2'
import type { DecodeFailure } from './decode-failure'
import type { DDT2Frame } from '../types'

export class Transport {
  private serial: RadioSerial
  private buffer = new Uint8Array(0)
  private onFrame: ((frame: DDT2Frame) => void) | null = null
  private onGpsString: ((text: string) => void) | null = null
  private onRawText: ((text: string) => void) | null = null
  private onDecodeError: ((rawFrame: Uint8Array, failure: DecodeFailure) => void) | null = null

  constructor(serial: RadioSerial) {
    this.serial = serial
    this.serial.addDataCallback((data) => this.onSerialData(data))
  }

  setOnFrame(cb: (frame: DDT2Frame) => void): void {
    this.onFrame = cb
  }

  // Fires when a complete [SOB]...[EOB] span was found but could not be
  // decoded. Without this, a failed decode was previously visible only in the
  // browser console — a file transfer or chat message that never arrives looked
  // identical to one that was silently dropped here. The failure carries the
  // reason (crc / truncated / inflate) and what the header claimed, which is how
  // a field log tells a damaged frame from a truncated one.
  setOnDecodeError(cb: (rawFrame: Uint8Array, failure: DecodeFailure) => void): void {
    this.onDecodeError = cb
  }

  setOnGpsString(cb: (text: string) => void): void {
    this.onGpsString = cb
  }

  setOnRawText(cb: (text: string) => void): void {
    this.onRawText = cb
  }

  async sendFrame(frame: DDT2Frame, compress = true): Promise<void> {
    const wireData = await encodeFrame(frame, compress)
    await this.serial.send(wireData)
  }

  private onSerialData(data: Uint8Array): void {
    this.buffer = concat(this.buffer, data)
    this.parseFrames()

    // parseFrames() only consumes *complete* [SOB]...[EOB] frames. If an
    // [SOB] is still sitting in the buffer waiting on its [EOB] — the rest
    // of the frame hasn't arrived yet — the buffer is binary frame data in
    // progress, not text. Matching it against GPS/raw-text patterns would
    // treat partial frame bytes (and any stray CR they contain) as a
    // message, corrupting the frame beyond recovery once the rest arrives.
    if (findSequence(this.buffer, ENCODED_HEADER) !== -1) return

    const gpsText = this.matchGps()
    if (gpsText) {
      this.onGpsString?.(gpsText)
    }

    const rawText = this.matchRawText()
    if (rawText) {
      this.onRawText?.(rawText)
    }
  }

  private parseFrames(): void {
    while (true) {
      const sobIdx = findSequence(this.buffer, ENCODED_HEADER)
      if (sobIdx === -1) break

      const eobIdx = findSequence(
        this.buffer,
        ENCODED_TRAILER,
        sobIdx + ENCODED_HEADER.length,
      )
      if (eobIdx === -1) break

      const frameEnd = eobIdx + ENCODED_TRAILER.length
      const frameData = this.buffer.slice(sobIdx, frameEnd)

      const remaining = this.buffer.slice(frameEnd)
      this.buffer = new Uint8Array(remaining)

      decodeAttempt(frameData).then((attempt) => {
        if (attempt.frame) {
          this.onFrame?.(attempt.frame)
        } else {
          console.warn('[Transport] decodeFrame returned null:', attempt.failure?.reason)
          this.onDecodeError?.(frameData, attempt.failure!)
        }
      })
    }
  }

  private matchGps(): string | null {
    const text = new TextDecoder().decode(this.buffer)

    const nmeaRegex = /((?:\$GP[^*]+\*[A-Fa-f0-9]{2}\r?\n?){1,2}.{8},.{20})/
    const nmeaMatch = text.match(nmeaRegex)
    if (nmeaMatch) {
      const gpsText = nmeaMatch[1]!
      this.buffer = new TextEncoder().encode(text.replace(gpsText, ''))
      return gpsText
    }

    const gpsaRegex = /(\$\$CRC[A-Za-z0-9]{4},[^\r]*\r)/
    const gpsaMatch = text.match(gpsaRegex)
    if (gpsaMatch) {
      const gpsText = gpsaMatch[1]!
      this.buffer = new TextEncoder().encode(text.replace(gpsText, ''))
      return gpsText
    }

    return null
  }

  // Requires an actual line terminator (matching matchGps's gpsaRegex
  // convention) so a partial chunk of a longer line — very common over
  // USB-serial, which delivers whatever bytes happen to be available per
  // read — isn't mistaken for a complete message and dispatched early.
  private matchRawText(): string | null {
    const text = new TextDecoder().decode(this.buffer)
    const lineMatch = text.match(/^([^\r\n]{5,})\r\n?/)
    if (!lineMatch) return null

    const rawText = lineMatch[1]!
    this.buffer = new TextEncoder().encode(text.replace(lineMatch[0], ''))
    return rawText
  }

  get hasBufferedData(): boolean {
    return this.buffer.length > 0
  }

  get bufferedLength(): number {
    return this.buffer.length
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(a.length + b.length)
  result.set(a, 0)
  result.set(b, a.length)
  return result as Uint8Array<ArrayBuffer>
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
