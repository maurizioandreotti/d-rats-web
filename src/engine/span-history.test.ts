import { describe, it, expect } from 'vitest'
import { decodeAttempt } from './ddt2'
import { describeDecodeFailure } from './decode-failure'
import { illegalYencPositions } from './yencode'
import { FailedSpanHistory } from './span-history'

// Three spans from the 2026-11-29 field capture, taken from the RX stream as they
// arrived. They are the same data block received three times: the last 62 bytes are
// byte-identical, the first ~45 differ. Every one fails the CRC and none can be
// inflated, so the peer keeps retransmitting a block that never arrives whole.
const fromHex = (hex: string): Uint8Array =>
  new Uint8Array((hex.match(/.{2}/g) ?? []).map((h) => parseInt(h, 16)))

const SPAN_A =
  '615a4634082697a7813d7df0fb14a3b39ff4eb8f32e002b4990723c37d80fa3d00015acb0391e1b70468b7576b3f365c4ba66fc8f85f0def7ed6d6f148cb3f363d3eb63d3d3d7dd276df3d3e75cf5d4f9bbea2954f1d27ba3048a82c93c2d8bf2557da30ef3d3e2fb23d405e9aa83d7da116'
const SPAN_B =
  '615a4634082697a7813d7df0fb14a33d1b12a01032e002b4990723c37d80fa3d00015a8b236de217d0770cd33d3f365c4ba66fc8f85f0def7ed6d6f148cb3f363d3eb63d3d3d7dd276df3d3e75cf5d4f9bbea2954f1d27ba3048a82c93c2d8bf2557da30ef3d3e2fb23d405e9aa83d7da116'
// Same block again, with one byte the encoder could never emit: '=' (0x3d) followed by
// 0x01. Escape bodies are (banned + 64) & 0xff, so this span has exactly one position
// that valid yEnc output cannot contain.
const SPAN_C =
  '51d9a98fcc2697a7813d01dacc83913d1b12a01032e002b4990723c37d80fa3d0001558b236de217d0770cd33d3f365c4ba66fc8f85f0def7ed6d6f148cb3f363d3eb63d3d3d7dd276df3d3e75cf5d4f9bbea2954f1d27ba3048a82c93c2d8bf2557da30ef3d3e2fb23d405e9aa83d7da116'

const span = (hex: string): Uint8Array =>
  new Uint8Array([
    ...new TextEncoder().encode('[SOB]'),
    ...fromHex(hex),
    ...new TextEncoder().encode('[EOB]'),
  ])

describe('yEnc legality of a received span', () => {
  it('flags a byte the encoder cannot emit', () => {
    expect(illegalYencPositions(fromHex(SPAN_C))).toEqual([9])

    // Every escape here uses a body from (banned + 64) & 0xff, so this is what the
    // encoder's output looks like when nothing is damaged.
    const allLegal = '3d403d3d3d7d3d273d1b3d513d533d5a3d3e3d3f3d003dc4'
    expect(illegalYencPositions(fromHex(allLegal))).toEqual([])
  })

  it('flags a banned byte that arrives unescaped', () => {
    // The encoder escapes XON/XOFF precisely because the serial path eats them, so a
    // literal 0x11 in the stream is not the encoder's output. The literal 0x00 is banned
    // too, and no decoder bug can invent it either.
    expect(illegalYencPositions(fromHex('dd1304053fef0009'))).toEqual([1, 6])
  })
})

describe('failed span history', () => {
  it('reports the same block arriving again', () => {
    const history = new FailedSpanHistory()
    expect(history.note(fromHex(SPAN_A))).toBeNull()
    // Different beginning, same tail: the same block, second attempt.
    expect(history.note(fromHex(SPAN_B))?.attempts).toBe(2)
    expect(history.note(fromHex(SPAN_C))?.attempts).toBe(3)
  })

  it('does not call different content the same block', () => {
    const history = new FailedSpanHistory()
    history.note(fromHex(SPAN_A))
    const other = fromHex(
      'a1b2c3d4e5f60102030405060708090a0b0c0d0e0f10111213141516171819202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465',
    )
    expect(history.note(other)).toBeNull()
  })

  it('compares only the part of the span that is known to survive every attempt', () => {
    // The field spans agreed on their last 62 bytes and differed before that, so the key
    // has to sit inside those 62: a longer key would include the damaged region and the
    // same block would look like different ones. Byte 65 is outside the 48-byte key, so
    // changing it still reports the same block; byte 66 is inside it, so changing that is
    // a different block.
    const history = new FailedSpanHistory()
    history.note(fromHex(SPAN_A))

    const differentBeforeTheKey = fromHex(
      SPAN_A.slice(0, 130) + 'aa' + SPAN_A.slice(132),
    )
    expect(history.note(differentBeforeTheKey)?.attempts).toBe(2)

    const differentInsideTheKey = fromHex(
      SPAN_A.slice(0, 132) + 'aa' + SPAN_A.slice(134),
    )
    expect(history.note(differentInsideTheKey)).toBeNull()
  })
})

describe('a field-capture span, described', () => {
  it('reads as a frame whose start never arrived, not as a wrong decoder', async () => {
    const attempt = await decodeAttempt(span(SPAN_C))
    expect(attempt.frame).toBeNull()
    // The span is 114 bytes, so it is not a small control frame: its header region is
    // what is damaged, and the length the garbled header claims is not what arrived.
    expect(attempt.failure?.reason).toBe('magic')
    expect(attempt.failure?.illegalYenc).toBe(1)

    const line = describeDecodeFailure('Radio', span(SPAN_C), attempt.failure!)
    expect(line).toContain('does not start at a frame boundary')
    expect(line).toContain('could not be produced by the yEnc codec')

    const withHistory = {
      ...attempt.failure!,
      sameContentAsEarlier: { attempts: 3, tailBytes: 48 },
    }
    const described = describeDecodeFailure('Radio', span(SPAN_C), withHistory)
    expect(described).toContain(
      'same content arriving again with only its beginning differing',
    )
  })
})
