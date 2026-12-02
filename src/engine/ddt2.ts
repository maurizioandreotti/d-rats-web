import { computeCrc } from './crc'
import { illegalYencPositions, yencode, ydecode } from './yencode'
import type { DecodeFailure } from './decode-failure'
import type { DDT2Frame } from '../types'

export const ENCODED_HEADER = new Uint8Array([0x5b, 0x53, 0x4f, 0x42, 0x5d])
export const ENCODED_TRAILER = new Uint8Array([0x5b, 0x45, 0x4f, 0x42, 0x5d])

export const MAGIC_COMPRESSED = 0xdd
export const MAGIC_UNCOMPRESSED = 0x22
export const HEADER_SIZE = 25

export const SESSION_CONTROL = 0
export const SESSION_CHAT = 1
// Fixed by registration-order convention (control, chat, rpc), matching
// reference D-RATS peers — never negotiated over the control channel.
export const SESSION_RPC = 2
// The reference reserves 3 for its sniffer session (mainapp.py registers
// chat=1, rpc=2, sniffer=3 at startup), and `session_coordinator.py:_new_session()`
// refuses to run any session with an id <= 3 ("Skip control, chat, sniff, rpc"). So a
// negotiated session cannot use any of the first four ids: the first one a peer will
// accept is 4. The ids 0-2 are also used as plain-text ad-hoc slots.
export const SESSION_SNIFFER = 3
// Ad-hoc, unnegotiated slot used for plain-text "position?" requests (and
// whatever position-bearing text comes back on it) — not part of the
// control-channel handshake, same spirit as SESSION_CHAT/SESSION_RPC.
export const SESSION_POSITION = 7

function padCallsign(call: string): Uint8Array {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(call.padEnd(8, '~'))
  return bytes.slice(0, 8)
}

function trimCallsign(bytes: Uint8Array): string {
  const cleaned = bytes.filter((b) => b !== 0x7e)
  const decoder = new TextDecoder()
  return decoder.decode(cleaned)
}

async function drain(
  readable: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const reader = readable.getReader()
  const chunks: Uint8Array[] = []
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    chunks.push(value!)
  }
  const totalLen = chunks.reduce((a, c) => a + c.length, 0)
  const combined = new Uint8Array(totalLen)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.length
  }
  return combined
}

// Compress with raw deflate.  The browser's `CompressionStream('deflate')`
// produces a DEFLATE stream starting with `0x78 0x9C` (fixed window size);
// this is auto-detected and decompressed correctly by Python's
// `zlib.decompress()` (which defaults to wbits=31) and by
// `DecompressionStream('deflate')` in both browsers and vite's polyfilled test
// environment.  No manual zlib wrapping needed — the format is already
// self-describing.
export async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('deflate')
  const writer = cs.writable.getWriter()
  void writer.write(data as Uint8Array<ArrayBuffer>)
  void writer.close()
  return drain(cs.readable)
}

// Decompress a deflate stream, handling both formats:
// - **zlib-wrapped** (`0x78 0xDA` header + raw deflate + Adler-32): produced by
//   Python's `zlib.decompress()`.
// - **raw deflate** (no wrapper): produced by our own `deflate()` and by older
//   builds or some peers.
// `DecompressionStream('deflate')` in vite's polyfilled environment (used by
// vitest) handles both formats natively via auto-detection, so we pass the
// data through as-is without manual stripping.
export async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const cs = new DecompressionStream('deflate')
  const writer = cs.writable.getWriter()
  // A corrupt stream rejects the read *and* the write. Without a catch on the
  // write, that second rejection escapes as an unhandled one — the caller already
  // handles the read failure, so the write side has to be quiet. This is what a
  // peer sending a frame whose payload is not a zlib stream does to us.
  writer.write(data as Uint8Array<ArrayBuffer>).catch(() => {})
  writer.close().catch(() => {})
  return drain(cs.readable)
}

export async function encodeFrame(
  frame: DDT2Frame,
  compress = true,
): Promise<Uint8Array> {
  // Respect an explicitly-set uncompressed magic on the frame header —
  // control-channel frames carry plain-text payloads and must not be
  // deflate-compressed even when the caller defaults to compress=true.
  const useCompress = compress && frame.header.magic !== MAGIC_UNCOMPRESSED
  const magic = useCompress ? MAGIC_COMPRESSED : MAGIC_UNCOMPRESSED

  let data: Uint8Array = frame.data
  if (useCompress) {
    data = await deflate(data)
  }

  const sStation = padCallsign(frame.header.sourceStation)
  const dStation = padCallsign(frame.header.destStation)

  const headerBase = new Uint8Array(HEADER_SIZE)
  const dv = new DataView(headerBase.buffer)
  dv.setUint8(0, magic)
  dv.setUint16(1, frame.header.seq, false)
  dv.setUint8(3, frame.header.sessionId)
  dv.setUint8(4, frame.header.type)
  dv.setUint16(5, 0, false)
  dv.setUint16(7, data.length, false)
  headerBase.set(sStation, 9)
  headerBase.set(dStation, 17)

  const crcInput = concat(headerBase, data)
  const checksum = computeCrc(crcInput)

  dv.setUint16(5, checksum, false)

  const raw = concat(headerBase, data)

  const encoded = yencode(raw)
  const result = new Uint8Array(
    ENCODED_HEADER.length + encoded.length + ENCODED_TRAILER.length,
  )
  result.set(ENCODED_HEADER, 0)
  result.set(encoded, ENCODED_HEADER.length)
  result.set(ENCODED_TRAILER, ENCODED_HEADER.length + encoded.length)
  return result
}

// decodeAttempt() is decodeFrame() plus the reason a span failed, so a field log
// can tell a damaged frame from a truncated one — see decode-failure.ts.
export interface DecodeAttempt {
  frame: DDT2Frame | null
  failure: DecodeFailure | null
}

function withYencCheck(
  failure: DecodeFailure,
  span: Uint8Array,
): DecodeFailure {
  const positions = illegalYencPositions(span)
  return positions.length
    ? { ...failure, illegalYenc: positions.length }
    : failure
}

export async function decodeAttempt(
  wireData: Uint8Array,
): Promise<DecodeAttempt> {
  const sobIndex = findSequence(wireData, ENCODED_HEADER)
  // No '[SOB]' means the bytes were never introduced by a frame boundary, so nothing in
  // them can be a header — this is what the reference's unpack() also refuses
  // ("Block has no header/trailer"). The transport drops such a span rather than keeping
  // it, because a span that can never be a frame would otherwise sit in its buffer as
  // frame data in progress and stop the text paths for the rest of the session.
  if (sobIndex === -1)
    return {
      frame: null,
      failure: withYencCheck({ reason: 'lost-marker' }, wireData),
    }

  // A span that has not been closed yet is not handed here by the transport, which waits
  // for the '[EOB]'; this branch only covers a span called directly.
  const eobIndex = findSequence(
    wireData,
    ENCODED_TRAILER,
    sobIndex + ENCODED_HEADER.length,
  )
  if (eobIndex === -1)
    return {
      frame: null,
      failure: withYencCheck({ reason: 'short-header' }, wireData),
    }

  const payloadStart = sobIndex + ENCODED_HEADER.length
  const encodedPayload = wireData.slice(payloadStart, eobIndex)
  const fail = (failure: DecodeFailure): DecodeAttempt => ({
    frame: null,
    failure: withYencCheck(failure, encodedPayload),
  })

  const decoded = ydecode(encodedPayload)

  if (decoded.length < HEADER_SIZE) return fail({ reason: 'short-header' })

  const dv = new DataView(
    decoded.buffer,
    decoded.byteOffset,
    decoded.byteLength,
  )
  const magic = dv.getUint8(0)

  let compressed: boolean
  if (magic === MAGIC_COMPRESSED) {
    compressed = true
  } else if (magic === MAGIC_UNCOMPRESSED) {
    compressed = false
  } else {
    return fail({ reason: 'magic' })
  }

  const seq = dv.getUint16(1, false)
  const sessionId = dv.getUint8(3)
  const type = dv.getUint8(4)
  const checksum = dv.getUint16(5, false)
  const length = dv.getUint16(7, false)
  const sStationRaw = decoded.slice(9, 17)
  const dStationRaw = decoded.slice(17, 25)
  const payload = decoded.slice(HEADER_SIZE, HEADER_SIZE + length)

  const header = {
    magic,
    seq,
    sessionId,
    type,
    checksum,
    length,
    sourceStation: trimCallsign(sStationRaw),
    destStation: trimCallsign(dStationRaw),
  }

  // The reference unpacks with data = val[25:], so a span that ends early is a
  // frame the peer never got whole; its CRC can never match. Reporting this as
  // 'crc' would hide the only readable difference between a bit flip and a
  // truncated frame.
  if (payload.length !== length) {
    return fail({ reason: 'truncated', header, received: payload.length })
  }

  const headerForCrc = new Uint8Array(HEADER_SIZE)
  headerForCrc.set(decoded.slice(0, 5), 0)
  headerForCrc[5] = 0
  headerForCrc[6] = 0
  headerForCrc.set(decoded.slice(7, 25), 7)

  const crcInput = concat(headerForCrc, payload)
  const computedCrc = computeCrc(crcInput)
  if (computedCrc !== checksum) {
    return fail({
      reason: 'crc',
      header,
      received: payload.length,
      computed: computedCrc,
    })
  }

  let data: Uint8Array
  if (compressed) {
    try {
      data = await inflate(payload)
    } catch {
      return fail({ reason: 'inflate', header, received: payload.length })
    }
  } else {
    data = new Uint8Array(payload) as Uint8Array<ArrayBuffer>
  }

  return {
    frame: { header, data, wireBytes: wireData.length },
    failure: null,
  }
}

export async function decodeFrame(
  wireData: Uint8Array,
): Promise<DDT2Frame | null> {
  return (await decodeAttempt(wireData)).frame
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const result = new Uint8Array(a.length + b.length)
  result.set(a, 0)
  result.set(b, a.length)
  return result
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
