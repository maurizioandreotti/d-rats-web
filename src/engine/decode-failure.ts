// Why a [SOB]...[EOB] span could not be decoded. The distinction is what makes
// a field log readable: 'crc' with the payload as long as the header claims is
// a bit flip inside the frame; 'truncated' means the span was cut short — bytes
// lost on the air, or the span closed at a '[EOB]' that the compressed payload
// happened to contain (the reference's parse_blocks() cuts at the first one it
// sees, so that fragility is the reference's too: yEnc bans the KISS escapes
// 0xC0/0xDB, not the marker bytes). 'inflate' means the CRC was right and only
// the zlib pass failed, which is a different fault from a damaged frame.
// 'lost-marker' is a third kind: the span has no '[SOB]' at all, so it was never a
// frame on any reading. The 2026-11-29 capture had 17 of these in 4180 bytes.
export type DecodeFailureReason =
  'magic' | 'lost-marker' | 'short-header' | 'truncated' | 'crc' | 'inflate'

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
  // Positions in the span that valid yEnc output cannot contain (see yencode.ts).
  // More than zero means the bytes that arrived are not the bytes the peer encoded
  // — a decoder bug cannot produce them.
  illegalYenc?: number
  // Written by the transport, not by the decoder: this span's content is the same as
  // an earlier failed span from some point on. That is what distinguishes twenty
  // damaged blocks from twenty readings of the same block, and it is why retransmission
  // cannot recover it — the same part is damaged on every attempt.
  sameContentAsEarlier?: { attempts: number; tailBytes: number }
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
    if (failure.reason === 'magic') {
      detail =
        'first byte is not 0xDD/0x22, so the span does not start at a frame boundary'
    } else if (failure.reason === 'lost-marker') {
      detail =
        'the span has no [SOB], so the frame boundary itself never arrived — these bytes ' +
        'cannot become a frame on any reading'
    } else {
      detail = 'span is shorter than the 25-byte DDT2 header'
    }
  } else {
    const h = failure.header
    // seq is in the line because a field test compares this against what the
    // sender logged for the same frame; without it the two logs cannot be joined.
    const claim = `${h.sourceStation}→${h.destStation} seq=${h.seq} session=${h.sessionId} type=${h.type} len=${h.length}`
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

  const parts = [detail]

  if (failure.illegalYenc) {
    parts.push(
      `${failure.illegalYenc} position(s) could not be produced by the yEnc codec ` +
        `(a banned byte unescaped, or an '=' followed by a byte that is not one of its escape bodies), ` +
        `so these are not the bytes the peer wrote`,
    )
  }

  if (failure.sameContentAsEarlier) {
    parts.push(
      `the last ${failure.sameContentAsEarlier.tailBytes} bytes are identical to ` +
        `${failure.sameContentAsEarlier.attempts - 1} earlier failed span(s), so this is the same ` +
        `content arriving again with only its beginning differing — and the CRC covers the whole ` +
        `block, so a block whose beginning never arrived cannot be accepted on any attempt`,
    )
  }

  return `[Frame] Failed to decode a ${rawFrame.length}-byte frame on ${portName} (${failure.reason}: ${parts.join('; ')}) — hex ${hex}${ellipsis}`
}
