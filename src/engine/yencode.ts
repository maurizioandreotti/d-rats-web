const OFFSET = 64
const ESCAPE = 0x3d // '='

const DEFAULT_BANNED = new Uint8Array([
  0x11, 0x13, 0x1a, 0x00, 0x84, 0xe7, 0xfd, 0xfe, 0xff, 0xc0, 0xdb,
])

// Bodies the encoder can put after an '=': (banned + 64) & 0xff, '=' included because
// the encoder escapes it too. Derived from DEFAULT_BANNED so it cannot drift.
const ESCAPE_BODIES = new Set(
  [...DEFAULT_BANNED, ESCAPE].map((b) => (b + OFFSET) & 0xff),
)

// Positions of a span that valid yEnc output cannot contain: a banned byte appearing
// unescaped, or an '=' followed by something that is not one of its escape bodies.
// Because the encoder escapes every banned byte and itself, a span with such a
// position cannot be what the peer wrote — those bytes changed on the way here. This
// is what proves air damage on a single span, without needing the sender's log: the
// 2026-11-29 field capture had literal 0x11/0x13/0x00 and three illegal bodies.
export function illegalYencPositions(data: Uint8Array): number[] {
  const bad: number[] = []
  let i = 0
  while (i < data.length) {
    const byte = data[i]!
    if (byte === ESCAPE) {
      const body = data[i + 1]
      if (body === undefined || !ESCAPE_BODIES.has(body)) {
        bad.push(i)
      } else {
        i++
      }
    } else if (DEFAULT_BANNED.includes(byte)) {
      bad.push(i)
    }
    i++
  }
  return bad
}

// How many bytes the encoder would put on the wire for a payload. stateful.py's rate
// measurement divides by `len(frame.get_packed())` on the received side, which is the escaped
// length plus the two markers, so the estimate has to be made from the same quantity.
export function yencodeLength(data: Uint8Array, banned: Uint8Array = DEFAULT_BANNED): number {
  let length = 0
  for (const byte of data) {
    length += byte === ESCAPE || banned.includes(byte) ? 2 : 1
  }
  return length
}

export function yencode(
  data: Uint8Array,
  banned: Uint8Array = DEFAULT_BANNED,
): Uint8Array {
  const out: number[] = []
  for (const byte of data) {
    if (banned.includes(byte) || byte === ESCAPE) {
      out.push(ESCAPE, (byte + OFFSET) & 0xff)
    } else {
      out.push(byte)
    }
  }
  return new Uint8Array(out)
}

export function ydecode(data: Uint8Array): Uint8Array {
  const out: number[] = []
  let i = 0
  while (i < data.length) {
    const byte = data[i]!
    if (byte === ESCAPE) {
      i++
      if (i < data.length) {
        const val = (data[i]! - OFFSET) & 0xff
        out.push(val)
      }
    } else {
      out.push(byte)
    }
    i++
  }
  return new Uint8Array(out)
}
