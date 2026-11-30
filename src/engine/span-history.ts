import { toHex } from './decode-failure'

// What failed spans have in common. The 2026-11-29 field capture had 20 spans that
// could not be read, and all 20 shared their last 62 bytes while their first ~50
// differed — that is one block received 20 times, not 20 different blocks. Among the
// 8 of those that were anchored by a '[SOB]' the agreement reaches 69 bytes. Only the
// part that keeps arriving unchanged can be used as a key, so the comparison is on the
// tail; the differing beginning is the damaged part, which is why every attempt fails
// the same way. 48 is below both 62 and 69, so a key is the part of the span that is
// known to be intact on every attempt.
const TAIL_BYTES = 48

export class FailedSpanHistory {
  private seen = new Map<string, number>()

  // Returns the count for this span's tail, or null the first time it is seen.
  note(span: Uint8Array): { attempts: number; tailBytes: number } | null {
    const tail = span.slice(-TAIL_BYTES)
    if (tail.length === 0) return null
    const key = toHex(tail)
    const earlier = this.seen.get(key) ?? 0
    this.seen.set(key, earlier + 1)
    return earlier > 0
      ? { attempts: earlier + 1, tailBytes: tail.length }
      : null
  }

  get spans(): number {
    return this.seen.size
  }

  clear(): void {
    this.seen.clear()
  }
}
