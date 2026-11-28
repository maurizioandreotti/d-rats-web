import { describe, it, expect } from 'vitest'
import { computeCrc } from './crc'
import { ydecode } from './yencode'
import { decodeFrame, inflate, MAGIC_COMPRESSED, SESSION_CHAT } from './ddt2'

// Frames written by running the reference protocol's algorithms over fixed
// inputs, kept here as hard-coded vectors. Their value is that they pin the
// details a real D-RATS peer checks, independently of this implementation:
//   - CRC-CCITT (0x1021), MSB-first, zero-initialised, computed over the header
//     with the checksum field zeroed but the length field left intact, and the
//     MSB test taken before each shift;
//   - yEnc as a pass-through: only the banned bytes (plus '=') are escaped as
//     '=' + (byte + 64), everything else travels unchanged, which is why the
//     sniffer shows callsigns and the zlib header as literal text;
//   - frame-layer compression is zlib-wrapped and always on, so a file-transfer
//     block is compressed twice — once by the file layer, once by the frame.
// Any change to crc.ts, yencode.ts or ddt2.ts that drifts from the reference
// makes these frames undecodable, which is what a real peer reports as a CRC
// mismatch.
const SRC = 'IZ2LXI-P'
const DST = 'IZ2LXI-M'

const hex = (h: string) => {
  const out = new Uint8Array(h.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16)
  return out
}
const toHex = (u: Uint8Array) =>
  Array.from(u)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')

// A compressed chat frame: session 1, type 1, data 'PING from IZ2LXI-P'.
const CHAT_RAW_HEX =
  'dd00000101274b001a495a324c58492d50495a324c58492d4d78da0bf0f47357482bcacf55f08c32f289f0d40d0000344c0562'
const CHAT_WIRE_HEX =
  '5b534f425ddd3d403d400101274b3d403d5a495a324c58492d50495a324c58492d4d78da0bf0f47357482bcacf55f08c32f289f0d40d3d403d40344c05625b454f425d'

// The offer block (session 3, type 4): u32-LE(compressed file size) + filename.
// The file is 10 bytes and the file layer compresses it to 18, which is the
// number the offer announces.
const OFFER_WIRE_HEX =
  '5b534f425ddd3d403d4003040d903d403d51495a324c58492d50495a324c58492d4d78da3d5362606028d04bcacc033d4005f901ea5b454f425d'
// The first data block of the same transfer, carrying those 18 compressed bytes.
// It is a blind slice of one continuous zlib stream, not an independently
// decompressable unit, which is why the receiver accumulates blocks before
// inflating once.
const DATA_BLOCK_WIRE_HEX =
  '5b534f425ddd3d403d400304683b3d403d5a495a324c58492d50495a324c58492d4d78daabb8959c90929496989afcfc010b03c37a063d7d3d404d49073d535b454f425d'
// The receiver's "OK" answer, sent as an ordinary data block.
const ANSWER_WIRE_HEX =
  '5b534f425ddd3d403d40030416dc3d400a495a324c58492d50495a324c58492d4d78daf3f7063d403d40eb3d409b5b454f425d'

// An ACK (type 1) carrying block numbers 0 and 1, and a REQACK (type 5)
// requesting block 0 — both raw one-byte-per-block payloads, no framing.
const ACK_WIRE_HEX =
  '5b534f425ddd3d403d40030155a03d400a495a324c58492d50495a324c58492d4d78da6360043d403d40033d40025b454f425d'
const REQACK_WIRE_HEX =
  '5b534f425ddd3d403d400305cce33d4009495a324c58492d50495a324c58492d4d78da633d403d403d40013d40015b454f425d'

describe('reference wire-format vectors', () => {
  it('checksums the header with only the checksum field zeroed', () => {
    // The length field (0x1a = 26) must stay in the CRC input. A version that
    // zeroes it too agrees with itself, so the difference only shows up as a
    // real peer rejecting every frame this side sends.
    const raw = hex(CHAT_RAW_HEX)
    const header = new Uint8Array([...raw.slice(0, 5), 0, 0, ...raw.slice(7, 25)])
    expect(computeCrc(new Uint8Array([...header, ...raw.slice(25)]))).toBe(0x274b)
  })

  it('tests the most-significant bit of the CRC before each shift', () => {
    // The bit test is on the value before it is shifted. A version that tests it
    // after the shift agrees with itself on every input it produces, so the
    // difference is invisible until a real peer rejects the frame: for 0xDD 0x00
    // the reference gets 0x637b where that version gets 0xfd41.
    expect(computeCrc(new Uint8Array([0xdd, 0x00]))).toBe(0x637b)
  })

  it('decodes a reference chat frame', async () => {
    const frame = await decodeFrame(hex(CHAT_WIRE_HEX))
    expect(frame).not.toBeNull()
    expect(frame!.header.magic).toBe(MAGIC_COMPRESSED)
    expect(frame!.header.sessionId).toBe(SESSION_CHAT)
    expect(frame!.header.type).toBe(1)
    expect(frame!.header.sourceStation).toBe(SRC)
    expect(frame!.header.destStation).toBe(DST)
    expect(new TextDecoder().decode(frame!.data)).toBe('PING from IZ2LXI-P')
  })

  it('reads a file offer as u32-LE compressed size + filename', async () => {
    const frame = await decodeFrame(hex(OFFER_WIRE_HEX))
    expect(frame).not.toBeNull()
    expect(frame!.header.sessionId).toBe(3)
    expect(frame!.header.type).toBe(4)

    const view = new DataView(frame!.data.buffer, frame!.data.byteOffset, frame!.data.byteLength)
    expect(view.getUint32(0, true)).toBe(18)
    expect(new TextDecoder().decode(frame!.data.slice(4))).toBe('p.bin')
  })

  it('inflates a data block only as part of the whole compressed stream', async () => {
    const frame = await decodeFrame(hex(DATA_BLOCK_WIRE_HEX))
    expect(frame).not.toBeNull()
    expect(frame!.header.type).toBe(4)

    // Frame layer first, then the file layer — the same 10 bytes the sender
    // compressed before chunking. The size announced by the offer counts these
    // compressed bytes, not the original file.
    const inflated = await inflate(frame!.data)
    expect(inflated).toEqual(new Uint8Array(Array.from({ length: 10 }, (_, i) => i)))
  })

  it('reads ACK and REQACK payloads as one byte per block number', async () => {
    const ack = await decodeFrame(hex(ACK_WIRE_HEX))
    const reqack = await decodeFrame(hex(REQACK_WIRE_HEX))
    expect(ack).not.toBeNull()
    expect(reqack).not.toBeNull()
    expect(Array.from(ack!.data)).toEqual([0, 1])
    expect(Array.from(reqack!.data)).toEqual([0])
  })

  it('reads the receiver\'s answer as an ordinary data block, not a distinct frame type', async () => {
    const frame = await decodeFrame(hex(ANSWER_WIRE_HEX))
    expect(frame).not.toBeNull()
    expect(frame!.header.type).toBe(4) // T_DAT — "OK"/"RESUME:<offset>" travel as blocks
    expect(new TextDecoder().decode(frame!.data)).toBe('OK')
  })

  it('leaves the un-banned bytes of a frame unescaped on the wire', () => {
    const wire = hex(CHAT_WIRE_HEX).slice(5, -5)
    const raw = ydecode(wire)
    expect(toHex(raw)).toBe(CHAT_RAW_HEX)

    // Only the banned set and '=' are escaped, so the callsign and the zlib
    // header stay readable in a raw capture — which is what the sniffer panel
    // shows. The header's zero bytes are the ones that come out as '=@'.
    expect(toHex(wire).startsWith('dd3d403d40')).toBe(true)
    expect(new TextDecoder().decode(raw.slice(9, 17))).toBe(SRC)
    expect(toHex(raw).includes('78da')).toBe(true)
  })
})
