import { describe, it, expect } from 'vitest'
import { encodeFrame, decodeAttempt } from './ddt2'
import { computeCrc } from './crc'
import { describeDecodeFailure } from './decode-failure'

// The field failure this documents: the peer receives a [SOB]...[EOB] span whose
// CRC does not match. Our encoder is pinned against the reference algorithms by
// reference-vectors.test.ts, so a rejected frame means the bytes that arrived are
// not the bytes that left — and the log has to say which kind of not.
const SRC = 'IZ2LXI-P'
const DST = 'IZ2LXI-M'

async function wire(type: number, data: Uint8Array, compress = true): Promise<Uint8Array> {
  return encodeFrame(
    {
      header: {
        magic: compress ? 0xdd : 0x22,
        seq: 0,
        sessionId: 3,
        type,
        checksum: 0,
        length: data.length,
        sourceStation: SRC,
        destStation: DST,
      },
      data,
    },
    compress,
  )
}

describe('decode failure reasons', () => {
  it('reports no failure for a frame that arrives as it left', async () => {
    const attempt = await decodeAttempt(await wire(4, new TextEncoder().encode('OK')))
    expect(attempt.failure).toBeNull()
    expect(attempt.frame).not.toBeNull()
  })

  it('calls a flipped payload byte a checksum mismatch, not a truncated frame', async () => {
    const full = await wire(4, new TextEncoder().encode('OK'))
    const flipped = new Uint8Array(full)
    // Flip one bit inside the payload, leaving the markers intact — what a bit
    // error on the air does: same length, wrong bytes.
    const flipAt = full.length - 8
    flipped[flipAt] = flipped[flipAt]! ^ 0x04
    const attempt = await decodeAttempt(flipped)
    expect(attempt.failure?.reason).toBe('crc')
    expect(attempt.failure?.received).toBe(attempt.failure?.header?.length)
    expect(attempt.failure?.computed).not.toBe(attempt.failure?.header?.checksum)

    const line = describeDecodeFailure('Radio', flipped, attempt.failure!)
    expect(line).toContain('crc')
    // seq is what lets a field log be joined with the sender's own record of the
    // same frame, which is the only way to prove bytes were lost on the air.
    expect(line).toContain('seq=0 session=3 type=4')
    expect(line).toContain('hex')
  })

  it('calls a span closed early a truncated frame', async () => {
    // An uncompressed frame whose data literally contains "[EOB]": yEnc passes
    // the marker bytes through unchanged, so parse_blocks() cuts the frame there
    // and the peer never sees the rest. The reference has the same fragility,
    // because its yEnc bans KISS escapes (0xC0/0xDB), not '[', 'E', 'O', 'B', ']'.
    const payload = new TextEncoder().encode('abc[EOB]defghijklmnop')
    const full = await wire(4, payload, false)
    const firstEob = full.indexOf(0x5b) // first '[' is the marker; the next one is inside the payload
    const cutAt = full.indexOf(0x5b, firstEob + 5)
    const cut = full.slice(0, cutAt + 5)

    const attempt = await decodeAttempt(cut)
    expect(attempt.failure?.reason).toBe('truncated')
    expect(attempt.failure?.header?.length).toBe(payload.length)
    expect(attempt.failure?.received).toBeLessThan(payload.length)

    const line = describeDecodeFailure('Radio', cut, attempt.failure!)
    expect(line).toContain('truncated')
    expect(line).toContain('the span was closed at a')
  })

  it('separates a zlib failure from a checksum failure', async () => {
    // CRC over header-with-zeroed-checksum + payload, so a payload that is not a
    // zlib stream but is CRC-consistent is an inflate failure, not a CRC failure.
    const raw = new Uint8Array(25 + 6)
    raw[0] = 0xdd
    raw[3] = 3
    raw[4] = 4
    raw.set(new TextEncoder().encode(SRC.padEnd(8, '~')), 9)
    raw.set(new TextEncoder().encode(DST.padEnd(8, '~')), 17)
    raw[7] = 0
    raw[8] = 6
    raw.set(new Uint8Array([0x00, 0x11, 0x22, 0x33, 0x44, 0x55]), 25)

    // Not a deflate stream, but CRC-consistent with what the header claims.
    const headerForCrc = new Uint8Array(raw.slice(0, 25))
    headerForCrc[5] = 0
    headerForCrc[6] = 0
    const crcInput = new Uint8Array(headerForCrc.length + 6)
    crcInput.set(headerForCrc, 0)
    crcInput.set(raw.slice(25), headerForCrc.length)
    const crc = computeCrc(crcInput)
    new DataView(raw.buffer).setUint16(5, crc, false)

    const span = new Uint8Array(5 + raw.length + 5)
    span.set(new TextEncoder().encode('[SOB]'), 0)
    span.set(raw, 5)
    span.set(new TextEncoder().encode('[EOB]'), 5 + raw.length)

    const attempt = await decodeAttempt(span)
    expect(attempt.failure?.reason).toBe('inflate')
  })

  it('documents the reference\'s false-[EOB] fragility', async () => {
    // yEnc escapes the banned bytes (0x11/0x13/0x1a/0x00/0x84/0xe7/0xfd/0xfe/
    // 0xff/0xc0/0xdb and '='), but '[', 'E', 'O', 'B', ']' are not banned, so a
    // compressed payload can contain the marker literally and parse_blocks() cuts
    // the frame there. Measured over random payloads this is ~1e-10 per frame, so
    // it is not what the field test saw — but it is the one failure mode the log
    // could not otherwise distinguish, which is why 'truncated' is its own reason.
    const payload = new TextEncoder().encode('012345[EOB]89abcdef0123456789')
    const span = await wire(4, payload, false)
    const attempt = await decodeAttempt(span)
    expect(attempt.failure?.reason).toBe('truncated')
    expect(attempt.failure?.received).toBe(6)
    expect(attempt.failure?.header?.length).toBe(payload.length)
  })
})
