import { RadioSerial } from './serial'
import {
  ENCODED_HEADER,
  ENCODED_TRAILER,
  decodeAttempt,
  encodeFrame,
} from './ddt2'
import type { DecodeFailure } from './decode-failure'
import { FailedSpanHistory } from './span-history'
import {
  DEFAULT_WARMUP_LENGTH_BYTES,
  TransmitGate,
  type TransmitGateOptions,
} from './transmit-gate'
import type { DDT2Frame } from '../types'

export class Transport {
  private serial: RadioSerial
  private buffer = new Uint8Array(0)
  private failedSpans = new FailedSpanHistory()
  private gate: TransmitGate
  private onFrame: ((frame: DDT2Frame) => void) | null = null
  private onGpsString: ((text: string) => void) | null = null
  private onRawText: ((text: string) => void) | null = null
  private onDecodeError:
    ((rawFrame: Uint8Array, failure: DecodeFailure) => void) | null = null

  constructor(serial: RadioSerial, gate?: TransmitGate) {
    this.serial = serial
    // A radio needs the wait and the warm-up; a TCP bridge does not, so the gate is only ever
    // configured for serial ports (see transmit-gate.ts). Without a caller-supplied gate the
    // transport behaves as it did before: encode and write, with no wait.
    this.gate =
      gate ??
      this.buildGate({
        forceDelaySeconds: 0,
        warmupIdleSeconds: 0,
        warmupLengthBytes: DEFAULT_WARMUP_LENGTH_BYTES,
      })
    this.serial.addDataCallback((data) => this.onSerialData(data))
  }

  // Configured from the port's settings at connect, and again whenever the config changes.
  setTransmitGateOptions(options: TransmitGateOptions): void {
    this.gate = this.buildGate(options)
  }

  private buildGate(options: TransmitGateOptions): TransmitGate {
    return new TransmitGate(
      (frame, compress) => this.writeFrame(frame, compress),
      options,
    )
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
  setOnDecodeError(
    cb: (rawFrame: Uint8Array, failure: DecodeFailure) => void,
  ): void {
    this.onDecodeError = cb
  }

  setOnGpsString(cb: (text: string) => void): void {
    this.onGpsString = cb
  }

  setOnRawText(cb: (text: string) => void): void {
    this.onRawText = cb
  }

  async sendFrame(frame: DDT2Frame, compress = true): Promise<void> {
    await this.gate.transmit(frame, compress)
  }

  private async writeFrame(frame: DDT2Frame, compress: boolean): Promise<void> {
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

      if (sobIdx === -1) {
        const eobIdx = findSequence(this.buffer, ENCODED_TRAILER)
        if (eobIdx === -1) break

        const spanEnd = eobIdx + ENCODED_TRAILER.length
        const span = this.buffer.slice(0, spanEnd)

        // Printable bytes with no '[SOB]' are text, not a frame, and the text paths own
        // them. Binary bytes closed by an '[EOB]' can never be a frame — the reference's
        // unpack() refuses them too — so they have to be reported and dropped. While they
        // stayed in the buffer every later read looked like frame data in progress, and
        // that is how one lost marker on the field link silenced GPS and chat text for the
        // rest of the session: 17 such spans in 4180 bytes.
        if (isText(span)) break

        this.buffer = new Uint8Array(this.buffer.slice(spanEnd))
        this.reportSpan(span)
        continue
      }

      const eobIdx = findSequence(
        this.buffer,
        ENCODED_TRAILER,
        sobIdx + ENCODED_HEADER.length,
      )
      if (eobIdx === -1) break

      const frameEnd = eobIdx + ENCODED_TRAILER.length
      const span = this.buffer.slice(sobIdx, frameEnd)
      this.buffer = new Uint8Array(this.buffer.slice(frameEnd))
      this.reportSpan(span)
    }
  }

  private reportSpan(span: Uint8Array): void {
    decodeAttempt(span).then((attempt) => {
      if (attempt.frame) {
        this.onFrame?.(attempt.frame)
      } else {
        console.warn(
          '[Transport] decodeFrame returned null:',
          attempt.failure?.reason,
        )
        const sameContentAsEarlier = this.failedSpans.note(span)
        this.onDecodeError?.(
          span,
          sameContentAsEarlier
            ? { ...attempt.failure!, sameContentAsEarlier }
            : attempt.failure!,
        )
      }
    })
  }

  // The text paths may only look at bytes that text can contain. Binary frame data
  // whose '[SOB]' was lost on the air sits in the buffer as arbitrary bytes, and
  // decoding it as text then re-encoding turns every invalid UTF-8 sequence into
  // U+FFFD — the bytes change, so the frame that is still being received can never
  // verify. On the field link that is what turned one lost marker into a lost session.
  private bufferIsText(): boolean {
    return isText(this.buffer)
  }

  // Remove a match by byte offset instead of string replacement, so nothing outside
  // the match is re-encoded. The buffer is known to be ASCII here, so a string index
  // is the same as a byte index.
  private cut(start: number, length: number): void {
    const rest = new Uint8Array(this.buffer.length - length)
    rest.set(this.buffer.slice(0, start), 0)
    rest.set(this.buffer.slice(start + length), start)
    this.buffer = rest
  }

  private matchGps(): string | null {
    if (!this.bufferIsText()) return null

    const text = new TextDecoder().decode(this.buffer)

    const nmeaRegex = /((?:\$GP[^*]+\*[A-Fa-f0-9]{2}\r?\n?){1,2}.{8},.{20})/
    const nmeaMatch = text.match(nmeaRegex)
    if (nmeaMatch) {
      const gpsText = nmeaMatch[1]!
      this.cut(text.indexOf(gpsText), gpsText.length)
      return gpsText
    }

    const gpsaRegex = /(\$\$CRC[A-Za-z0-9]{4},[^\r]*\r)/
    const gpsaMatch = text.match(gpsaRegex)
    if (gpsaMatch) {
      const gpsText = gpsaMatch[1]!
      this.cut(text.indexOf(gpsText), gpsText.length)
      return gpsText
    }

    return null
  }

  // Requires an actual line terminator (matching matchGps's gpsaRegex
  // convention) so a partial chunk of a longer line — very common over
  // USB-serial, which delivers whatever bytes happen to be available per
  // read — isn't mistaken for a complete message and dispatched early.
  private matchRawText(): string | null {
    if (!this.bufferIsText()) return null

    const text = new TextDecoder().decode(this.buffer)
    const lineMatch = text.match(/^([^\r\n]{5,})\r\n?/)
    if (!lineMatch) return null

    const rawText = lineMatch[1]!
    this.cut(lineMatch.index!, lineMatch[0].length)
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

function isText(bytes: Uint8Array): boolean {
  for (const byte of bytes) {
    if (byte === 0x0a || byte === 0x0d) continue
    if (byte >= 0x20 && byte < 0x7f) continue
    return false
  }
  return true
}

function findSequence(
  haystack: Uint8Array,
  needle: Uint8Array,
  start = 0,
): number {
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
