import { describe, it, expect, vi } from 'vitest'
import { SessionManager } from './session-mgr'
import { CONTROL_TYPE_ACK, SESSION_TYPE_FILEXFER, encodeSessionAck, newSessionControlType } from './control'
import { SESSION_CONTROL } from './ddt2'
import type { DDT2Frame } from '../types'

function makeFrame(destStation: string): DDT2Frame {
  return {
    header: {
      magic: 0x22,
      seq: 0,
      sessionId: 2,
      type: 0,
      checksum: 0,
      length: 0,
      sourceStation: '',
      destStation,
    },
    data: new Uint8Array(),
  }
}

// The peer's answer to a new-session request, in the shape the 2026-12-04 capture shows:
// a 2-byte payload [requesterId, peerId] on the control channel.
function controlFrame(destStation: string, type: number, data: Uint8Array, sourceStation = 'IZ2LXI'): DDT2Frame {
  return {
    header: {
      magic: 0x22,
      seq: 0,
      sessionId: SESSION_CONTROL,
      type,
      checksum: 0,
      length: data.length,
      sourceStation,
      destStation,
    },
    data,
  }
}

describe('SessionManager port routing', () => {
  it('routes an outgoing frame to whichever port the destination was last heard on', async () => {
    const sessionMgr = new SessionManager()
    sessionMgr.setStation('W1AAA')
    const outgoingCallback = vi.fn(async () => {})
    sessionMgr.setOutgoingCallback(outgoingCallback)

    sessionMgr.heardOnPort('W1BBB', 'Radio')

    await sessionMgr.outgoing(makeFrame('W1BBB'))

    expect(outgoingCallback).toHaveBeenCalledWith(expect.anything(), 'Radio')
  })

  it('an explicit portName argument still wins over the heard-on-port lookup', async () => {
    const sessionMgr = new SessionManager()
    sessionMgr.setStation('W1AAA')
    const outgoingCallback = vi.fn(async () => {})
    sessionMgr.setOutgoingCallback(outgoingCallback)

    sessionMgr.heardOnPort('W1BBB', 'Radio')

    await sessionMgr.outgoing(makeFrame('W1BBB'), 'RAT')

    expect(outgoingCallback).toHaveBeenCalledWith(expect.anything(), 'RAT')
  })

  it('falls back to no explicit port when the destination has never been heard', async () => {
    const sessionMgr = new SessionManager()
    sessionMgr.setStation('W1AAA')
    const outgoingCallback = vi.fn(async () => {})
    sessionMgr.setOutgoingCallback(outgoingCallback)

    await sessionMgr.outgoing(makeFrame('W1CCC'))

    expect(outgoingCallback).toHaveBeenCalledWith(expect.anything(), undefined)
  })

  it('re-routes to a station\'s most recently heard port, not a stale one', async () => {
    const sessionMgr = new SessionManager()
    sessionMgr.setStation('W1AAA')
    const outgoingCallback = vi.fn(async () => {})
    sessionMgr.setOutgoingCallback(outgoingCallback)

    sessionMgr.heardOnPort('W1BBB', 'Radio')
    sessionMgr.heardOnPort('W1BBB', 'RAT')

    await sessionMgr.outgoing(makeFrame('W1BBB'))

    expect(outgoingCallback).toHaveBeenCalledWith(expect.anything(), 'RAT')
  })

  it('ignores a remembered port that is no longer connected instead of routing a reply into it', async () => {
    const sessionMgr = new SessionManager()
    sessionMgr.setStation('W1AAA')
    const outgoingCallback = vi.fn(async () => {})
    sessionMgr.setOutgoingCallback(outgoingCallback)
    // TransportManager.sendFrame() throws on an unknown port name rather than
    // falling back, so a stale entry here would drop the reply entirely.
    sessionMgr.setIsPortConnected((portName) => portName === 'Radio')

    sessionMgr.heardOnPort('W1BBB', 'RAT')

    await sessionMgr.outgoing(makeFrame('W1BBB'))

    expect(outgoingCallback).toHaveBeenCalledWith(expect.anything(), undefined)
  })
})

describe('the outgoing event line', () => {
  it('is printed after the bytes have been handed to the driver, not when the frame was queued', async () => {
    const sessionMgr = new SessionManager()
    sessionMgr.setStation('W1AAA')
    const order: string[] = []

    // The callback is the write: it resolves when the frame has actually gone out, which with
    // write-side pacing is a moment after it was queued. A field log that printed the line at queue
    // time said "we sent it" while the link was still carrying the previous block — one of the reasons
    // the ~0.5 KB upload looked like a protocol problem rather than a pacing problem.
    sessionMgr.setOutgoingCallback(async () => {
      order.push('queued')
      await new Promise((resolve) => setTimeout(resolve, 20))
      order.push('written')
    })
    sessionMgr.setOnOutgoing(() => order.push('event line'))

    await sessionMgr.outgoing(makeFrame('W1BBB'))

    expect(order).toEqual(['queued', 'written', 'event line'])
  })
})

describe('the new-session retry window', () => {
  // Shape of the 2026-12-04T19-02-55 capture: the transmit gate held the first burst ~2.1 s
  // (force_delay = -2), the peer answered 4.31 s after the bytes went on the air — inside the
  // reference's 5 s window — and a second identical request went out anyway, because the window
  // had been counted from the call rather than from the write.
  const GATE_DELAY_MS = 2100
  const ACK_AFTER_WRITE_MS = 4310

  it('does not resend a request whose window is still open when the gate delayed the write', async () => {
    vi.useFakeTimers()
    try {
      const sessionMgr = new SessionManager()
      sessionMgr.setStation('IZ2LXI-P')
      sessionMgr.setRetryTiming({ newSessionRetries: 2 })

      let requests = 0
      // The callback is the write: it resolves when the bytes are handed to the driver, which with
      // the gate active is after its configured pre-burst delay.
      sessionMgr.setOutgoingCallback(async () => {
        requests += 1
        await new Promise((resolve) => setTimeout(resolve, GATE_DELAY_MS))
      })

      const session = sessionMgr.startSession(SESSION_TYPE_FILEXFER, 'IZ2LXI-P', 'test.txt')

      await vi.advanceTimersByTimeAsync(GATE_DELAY_MS)
      expect(requests).toBe(1)

      // The peer's ack, 4.31 s after the write. Counting the 5 s from the call would have expired
      // here at 2.9 s, and the field log shows exactly that: the same request appearing twice.
      await vi.advanceTimersByTimeAsync(ACK_AFTER_WRITE_MS)
      await sessionMgr.incoming(controlFrame('IZ2LXI-P', CONTROL_TYPE_ACK, encodeSessionAck(4, 6), 'IZ2LXI'))

      await expect(session).resolves.toBe(4)

      // Finish the window: an expired timer must not put a second request on the air for a
      // negotiation that is already answered.
      await vi.advanceTimersByTimeAsync(700)
      expect(requests).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the whole configured window after the write, so a silent peer is retried at write + 5s', async () => {
    vi.useFakeTimers()
    try {
      const sessionMgr = new SessionManager()
      sessionMgr.setStation('IZ2LXI-P')
      sessionMgr.setRetryTiming({ newSessionRetries: 2 })

      let requests = 0
      sessionMgr.setOutgoingCallback(async () => {
        requests += 1
        await new Promise((resolve) => setTimeout(resolve, GATE_DELAY_MS))
      })

      const started = sessionMgr.startSession(SESSION_TYPE_FILEXFER, 'IZ2LXI-P', 'test.txt')
      started.catch(() => {})

      await vi.advanceTimersByTimeAsync(GATE_DELAY_MS + 4900)
      // 4.9 s after the request went on the air: still inside the window, so the gate's delay has
      // not eaten into it.
      expect(requests).toBe(1)

      await vi.advanceTimersByTimeAsync(100)
      expect(requests).toBe(2)

      await vi.advanceTimersByTimeAsync(GATE_DELAY_MS + 15000)
      await expect(started).rejects.toThrow(/control-channel requests/)
    } finally {
      vi.useRealTimers()
    }
  })
})

// Issue #28: the control channel never reached the Events panel, so a negotiation could only be read in
// the Sniffer. Two facts have to be pinned here — that every control frame reaches the control callback
// in both directions, and that the pair an ack carries is the number the rest of the session is addressed
// with. The panel's line is what the same pair produces, asserted in `EventLog.test.tsx`.
describe('control-channel frames reaching the log', () => {
  it('reports the request we sent and the answer we received, one line each, in the right direction', async () => {
    vi.useFakeTimers()
    try {
      const sessionMgr = new SessionManager()
      sessionMgr.setStation('IZ2LXI-P')
      sessionMgr.setRetryTiming({ newSessionRetries: 1 })

      const lines: Array<{ direction: string; type: number }> = []
      sessionMgr.setOutgoingCallback(async () => {})
      sessionMgr.setOnControlFrame((frame, direction) => {
        lines.push({ direction, type: frame.header.type })
      })

      const session = sessionMgr.startSession(SESSION_TYPE_FILEXFER, 'IZ2LXI', 'test.txt')
      await vi.advanceTimersByTimeAsync(10)
      expect(lines).toEqual([{ direction: 'outgoing', type: newSessionControlType(SESSION_TYPE_FILEXFER) }])

      await sessionMgr.incoming(controlFrame('IZ2LXI-P', CONTROL_TYPE_ACK, encodeSessionAck(4, 6), 'IZ2LXI'))
      await expect(session).resolves.toBe(4)

      // One line per frame: the panel must not read the same negotiation as two facts.
      expect(lines).toEqual([
        { direction: 'outgoing', type: newSessionControlType(SESSION_TYPE_FILEXFER) },
        { direction: 'incoming', type: CONTROL_TYPE_ACK },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not report a control frame addressed to a third station', async () => {
    const sessionMgr = new SessionManager()
    sessionMgr.setStation('IZ2LXI-P')
    const lines: string[] = []
    sessionMgr.setOnControlFrame((frame, direction) => lines.push(`${direction} ${frame.header.type}`))

    // A pass-through of somebody else's negotiation: calling this "the peer answered our request" would
    // claim a request we never made, which is the kind of line a field log can be misread from.
    await sessionMgr.incoming(controlFrame('EA5ABC', CONTROL_TYPE_ACK, encodeSessionAck(4, 6), 'IZ2LXI'))

    expect(lines).toEqual([])
  })

  it('the pair an ack carries is the id the data frames are addressed with', async () => {
    vi.useFakeTimers()
    try {
      const sessionMgr = new SessionManager()
      sessionMgr.setStation('IZ2LXI-P')
      sessionMgr.setRetryTiming({ newSessionRetries: 1 })

      const outgoingFrames: number[] = []
      sessionMgr.setOutgoingCallback(async (frame) => {
        outgoingFrames.push(frame.header.sessionId)
      })

      // `nextSessionId` starts at 4, so this is the same pair the capture shows: our local 4, the peer's 6.
      const session = sessionMgr.startSession(SESSION_TYPE_FILEXFER, 'IZ2LXI', 'test.txt')
      await vi.advanceTimersByTimeAsync(10)

      await sessionMgr.incoming(controlFrame('IZ2LXI-P', CONTROL_TYPE_ACK, encodeSessionAck(4, 6), 'IZ2LXI'))
      await expect(session).resolves.toBe(4)

      // The offer block is written on our local id and has to leave as 6 — the id the peer chose — otherwise
      // the peer cannot match it to the session it just negotiated.
      const offer = { ...makeFrame('IZ2LXI'), header: { ...makeFrame('IZ2LXI').header, sessionId: 4 } }
      await sessionMgr.outgoing(offer)

      // First number is the request itself on the control channel, second the data frame rewritten to the
      // peer's id.
      expect(outgoingFrames).toEqual([SESSION_CONTROL, 6])
    } finally {
      vi.useRealTimers()
    }
  })
})
