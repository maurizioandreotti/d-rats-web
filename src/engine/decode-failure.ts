// Why a [SOB]...[EOB] span could not be decoded. The distinction is what makes
// a field log readable: 'crc' with the payload as long as the header claims is
// a bit flip inside the frame; 'truncated' means the span was cut short — bytes
// lost on the air, or the span closed at a '[EOB]' that the compressed payload
// happened to contain (the reference's parse_blocks() cuts at the first one it
// sees, so that fragility is the reference's too: yEnc bans the KISS escapes
// 0xC0/0xDB, not the marker bytes). 'inflate' means the CRC was right and only
// the zlib pass failed, which is a different fault from a damaged frame.
export type DecodeFailureReason = 'magic' | 'short-header' | 'truncated' | 'crc' | 'inflate'

export interface DecodedHeaderInfo {
  magic: number
  seq: number
  sessionId: number
  type: number
  checksum: number
  length: number
  sourceStation: string
  destStation: string
}

export interface DecodeFailure {
  reason: DecodeFailureReason
  header?: DecodedHeaderInfo
  // Payload bytes actually present in the span. For 'truncated' this is what
  // proves the frame did not arrive whole.
  received?: number
  // Only for 'crc': what the reference algorithm computes over the header with
  // the checksum field zeroed plus the payload as it arrived.
  computed?: number
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

// The span is logged as it arrived, yEnc-escaped, because that is the byte
// stream the peer actually saw — and it is the only way to tell a lost byte from
// a wrong checksum after the fact.
const HEX_LIMIT = 120

export function describeDecodeFailure(
  portName: string,
  rawFrame: Uint8Array,
  failure: DecodeFailure,
): string {
  const hex = toHex(rawFrame.slice(0, HEX_LIMIT))
  const ellipsis = rawFrame.length > HEX_LIMIT ? '…' : ''

  let detail: string
  if (!failure.header) {
    // Both of these are read from the hex that follows: a 'magic' failure means the span did
    // not start at a frame boundary — bytes were lost before the header, or the first byte of
    // the header is damaged — which on a real link is the signature of a block arriving
    // broken rather than of a wrong decoder.
    detail =
      failure.reason === 'magic'
        ? 'first byte is not 0xDD/0x22, so the span does not start at a frame boundary'
        : 'span is shorter than the 25-byte DDT2 header'
  } else {
    const h = failure.header
    // seq is in the line because a field test compares this against what the
    // sender logged for the same frame; without it the two logs cannot be joined.
    const claim =
      `${h.sourceStation}→${h.destStation} seq=${h.seq} session=${h.sessionId} type=${h.type} len=${h.length}`
    switch (failure.reason) {
      case 'truncated':
        detail =
          `header claims ${h.length} payload bytes, ${failure.received} arrived ` +
          `(bytes lost, or the span was closed at a '[EOB]' inside the payload)`
        break
      case 'crc':
        detail = `checksum ${h.checksum.toString(16)} != ${failure.computed?.toString(16)} — ${claim}`
        break
      default:
        detail = `zlib inflate failed, checksum was right — ${claim}`
    }
  }

  return `[Frame] Failed to decode a ${rawFrame.length}-byte frame on ${portName} (${failure.reason}: ${detail}) — hex ${hex}${ellipsis}`
}
