import { describe, it, expect, vi } from 'vitest'
import { SessionManager } from './session-mgr'
import {
  FileTransferEngine,
  FileTransferError,
  FILE_MAX_RETRIES,
  DEFAULT_FILE_BLOCK_SIZE,
  clampBlocksize,
  clampPipelineBlocks,
  windowBlocksFor,
  windowLimitFor,
  windowWaitMsFor,
  FILE_ACK_TIMEOUT_FLOOR_MS,
  RATE_MEASURE_MIN_BYTES,
  type PartialFileStore,
} from './file'
import { SESSION_CONTROL, deflate } from './ddt2'
import type { DDT2Frame, FileTransferFailure } from '../types'

// Wires two independent SessionManager/FileTransferEngine pairs together as if
// they were two stations talking over a shared radio link, so the control-
// channel handshake and windowed ACK/REQACK exchange can be exercised without
// a real serial device or a second D-RATS peer.
function makeLinkedStation(callsign: string) {
  const sessionMgr = new SessionManager()
  sessionMgr.setStation(callsign)
  const fileTransfer = new FileTransferEngine(sessionMgr)
  return { sessionMgr, fileTransfer }
}

function link(
  a: ReturnType<typeof makeLinkedStation>,
  b: ReturnType<typeof makeLinkedStation>,
  // Optional observer of every frame leaving a station, so a test can see what a
  // peer actually put on the wire (an ACK that acks nothing looks identical to no
  // answer at all if only the transfer outcome is checked).
  observe?: (from: ReturnType<typeof makeLinkedStation>, frame: DDT2Frame) => void,
) {
  const route = (
    from: ReturnType<typeof makeLinkedStation>,
    to: ReturnType<typeof makeLinkedStation>,
  ) => {
    from.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      // A real radio link filters by destination — unlike a version of this
      // harness that delivered everything unconditionally, which let a
      // misaddressed reply (right session/type, wrong destStation) "work"
      // in tests while silently going nowhere against a real peer.
      const dest = frame.header.destStation
      if (dest !== to.sessionMgr.getStation() && dest !== 'CQCQCQ') return

      observe?.(from, frame)

      await to.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) {
        await to.fileTransfer.handleIncoming(frame)
      }
    })
  }
  route(a, b)
  route(b, a)
}

describe('file transfer end-to-end (control handshake + windowed ACK)', () => {
  it('negotiates a session and transfers a multi-block file', async () => {
    const stationA = makeLinkedStation('W1AAA')
    const stationB = makeLinkedStation('W1BBB')
    link(stationA, stationB)

    // Use explicit block size so the test is independent of the engine default.
    stationA.fileTransfer.setBlockParams({ blockSizeBytes: 128 })

    let offeredSessionId: number | null = null
    stationB.fileTransfer.setOnOffer((filename, _size, sessionId) => {
      expect(filename).toBe('test.bin')
      offeredSessionId = sessionId
      // No manual accept needed — matches the reference protocol, which has
      // no accept/reject gate at all; every offer is auto-acked.
    })

    const original = new Uint8Array(3000)
    for (let i = 0; i < original.length; i++) original[i] = i % 256

    const sessionId = await stationA.fileTransfer.sendFile('test.bin', original, 'W1BBB')

    expect(offeredSessionId).not.toBeNull()

    const received = stationB.fileTransfer.getCompletedData(offeredSessionId!)
    expect(received).not.toBeNull()
    expect(received).toEqual(original)

    // Sender's own bookkeeping should also reflect completion.
    expect(stationA.fileTransfer.getTransfer(sessionId)?.phase).toBe('complete')
  }, 15000)

  it('reports incremental progress while sending, not just a single jump to 100%', async () => {
    const stationA = makeLinkedStation('W1EEE')
    const stationB = makeLinkedStation('W1FFF')
    link(stationA, stationB)

    stationA.fileTransfer.setBlockParams({ blockSizeBytes: 128 })
    stationB.fileTransfer.setOnOffer(() => {})

    // Genuinely random (not just permuted-but-cyclical) so deflate can't
    // collapse it into a single transport window (4 blocks * 512 bytes at the
    // default) — a repeating byte pattern compresses so well it fits in one window
    // regardless of whether the fix works, masking the bug this guards.
    const original = new Uint8Array(20000)
    crypto.getRandomValues(original)

    const senderProgress: number[] = []
    stationA.fileTransfer.setOnProgress((_filename, transferred) => {
      senderProgress.push(transferred)
    })

    await stationA.fileTransfer.sendFile('big.bin', original, 'W1FFF')

    // At least one progress report strictly before the final 100% one —
    // proof it's incremental, not a single end-of-transfer jump.
    expect(senderProgress.length).toBeGreaterThan(1)
    const finalValue = senderProgress[senderProgress.length - 1]!
    expect(senderProgress.slice(0, -1).some((v) => v < finalValue)).toBe(true)
    // Progress must never decrease and never exceed the final total.
    for (let i = 1; i < senderProgress.length; i++) {
      expect(senderProgress[i]!).toBeGreaterThanOrEqual(senderProgress[i - 1]!)
      expect(senderProgress[i]!).toBeLessThanOrEqual(finalValue)
    }
  }, 15000)

  it('cancelling as soon as the offer arrives prevents delivery', async () => {
    const stationA = makeLinkedStation('W1CCC')
    const stationB = makeLinkedStation('W1DDD')
    link(stationA, stationB)

    let offeredSessionId: number | null = null
    stationB.fileTransfer.setOnOffer((_filename, _size, sessionId) => {
      offeredSessionId = sessionId
      // Cancelling before the automatic accept runs stops it from ever
      // acking the offer — simulates a user clicking Stop right away.
      stationB.fileTransfer.cancelTransfer(sessionId)
    })

    const original = new Uint8Array([1, 2, 3, 4])

    // The sender will never get a start-of-transfer response since the
    // receiver cancelled instead of accepting, so it should time out and
    // fail rather than silently "succeed".
    await expect(stationA.fileTransfer.sendFile('cancelled.bin', original, 'W1DDD')).rejects.toThrow()

    expect(offeredSessionId).not.toBeNull()
    expect(stationB.fileTransfer.getCompletedData(offeredSessionId!)).toBeNull()
  }, 60000)

  it('reports the first unanswered request, not only a progress bar that never moves', async () => {
    const stationA = makeLinkedStation('W1GGG')
    const stationB = makeLinkedStation('W1HHH')

    // The half of the link a stuck transfer usually shows: the control channel
    // works (so the session is negotiated), but nothing the peer sends on the
    // data channel comes back — no ACK, no "OK". A is not told anything until
    // this reports, so the UI would just sit at 0%.
    stationA.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationB.sessionMgr.getStation()) return
      await stationB.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) void stationB.fileTransfer.handleIncoming(frame)
    })
    stationB.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.sessionId === SESSION_CONTROL) await stationA.sessionMgr.incoming(frame)
    })

    const stalled: Array<{ seqs: number[]; reason: string }> = []
    stationA.fileTransfer.setOnNoAck((sessionId, peerStation, pendingSeqs, reason) => {
      stalled.push({ seqs: pendingSeqs, reason })
      expect(peerStation).toBe('W1HHH')
      // Cancel here instead of sitting through all 10 retries (about 4 minutes).
      stationA.fileTransfer.cancelTransfer(sessionId)
    })

    await expect(stationA.fileTransfer.sendFile('stuck.bin', new Uint8Array([1, 2, 3]), 'W1HHH')).rejects.toThrow(/cancelled/)
    expect(stalled).toEqual([{ seqs: [0], reason: 'silent' }])
  }, 20000)

  it('retransmits a block the peer never received, which is the 0% stall on a real link', async () => {
    const stationA = makeLinkedStation('W1JJJ')
    const stationB = makeLinkedStation('W1KKK')
    link(stationA, stationB)

    // One data frame is lost on the way, exactly like the CRC-corrupt frame the
    // receiver reported in the field log: B never has that block, so the only
    // thing it can ack is nothing. Re-asking for an ack of a block the peer does
    // not have can never resolve; the block itself has to be sent again.
    let lostDataFrames = 0
    const datFramesSentByA: number[] = []
    stationA.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationB.sessionMgr.getStation()) return
      if (frame.header.type === 4) {
        datFramesSentByA.push(frame.header.seq)
        if (lostDataFrames === 0) {
          lostDataFrames++
          return
        }
      }
      await stationB.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await stationB.fileTransfer.handleIncoming(frame)
    })

    let offeredSessionId: number | null = null
    stationB.fileTransfer.setOnOffer((_filename, _size, sessionId) => {
      offeredSessionId = sessionId
    })

    const original = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
    await stationA.fileTransfer.sendFile('retransmit.bin', original, 'W1KKK')

    // Block 0 went out twice: once lost, once delivered.
    expect(datFramesSentByA[0]).toBe(0)
    expect(datFramesSentByA.filter((s) => s === 0).length).toBe(2)
    expect(offeredSessionId).not.toBeNull()
    expect(stationB.fileTransfer.getCompletedData(offeredSessionId!)).toEqual(original)
  }, 20000)

  it('ignores a retransmitted block instead of counting the same bytes twice', async () => {
    const stationA = makeLinkedStation('W1LLL')
    const stationB = makeLinkedStation('W1MMM')
    link(stationA, stationB)

    let offeredSessionId: number | null = null
    stationB.fileTransfer.setOnOffer((_filename, _size, sessionId) => {
      offeredSessionId = sessionId
    })

    // Every data frame is delivered twice, which is what a retransmission looks
    // on the wire: the peer never got our ack, so it sends the same block again.
    // The reference skips a block already in its received list
    // (`if b_block.seq not in self.recv_list`) rather than counting it as new
    // data, so the receiver must not take the same bytes twice.
    stationA.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationB.sessionMgr.getStation()) return
      await stationB.sessionMgr.incoming(frame)
      if (frame.header.sessionId === SESSION_CONTROL) return
      await stationB.fileTransfer.handleIncoming(frame)
      if (frame.header.type === 4) {
        await stationB.fileTransfer.handleIncoming(frame)
      }
    })

    const original = new Uint8Array(1200)
    for (let i = 0; i < original.length; i++) original[i] = i % 251
    await stationA.fileTransfer.sendFile('duplicate.bin', original, 'W1MMM')

    const state = stationB.fileTransfer.getTransfer(offeredSessionId!)!
    expect(state.phase).toBe('complete')
    // No duplicate bytes: the file inflates to exactly the original, and the
    // out-of-order map is empty because the second copy was skipped, not stored.
    expect(state.outOfOrder.size).toBe(0)
    expect(stationB.fileTransfer.getCompletedData(offeredSessionId!)).toEqual(original)
  }, 20000)

  it('does not report "awaiting response" while the offer block itself is unacked', async () => {
    const stationA = makeLinkedStation('W1NNN')
    const stationB = makeLinkedStation('W1OOO')

    const phases: string[] = []
    stationA.fileTransfer.setOnPhase((_sessionId, phase) => phases.push(phase))

    // The control channel works, so the session is negotiated, but nothing comes
    // back on the data channel: the offer block never reaches B. A cannot be
    // waiting for an answer from a peer that never received the offer, so the two
    // states must not be reported as one — that is exactly what a 0% transfer
    // looks like from the outside, and the field test needs to tell them apart.
    stationA.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationB.sessionMgr.getStation()) return
      await stationB.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) void stationB.fileTransfer.handleIncoming(frame)
    })
    stationB.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.sessionId === SESSION_CONTROL) await stationA.sessionMgr.incoming(frame)
    })

    stationA.fileTransfer.setOnNoAck((sessionId) => stationA.fileTransfer.cancelTransfer(sessionId))
    await expect(stationA.fileTransfer.sendFile('stuck.bin', new Uint8Array([1, 2, 3]), 'W1OOO')).rejects.toThrow(/cancelled/)
    expect(phases).toEqual(['offer-unacked'])

    // On a link where the offer does arrive, the states appear in order: the block
    // is acknowledged first, and only then is the peer's answer awaited. These are the
    // phases the UI row shows, so the whole sequence has to be right — the order is the
    // point, and the row must not run ahead of the engine.
    link(stationA, stationB)
    const acknowledged: string[] = []
    stationA.fileTransfer.setOnPhase((_sessionId, phase) => acknowledged.push(phase))
    await stationA.fileTransfer.sendFile('ok.bin', new Uint8Array([1, 2, 3]), 'W1OOO')
    expect(acknowledged).toEqual(['offer-unacked', 'awaiting-response', 'transferring', 'complete'])
  }, 20000)

  it('acknowledges the peer\'s answer block, which is what stops a real peer retransmitting it', async () => {
    const stationA = makeLinkedStation('W1PPP')
    const stationB = makeLinkedStation('W1QQQ')

    const aAcks: number[][] = []
    const bAnswerBlocks: number[] = []

    link(stationA, stationB, (from, frame) => {
      if (from === stationA && frame.header.type === 1) aAcks.push(Array.from(frame.data))
      if (from === stationB && frame.header.type === 4) bAnswerBlocks.push(frame.header.seq)
    })

    const original = new Uint8Array([9, 8, 7, 6])
    await stationA.fileTransfer.sendFile('ackme.bin', original, 'W1QQQ')

    // The peer's "OK" is an ordinary data block, and B asks for its
    // acknowledgement. A can only answer with a real ACK if it recorded that
    // block as received — the reference keeps every received block in its
    // received list regardless of which direction the session is running in. A
    // sender that only treats the block as a reply, and never records it, answers
    // with an empty ACK; the peer then retransmits its answer ten times and
    // closes the session ("Too many retries").
    expect(aAcks.some((ack) => ack.includes(0))).toBe(true)

    // B was acked on the first request, so it had no reason to resend.
    expect(bAnswerBlocks).toEqual([0])
  }, 20000)

  it('retransmits our answer when the peer never received it, which is the other side\'s "Waiting for response"', async () => {
    const stationA = makeLinkedStation('W1RRR')
    const stationB = makeLinkedStation('W1SSS')

    // The reference's schedule is 4s, 8s, 12s... which no unit test can wait out; only
    // the scale is changed here, not the shape of the retry.
    stationB.fileTransfer.setHandshakeTiming({ minTimeoutMs: 100 })

    const bAnswerBlocks: number[] = []
    const bPhases: string[] = []
    stationB.fileTransfer.setOnPhase((_sessionId, phase) => bPhases.push(phase))

    // Only the first copy of B's answer is lost — exactly the single block the reference
    // writes with `timeout=0`, and the reason the peer prints "Waiting for response" for
    // 40 reads and then gives up. Everything else on the link works.
    let lostAnswers = 0
    stationB.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationA.sessionMgr.getStation()) return
      if (frame.header.type === 4) bAnswerBlocks.push(frame.header.seq)
      if (frame.header.type === 4 && lostAnswers === 0) {
        lostAnswers++
        return
      }
      await stationA.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await stationA.fileTransfer.handleIncoming(frame)
    })
    stationA.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationB.sessionMgr.getStation()) return
      await stationB.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await stationB.fileTransfer.handleIncoming(frame)
    })

    let offeredSessionId: number | null = null
    stationB.fileTransfer.setOnOffer((_filename, _size, sessionId) => {
      offeredSessionId = sessionId
    })

    const original = new Uint8Array([5, 6, 7, 8])
    await stationA.fileTransfer.sendFile('recovered.bin', original, 'W1SSS')

    // The answer went out twice: the copy A never received, then the copy that did — A
    // cannot ack a block it never had, so an empty ACK is what tells the watchdog to send
    // the block again rather than just repeat the request.
    expect(bAnswerBlocks).toEqual([0, 0])
    // The row has to show where the transfer really sat, in order: the answer on the air,
    // then data. This is the state a UI that reports "awaiting response" cannot show.
    expect(bPhases).toEqual(['awaiting-block', 'transferring', 'complete'])
    expect(stationB.fileTransfer.getCompletedData(offeredSessionId!)).toEqual(original)
  }, 20000)

  it('names the cause when the peer answers our answer but never sends the first block', async () => {
    const stationA = makeLinkedStation('W1TTT')
    const stationB = makeLinkedStation('W1UUU')
    stationB.fileTransfer.setHandshakeTiming({ minTimeoutMs: 100, idleTimeoutMs: 600 })

    const failures: FileTransferFailure[] = []
    stationB.fileTransfer.setOnFailure((failure) => failures.push(failure))
    const bPhases: string[] = []
    stationB.fileTransfer.setOnPhase((_sessionId, phase) => bPhases.push(phase))

    // The answer and the requests reach A, so A answers with a real ACK — but A's data
    // blocks never arrive. An ack only proves the peer has our answer, not that it will
    // ever send a block, so this is the case the idle window exists for: the transfer has
    // to stop with a named cause instead of closing after the reference's deep sleep.
    // Once the answer is acked there is nothing to resend, so this must be one long wait,
    // not a request on every reply — against a peer that answers at once that would be a
    // spin loop on the wire.
    // The offer itself has to reach B: without it B never answers, and the phase the test
    // is about (awaiting-block, then the named failure) is never entered.
    stationB.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationA.sessionMgr.getStation()) return
      await stationA.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await stationA.fileTransfer.handleIncoming(frame)
    })
    stationA.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationB.sessionMgr.getStation()) return
      if (frame.header.type === 4 && frame.header.seq !== 0) return
      await stationB.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await stationB.fileTransfer.handleIncoming(frame)
    })

    stationB.fileTransfer.setOnOffer(() => {})
    void stationA.fileTransfer.sendFile('never.bin', new Uint8Array([1, 2, 3]), 'W1UUU').catch(() => {})

    // The idle window is the whole point of this test, so the wait has to be longer
    // than the window itself rather than relying on vitest's 1s default.
    await vi.waitFor(() => expect(failures).toHaveLength(1), { timeout: 3000 })
    expect(failures[0]!.reason).toMatch(/no data block from W1TTT within \d+s of our answer/)
    expect(bPhases).toEqual(['awaiting-block', 'failed'])
    // The failure has to carry the phase it happened in, not only the sentence. Here the stall is
    // read from the phase alone: block 0 is our own answer, so a row that only says "block [0]"
    // could be a lost offer as well, and the two are fixed differently.
    expect(failures[0]!.phase).toBe('awaiting-block')
  }, 20000)

  it('names the cause when nothing answers our answer at all', async () => {
    const stationA = makeLinkedStation('W1VVV')
    const stationB = makeLinkedStation('W1WWW')
    stationB.fileTransfer.setHandshakeTiming({ minTimeoutMs: 50, idleTimeoutMs: 6000 })

    const failures: FileTransferFailure[] = []
    stationB.fileTransfer.setOnFailure((failure) => failures.push(failure))

    // The control channel negotiates the session, so B answers the offer, but nothing B
    // sends reaches A: no ack, no reply. B has to say what it was waiting for instead of
    // closing after the idle window.
    stationA.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationB.sessionMgr.getStation()) return
      await stationB.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await stationB.fileTransfer.handleIncoming(frame)
    })
    stationB.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.sessionId === SESSION_CONTROL) await stationA.sessionMgr.incoming(frame)
    })

    stationB.fileTransfer.setOnOffer(() => {})
    void stationA.fileTransfer.sendFile('silent.bin', new Uint8Array([1, 2, 3]), 'W1WWW').catch(() => {})

    // The failure here is the retry cap, so the wait has to cover the whole backoff
    // schedule the watchdog runs through: 50 * (1+2+...+10) ms.
    await vi.waitFor(() => expect(failures).toHaveLength(1), { timeout: 8000 })
    expect(failures[0]!.reason).toMatch(/no ACK for our answer block from W1VVV after 10 requests/)
    // B is the receive side: block 0 here is its own "OK", not an offer it was waiting for.
    // A row that only shows "block [0]" cannot tell those two apart, so the phase has to come
    // from the engine with the failure.
    expect(failures[0]!.phase).toBe('awaiting-block')
  }, 20000)

  // A peer that keeps answering is not a peer that is making progress, and the receive-side watchdog has
  // to be able to end a transfer against one. `stateful.py`'s deep sleep is `event.wait(IDLE_TIMEOUT)`,
  // and that event is set by `write()` and by `set_state()` — never by an incoming ACK — so the reference
  // closes the session while the peer answers every request. The port re-armed the bound on every activity,
  // including an ACK that acks nothing, and any answer also zeroes the attempt counter, so once our answer
  // was acknowledged there was nothing left that could end the session; and while the answer was not
  // acknowledged, every answer reset the counter that the retry cap reads. Against a peer that answers as
  // fast as it is asked, the passes resolved as microtasks instead of timers, so the loop never yielded to
  // the timer queue — which is the shape of the suite hang: one detached watchdog with no bound left,
  // running until the process is killed and starving every other test's timeout.
  it('bounds the receive-side watchdog against a peer that answers every request', async () => {
    const sender = makeLinkedStation('W1XH1')
    const receiver = makeLinkedStation('W1XH2')
    const idleMs = 2000
    const fast = { minTimeoutMs: 100, idleTimeoutMs: idleMs, timeoutFloorMs: 100, minRateBps: 100000 }
    receiver.fileTransfer.setHandshakeTiming(fast)
    sender.fileTransfer.setHandshakeTiming(fast)

    const failures: FileTransferFailure[] = []
    receiver.fileTransfer.setOnFailure((failure) => failures.push(failure))

    // The half of the link a stalled download actually shows: the peer reads our requests but never our
    // answer block, so every answer it can send acks nothing. It is alive on the control channel and dead
    // on the data channel, which is what a field test reports as "still answering, stuck at 0%".
    let answeredAt = 0
    const peerAnswers: number[] = []
    let requests = 0

    receiver.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== sender.sessionMgr.getStation()) return
      // Our answer block is the one thing that does not get through.
      if (frame.header.type === 4 && frame.header.seq === 0) return
      if (frame.header.type === 5) requests += 1
      await sender.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await sender.fileTransfer.handleIncoming(frame)
    })
    sender.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== receiver.sessionMgr.getStation()) return
      if (frame.header.type === 1) {
        if (peerAnswers.length === 0) answeredAt = Date.now()
        peerAnswers.push(Date.now())
      }
      await receiver.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await receiver.fileTransfer.handleIncoming(frame)
    })

    let sessionId: number | null = null
    receiver.fileTransfer.setOnOffer((_filename, _size, sid) => {
      sessionId = sid
    })

    try {
      void sender.fileTransfer.sendFile('answers.bin', new Uint8Array([1, 2, 3]), 'W1XH2').catch(() => {})

      // This is not the silence case: the peer answers, and answers more than once, so the bound has to
      // survive answers that prove nothing.
      await vi.waitFor(() => expect(peerAnswers.length).toBeGreaterThan(2), { timeout: 4000 })
      await vi.waitFor(() => expect(failures).toHaveLength(1), { timeout: 4000 })

      const failure = failures[0]!
      expect(failure.phase).toBe('awaiting-block')
      expect(failure.reason).toMatch(/no data block from W1XH1 within \d+s of our answer/)
      // The count is part of the line because it is the fact that separates the two faults: one answer
      // means the peer has our answer, several means it is answering without delivering.
      expect(failure.reason).toMatch(/answered \d+ time\(s\) with an ACK that acks nothing/)
      // Measured from the first answer, so the elapsed time is the bound itself and not the bound plus
      // every answer read since. A watchdog re-armed by an answer never gets here.
      expect(Date.now() - answeredAt).toBeLessThan(2 * idleMs)
      // The loop must not request on every answer: at a 100 ms pass inside a 2 s bound the honest count is
      // a few dozen, and a spin loop would be thousands.
      expect(requests).toBeLessThan(40)
    } finally {
      // A red run must not leave the watchdog running: a worker that outlives its test is the failure this
      // test is reporting, so it has to be stopped even when the assertions do not hold.
      if (sessionId !== null) receiver.fileTransfer.cancelTransfer(sessionId)
    }
  }, 20000)

  // The bound is a window of inactivity, not a limit on how long a transfer may take, so it has to be
  // armed again from the last progress. A download that is slow but moving is not silence, and a deadline
  // armed once at the answer kills it while it is still delivering — and the line it prints then names the
  // wrong fault: "never sent a data block" instead of "carried part of the stream and then stopped", which
  // is a different fix. The peer's own window is left longer here so the outcome is decided by ours.
  it('arms the receive-side window again at each block, so a slow download is not read as silence', async () => {
    const sender = makeLinkedStation('W1YB1')
    const receiver = makeLinkedStation('W1YB2')
    const idleMs = 1000
    // The pass time is what puts the delivery past the window: six blocks is 1.5 s of moving link inside a
    // 1 s bound, so a deadline that is not re-armed fires while blocks are still arriving.
    const passMs = 250
    const stallAfter = 6
    const blocks = { blockSizeBytes: 128, pipelineBlocks: 2 }
    receiver.fileTransfer.setBlockParams(blocks)
    sender.fileTransfer.setBlockParams(blocks)
    receiver.fileTransfer.setHandshakeTiming({ minTimeoutMs: 250, idleTimeoutMs: idleMs, timeoutFloorMs: 250, minRateBps: 100000 })
    sender.fileTransfer.setHandshakeTiming({ minTimeoutMs: 250, idleTimeoutMs: 5000, timeoutFloorMs: 250, minRateBps: 100000 })

    const failures: FileTransferFailure[] = []
    receiver.fileTransfer.setOnFailure((failure) => failures.push(failure))

    const arrived: number[] = []
    let answeredAt = 0
    let sessionId: number | null = null
    receiver.fileTransfer.setOnOffer((_filename, _size, sid) => {
      sessionId = sid
    })

    // The handshake and the first blocks get through, then the link goes quiet. The blocks are spaced by
    // the pass time, which is what puts the stall past the window measured from the answer.
    sender.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== receiver.sessionMgr.getStation()) return
      if (frame.header.type === 4 && frame.header.seq !== 0) {
        if (arrived.length >= stallAfter) return
        arrived.push(Date.now())
      }
      await new Promise((resolve) => setTimeout(resolve, passMs))
      await receiver.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await receiver.fileTransfer.handleIncoming(frame)
    })

    receiver.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== sender.sessionMgr.getStation()) return
      if (frame.header.type === 4 && frame.header.seq === 0) answeredAt = Date.now()
      await sender.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await sender.fileTransfer.handleIncoming(frame)
    })

    const original = new Uint8Array(128 * 10)
    crypto.getRandomValues(original)

    try {
      void sender.fileTransfer.sendFile('slow.bin', original, 'W1YB2').catch(() => {})

      await vi.waitFor(() => expect(failures).toHaveLength(1), { timeout: 6000 })

      // All six blocks arrived, more than the window measures, so the transfer was allowed to keep going
      // while it was making progress — and the stall it did report is the one that follows progress.
      expect(arrived.length).toBe(stallAfter)
      const failure = failures[0]!
      expect(failure.phase).toBe('transferring')
      expect(failure.reason).toMatch(/carried 6 block\(s\) .*and then stopped/)
      expect(failure.reason).toMatch(/within \d+s of the last block we received/)
      // The elapsed time is the window from the last block, not from the answer: a deadline armed once at
      // the answer fires four passes earlier, so the total is shorter than the delivery time plus the window.
      const fromLastBlock = Date.now() - arrived[stallAfter - 1]!
      expect(fromLastBlock).toBeGreaterThanOrEqual(idleMs)
      expect(fromLastBlock).toBeLessThan(idleMs + passMs * 3)
      expect(Date.now() - answeredAt).toBeGreaterThanOrEqual(idleMs + stallAfter * passMs)
    } finally {
      if (sessionId !== null) receiver.fileTransfer.cancelTransfer(sessionId)
    }
  }, 20000)

  // The same rule on the send side, where it is the one a field test most often needs: a link that is slow
  // but moving must not be ended by the idle window. With a pass time that puts the transfer past the
  // window, a deadline armed once at the start reports a working transfer as "the peer stopped answering"
  // while the peer answered every pass — which is the wrong diagnosis, because the peer was answering.
  it('lets a send that keeps making progress outlast the idle window', async () => {
    const sender = makeLinkedStation('W1YC1')
    const receiver = makeLinkedStation('W1YC2')
    const passMs = 250
    const blocks = { blockSizeBytes: 128, pipelineBlocks: 2 }
    sender.fileTransfer.setBlockParams(blocks)
    receiver.fileTransfer.setBlockParams(blocks)
    sender.fileTransfer.setHandshakeTiming({ minTimeoutMs: 250, idleTimeoutMs: 1000, timeoutFloorMs: 250, minRateBps: 100000 })
    receiver.fileTransfer.setHandshakeTiming({ minTimeoutMs: 250, idleTimeoutMs: 5000, timeoutFloorMs: 250, minRateBps: 100000 })

    const failures: FileTransferFailure[] = []
    sender.fileTransfer.setOnFailure((failure) => failures.push(failure))

    const passes: number[] = []
    sender.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== receiver.sessionMgr.getStation()) return
      if (frame.header.type === 5) passes.push(Date.now())
      await new Promise((resolve) => setTimeout(resolve, passMs))
      await receiver.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await receiver.fileTransfer.handleIncoming(frame)
    })
    receiver.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== sender.sessionMgr.getStation()) return
      await sender.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await sender.fileTransfer.handleIncoming(frame)
    })

    const original = new Uint8Array(128 * 10)
    crypto.getRandomValues(original)
    const startedAt = Date.now()

    await sender.fileTransfer.sendFile('moving.bin', original, 'W1YC2')

    // Ten blocks in a window of two is five passes, and at 250 ms per pass the transfer runs longer than
    // the window. It finished because progress kept re-arming the bound.
    expect(failures).toHaveLength(0)
    expect(passes.length).toBeGreaterThan(4)
    expect(Date.now() - startedAt).toBeGreaterThan(1000)
  }, 20000)

  it('retransmits a block lost on the air once per backoff, not once per answer', async () => {
    const stationA = makeLinkedStation('W1LLL')
    const stationB = makeLinkedStation('W1MMM')
    // `is_timeout()` has a 12 s floor for the first wait on a window, so a test that wants to
    // see several passes inside a short idle window has to lower the floor and the rate estimate:
    // with the real values a single pass is all that can happen in 600 ms, which is the correct
    // behaviour on a real link, not a bug.
    stationA.fileTransfer.setHandshakeTiming({
      minTimeoutMs: 100,
      idleTimeoutMs: 600,
      timeoutFloorMs: 100,
      minRateBps: 100000,
    })

    const failures: FileTransferFailure[] = []
    stationA.fileTransfer.setOnFailure((failure) => failures.push(failure))

    // The reference only re-sends its `outstanding` blocks when is_timeout() says the
    // window's time has elapsed; an answer that acks nothing clears waiting_for_ack and
    // zeros __attempts, it does not trigger a send. A wait that resolves on *any* frame
    // instead turns that into a busy loop: the promise chain never yields to the timer
    // queue, so the backoff never applies and the worker spins — seen as a process pinned
    // at 100% CPU reporting nothing. The count below is what distinguishes the two: a
    // spin loop sends hundreds of copies inside one idle window.
    // B cannot ack block 0 because it never received it — the same shape as the field
    // failure, where the peer reported a CRC-corrupt frame and answered with empty ACKs.
    let dataPasses = 0
    stationA.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationB.sessionMgr.getStation()) return
      if (frame.header.type === 4) {
        dataPasses++
        return
      }
      await stationB.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await stationB.fileTransfer.handleIncoming(frame)
    })
    stationB.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationA.sessionMgr.getStation()) return
      await stationA.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await stationA.fileTransfer.handleIncoming(frame)
    })

    stationB.fileTransfer.setOnOffer(() => {})
    const thrown = await stationA.fileTransfer.sendFile('lossy.bin', new Uint8Array([1, 2, 3]), 'W1MMM').catch(
      (err) => err,
    )

    expect(dataPasses).toBeGreaterThan(1)
    expect(dataPasses).toBeLessThanOrEqual(FILE_MAX_RETRIES + 2)
    // One report per stall: the callback is the single place a stall is written, so the row and the
    // Events line cannot get two wordings for the same fact.
    expect(failures).toHaveLength(1)
    expect(failures[0]!.reason).toMatch(/without ever acknowledging the block/)
    // The line has to say which of the two it is: an empty ACK proves the peer reads us,
    // silence proves it does not, and the two are fixed differently.
    expect(failures[0]!.reason).toMatch(/answered with an ACK that acks nothing/)
    expect(failures[0]!.reason).toMatch(/frame\(s\) arrived on this session/)
    // The block that was lost is the offer, and only the engine knows that: block 0 on the send side
    // is the offer, on the receive side it is the answer. The caller that created the row has the
    // sentence but not the phase, so the same fact has to travel with the error it catches.
    expect(failures[0]!.phase).toBe('offer-unacked')
    expect(thrown).toBeInstanceOf(FileTransferError)
    expect((thrown as FileTransferError).phase).toBe('offer-unacked')
    expect((thrown as FileTransferError).message).toBe(failures[0]!.reason)
  }, 20000)

  it('sends blocks of the configured size, the value the peer must be set to as well', async () => {
    const stationA = makeLinkedStation('W1BS1')
    const stationB = makeLinkedStation('W1BS2')

    // 128 is inside the reference's config UI range (32–4096, steps of 32) and is the size
    // that has a chance on a link which cannot carry a whole 1 KB block: a block is one
    // DDT2 frame, and on the D-STAR data channel that frame is split into ~29-byte TDAT
    // frames, all of which have to arrive for the CRC over the block to verify.
    stationA.fileTransfer.setBlockParams({ blockSizeBytes: 128 })

    const wireBlocks: number[] = []
    link(stationA, stationB, (_from, frame) => {
      // The offer is a data block too (block 0); only the file's own blocks are chunks.
      if (frame.header.type === 4 && frame.header.seq !== 0) wireBlocks.push(frame.data.byteLength)
    })

    stationB.fileTransfer.setOnOffer(() => {})

    // Random bytes so deflate cannot collapse the file into a single block.
    const original = new Uint8Array(2000)
    crypto.getRandomValues(original)
    await stationA.fileTransfer.sendFile('blocks.bin', original, 'W1BS2')

    expect(wireBlocks.length).toBeGreaterThan(4)
    expect(wireBlocks.every((len) => len <= 128)).toBe(true)
    expect(wireBlocks[0]).toBe(128)
  }, 20000)

  it('names the undecodable spans as the cause when the peer answers but its blocks never decode', async () => {
    const stationA = makeLinkedStation('W1CF1')
    const stationB = makeLinkedStation('W1CF2')
    // Both sides get the short bounds: A's send loop has to give up on its own, otherwise the
    // detached worker keeps running after the assertions and holds the test open.
    stationA.fileTransfer.setHandshakeTiming({ minTimeoutMs: 50, idleTimeoutMs: 1000 })
    stationB.fileTransfer.setHandshakeTiming({ minTimeoutMs: 50, idleTimeoutMs: 1000 })

    const failures: FileTransferFailure[] = []
    const localIds: Record<string, number> = {}
    stationB.fileTransfer.setOnFailure((failure) => failures.push(failure))

    // The shape the field link showed: the small request frames arrive every pass, the
    // ~1 KB data block never decodes. Attribution comes from the span's header, so the
    // count belongs to this transfer — and "the peer stopped answering" would be a lie,
    // because it kept answering.
    const forward = async (
      from: ReturnType<typeof makeLinkedStation>,
      to: ReturnType<typeof makeLinkedStation>,
      frame: DDT2Frame,
    ) => {
      if (frame.header.sessionId !== SESSION_CONTROL) {
        localIds[from.sessionMgr.getStation()] = frame.header.sessionId
      }
      await to.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await to.fileTransfer.handleIncoming(frame)
    }

    stationA.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationB.sessionMgr.getStation()) return
      if (frame.header.type === 4 && frame.header.seq !== 0) {
        stationB.fileTransfer.noteDecodeFailure(frame.header.sessionId, 'truncated')
        return
      }
      // Our answer is never acked here, so the watchdog stays in the loop and its cause is
      // read from the counters rather than from the timeout.
      if (frame.header.type === 1) return
      forward(stationA, stationB, frame)
    })
    stationB.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationA.sessionMgr.getStation()) return
      forward(stationB, stationA, frame)
    })

    stationB.fileTransfer.setOnOffer(() => {})
    // Not awaited: the send side fails on its own short idle bound, and the test only needs
    // B's cause line.
    void stationA.fileTransfer.sendFile('corrupt.bin', new Uint8Array([1, 2, 3]), 'W1CF2').catch(() => {})

    await vi.waitFor(() => expect(failures).toHaveLength(1), { timeout: 5000 })
    expect(failures[0]!.reason).toMatch(/could not be read \(truncated x\d+\)/)
    expect(failures[0]!.reason).toMatch(/lower the block size on both sides/)
    expect(failures[0]!.reason).toMatch(/arrived on this session/)
    // The receive side is the one that reports here, and the phase it reports is the one it was
    // sitting in when the watchdog fired: it had answered and was waiting for a block. Had this
    // been the offer that never decoded, the phase would be `offer-unacked` and the fix different.
    expect(failures[0]!.phase).toBe('awaiting-block')

    // Close both sides so no worker is left running when the test ends. Session ids are
    // directional, so each side is cancelled with its own id.
    const idA = localIds[stationA.sessionMgr.getStation()]
    const idB = localIds[stationB.sessionMgr.getStation()]
    if (idA !== undefined) stationA.fileTransfer.cancelTransfer(idA)
    if (idB !== undefined) stationB.fileTransfer.cancelTransfer(idB)
  }, 20000)
})

describe('block-size clamping (the reference config UI ranges)', () => {
  it('keeps the values inside the ranges a real D-RATS peer would accept', () => {
    // dratstransferspanel.py: add_numeric(32, 4096, 32) and add_numeric(1, 32)
    expect(clampBlocksize(1000)).toBe(992)
    expect(clampBlocksize(8)).toBe(32)
    expect(clampBlocksize(5000)).toBe(4096)
    expect(clampBlocksize(Number.NaN)).toBe(DEFAULT_FILE_BLOCK_SIZE)
    expect(clampPipelineBlocks(40)).toBe(32)
    expect(clampPipelineBlocks(0)).toBe(1)

    // stateful.py's hardlimit is 4096 / block_size with a floor of 2, so a big block
    // shrinks the window even when the configured pipeline is large.
    expect(windowBlocksFor(512, 8)).toBe(8)
    expect(windowBlocksFor(1024, 8)).toBe(4)
    expect(windowBlocksFor(4096, 32)).toBe(2)
  })
})

// stateful.py's `is_timeout()` is not a fixed number, and a single timeout constant cannot
// express both branches. The first wait for a window is an estimate from the rate measured over
// the round trip, with a 12 s floor; only after a request has gone unanswered does the schedule
// become `4 + attempts*4` seconds. The field log is the two branches read against each other:
// 2026-11-29 the peer kept answering, so the reference never left the floor branch and every
// pass was measured against the worst-case rate.
describe('the first wait for a window is the rate estimate, not the base timeout', () => {
  it('uses the 12 s floor until a window big enough to measure arrives, then the backoff', () => {
    const base = { floorMs: FILE_ACK_TIMEOUT_FLOOR_MS, minTimeoutMs: 4000, minRateBps: 80 }

    // A REQACK-sized window: the estimate is far below the floor, so the floor is what applies.
    // The reference labels its fallback "bps" but divides bytes by seconds, so the fallback is
    // 80 bytes/s; reading the label literally would make every wait 8x longer than the peer's.
    expect(windowWaitMsFor({ ...base, pendingWire: 60, rateBps: 0, attempt: 0 })).toBe(12000)

    // The same window once the estimate matters: 3200 bytes at 80 B/s is 40 s.
    expect(windowWaitMsFor({ ...base, pendingWire: 3200, rateBps: 0, attempt: 0 })).toBe(60000)

    // A measured rate replaces the fallback, but never below the floor.
    expect(windowWaitMsFor({ ...base, pendingWire: 4000, rateBps: 400, attempt: 0 })).toBe(15000)
    expect(windowWaitMsFor({ ...base, pendingWire: 1000, rateBps: 400, attempt: 0 })).toBe(12000)

    // From the second pass on it is the per-attempt schedule, whatever the rate is.
    expect(windowWaitMsFor({ ...base, pendingWire: 4000, rateBps: 400, attempt: 1 })).toBe(8000)
    expect(windowWaitMsFor({ ...base, pendingWire: 4000, rateBps: 400, attempt: 2 })).toBe(12000)

    // Only a round trip bigger than this changes the estimate, which is why the small frames
    // that arrived on the field link never shortened the peer's waits.
    expect(RATE_MEASURE_MIN_BYTES).toBe(300)
  })
})

// `queue_next()` is `out_limit + __full_acks`, clamped to [2, floor(4096/block_size)]. A fixed
// window cannot reproduce it, and a peer running the reference will not agree with one: the
// counter moves with whether an answer left blocks outstanding, not with the configured number.
describe('the dynamic window (__full_acks)', () => {
  it('applies the dynamic part and the reference clamps', () => {
    expect(windowLimitFor(512, 4, 0)).toBe(4)
    expect(windowLimitFor(512, 4, 3)).toBe(7)    // grown by answers that left blocks outstanding
    expect(windowLimitFor(512, 4, -2)).toBe(2)   // shrunk, never below the floor of 2
    expect(windowLimitFor(128, 1, 40)).toBe(32)  // the 4 KB hard limit at a small block size
  })

  // Two stations with a link that can be told which blocks arrive. `deliverData` false means the
  // peer receives the requests but no block, so every answer it can send acks nothing — the branch
  // that grows the window. Muting it afterwards is the branch that shrinks it, because a request
  // that has to be asked again takes the counter negative.
  async function runWindowTest(opts: {
    callsigns: [string, string]
    deliverData: boolean
    silenceAfterPasses: number | null
    unsilenceAfterPasses: number | null
    idleTimeoutMs: number
    partialStore: PartialFileStore | null
  }) {
    const stationA = makeLinkedStation(opts.callsigns[0])
    const stationB = makeLinkedStation(opts.callsigns[1])
    stationA.fileTransfer.setBlockParams({ blockSizeBytes: 128, pipelineBlocks: 2 })
    const fast = {
      // A 40 ms wait races the peer's empty-ACK delivery under parallel-suite load: if the
      // timeout fires first the pass counts as silent, the backoff kicks in, and the pass
      // sequence the tests pin below shifts. 250 ms leaves the ACK forty times its usual
      // delivery head start, so the sequence stays the one the protocol produces.
      minTimeoutMs: 250,
      idleTimeoutMs: opts.idleTimeoutMs,
      timeoutFloorMs: 250,
      minRateBps: 100000,
    }
    stationA.fileTransfer.setHandshakeTiming(fast)
    stationB.fileTransfer.setHandshakeTiming(fast)
    if (opts.partialStore) stationB.fileTransfer.setPartialStore(opts.partialStore)

    // `send_blocks()`'s `toack` is the window for the pass it is sending, and the REQACK payload is
    // exactly those block numbers — so the window in use on each pass is readable from the request
    // itself. Measuring the blocks put on the air instead gives the sums of the windows (2, 4, 7, 11)
    // and misses a pass that only re-asked for an ack, which is the branch that shrinks the window.
    const passSizes: number[] = []
    const passSeqs: number[][] = []
    const receivedByPeer: number[] = []
    const peerSessionIds: number[] = []
    // Two different kinds of loss, because they move the window in opposite directions: a request
    // that arrives but a block that does not (the peer can only answer with an ACK that acks
    // nothing), and a peer that receives nothing at all (nothing answers).
    let silent = false
    let dataDelivered = opts.deliverData

    const deliver = async (frame: DDT2Frame) => {
      await stationB.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await stationB.fileTransfer.handleIncoming(frame)
    }

    stationA.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationB.sessionMgr.getStation()) return

      if (frame.header.type === 4 && frame.header.seq !== 0) {
        if (!silent && dataDelivered) {
          receivedByPeer.push(frame.header.seq)
          await deliver(frame)
        }
        return
      }

      if (frame.header.type === 5) {
        passSizes.push(frame.data.length)
        passSeqs.push(Array.from(frame.data))
        if (opts.silenceAfterPasses !== null && passSizes.length >= opts.silenceAfterPasses) silent = true
        if (opts.unsilenceAfterPasses !== null && passSizes.length >= opts.unsilenceAfterPasses) {
          silent = false
          dataDelivered = true
        }
      }

      if (silent) return
      await deliver(frame)
    })

    stationB.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationA.sessionMgr.getStation()) return
      await stationA.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await stationA.fileTransfer.handleIncoming(frame)
    })

    stationB.fileTransfer.setOnOffer((_filename, _size, sessionId) => {
      peerSessionIds.push(sessionId)
    })

    return { stationA, stationB, passSizes, passSeqs, receivedByPeer, peerSessionIds }
  }

  it('grows past the configured pipeline while the peer keeps answering without taking blocks', async () => {
    const t = await runWindowTest({
      callsigns: ['W1WG1', 'W1WG2'],
      deliverData: false,
      silenceAfterPasses: null,
      unsilenceAfterPasses: null,
      idleTimeoutMs: 4000,
      partialStore: null,
    })

    const original = new Uint8Array(2000)
    crypto.getRandomValues(original)
    // The transfer cannot finish here: the peer answers every request and receives no block, so it
    // can only ever ack nothing. It ends on the idle bound, which is the point — the growth happened
    // while that was going on.
    await t.stationA.fileTransfer.sendFile('grow.bin', original, 'W1WG2').catch(() => {})

    expect(t.passSizes.length).toBeGreaterThan(5)
    // Measured per pass, as `send_blocks()` measures them. The first request can only be the offer,
    // because `queue_next()` fills the window from what `write()` has enqueued and the offer is the
    // only block in the queue at that moment; the file's blocks enter it after the handshake. The
    // offer's own ACK covers the whole window and takes `__full_acks` to -1, so the next pass is the
    // floor of 2 rather than pipeline 2 + growth, and the growth (+1 per answering pass) starts
    // after that.
    expect(t.passSizes.slice(0, 6)).toEqual([1, 2, 2, 3, 4, 5])
  }, 20000)

  it('shrinks below what is outstanding and keeps the taken-back blocks in the queue', async () => {
    const t = await runWindowTest({
      callsigns: ['W1WR1', 'W1WR2'],
      deliverData: false,
      silenceAfterPasses: 4,
      unsilenceAfterPasses: 8,
      idleTimeoutMs: 12000,
      partialStore: null,
    })

    const original = new Uint8Array(2000)
    crypto.getRandomValues(original)
    await t.stationA.fileTransfer.sendFile('requeue.bin', original, 'W1WR2')

    // Measured per pass, as the reference measures them: the first request is the offer alone
    // (`queue_next()` can only take what `write()` has enqueued), then the floor of 2 because the
    // offer's ack leaves `__full_acks` at -1, then +1 per answering pass — 2, 2, 3 before the peer
    // stops answering.
    expect(t.passSizes.slice(0, 4)).toEqual([1, 2, 2, 3])
    // The request that goes unanswered is the pass that shrinks the window, and `send_blocks()` sends
    // `send_reqack(self.waiting_for_ack)` before `__full_acks` is taken negative — so the re-ask still
    // carries the window it last asked for and the shrink shows up on the pass after it. A version that
    // shrank the request itself would look tidier and would not match what the reference puts on the
    // wire.
    expect(t.passSizes[3]).toBe(3)
    expect(t.passSizes[4]).toBe(3)
    expect(t.passSizes.slice(5, 8)).toEqual([2, 2, 2])

    // The window is smaller than the blocks already put on the air, so blocks were taken out of it.
    // `BlockQueue.requeue()` puts them back at the head instead of dropping them, which is only
    // visible at the end: the head of the window during the shrink is the earliest block, and the
    // taken-back tail is put on the air later — a version that dropped them could never finish.
    const headDuringShrink = t.passSeqs[5]!
    expect(headDuringShrink.length).toBe(2)
    const dataBlocks = new Set(t.passSeqs.slice(1).flat())
    expect(Math.min(...dataBlocks)).toBe(headDuringShrink[0]!)
    expect(dataBlocks.size).toBeGreaterThan(8)
    expect(new Set(t.receivedByPeer).size).toBe(dataBlocks.size)
    expect(t.peerSessionIds.length).toBe(1)
    expect(t.stationB.fileTransfer.getCompletedData(t.peerSessionIds[0]!)).toEqual(original)
  }, 20000)
})

// `<name>.part` is the compressed prefix a stalled download leaves behind. It has to be a byte slice
// of the same zlib stream, not a half-written file, because the stream can only be inflated once at
// the end — that is what makes a resume possible at all. On the field link, which carried ~120 bytes
// per attempt, no single session holds a whole file, so this is the only path that can finish one:
// the next session for the same name answers `RESUME:<offset>` and the sender streams the tail only.
describe('a resumed download (.part)', () => {
  function memoryStore() {
    const files = new Map<string, Uint8Array>()
    const store: PartialFileStore = {
      read: async (key) => files.get(key) ?? null,
      write: async (key, data) => {
        files.set(key, data)
      },
      remove: async (key) => {
        files.delete(key)
      },
    }
    return { files, store }
  }

  const fast = { minTimeoutMs: 40, idleTimeoutMs: 1500, timeoutFloorMs: 40, minRateBps: 100000 }

  it('answers RESUME:<offset>, streams only the missing bytes, and clears the part file at the end', async () => {
    const stationA = makeLinkedStation('W1RV1')
    const stationB = makeLinkedStation('W1RV2')
    stationA.fileTransfer.setBlockParams({ blockSizeBytes: 128, pipelineBlocks: 2 })
    stationA.fileTransfer.setHandshakeTiming(fast)
    stationB.fileTransfer.setHandshakeTiming(fast)

    const { files, store } = memoryStore()
    stationB.fileTransfer.setPartialStore(store)

    const answers: string[] = []
    const blocksPutOnAir: number[] = []
    let peerSessionId: number | null = null
    stationB.fileTransfer.setOnOffer((_filename, _size, sessionId) => {
      peerSessionId = sessionId
    })

    link(stationA, stationB, (from, frame) => {
      if (frame.header.sessionId === SESSION_CONTROL) return
      // The receiver's answer is an ordinary data block numbered 0; the sender's blocks are numbered
      // from 1 because its offer took block 0.
      if (from === stationB && frame.header.type === 4) answers.push(new TextDecoder().decode(frame.data))
      if (from === stationA && frame.header.type === 4 && frame.header.seq !== 0) {
        blocksPutOnAir.push(frame.data.byteLength)
      }
    })

    const original = new Uint8Array(2000)
    crypto.getRandomValues(original)
    const compressed = await deflate(original)
    const prefix = compressed.slice(0, 700)
    files.set('resume.bin.part', prefix)

    await stationA.fileTransfer.sendFile('resume.bin', original, 'W1RV2')

    expect(answers).toEqual([`RESUME:${prefix.byteLength}`])
    // The prefix the peer already holds is not put on the air again: only the tail is, which is the
    // whole point of the mechanism on a link that cannot carry a file in one session.
    expect(blocksPutOnAir.reduce((sum, n) => sum + n, 0)).toBe(compressed.byteLength - prefix.byteLength)
    // The prefix and the tail together are the stream the sender compressed, so it inflates to the file.
    expect(peerSessionId).not.toBeNull()
    expect(stationB.fileTransfer.getCompletedData(peerSessionId!)).toEqual(original)
    // `recv_file()` removes the part file after a successful write: a leftover prefix would make the
    // next session answer RESUME with an offset the peer cannot match, and the file would be written
    // with a duplicated head.
    expect(files.has('resume.bin.part')).toBe(false)
  }, 20000)

  // The two-session case, which is the field shape: a link that answers but cannot carry the whole
  // stream. Session 1 leaves its prefix behind, session 2 finishes the file from it. A version that
  // always answers "OK" — as this engine did before `acceptOffer()` could read the part store — could
  // not finish the file here, because the second session would start from 0 and get the same blocks.
  it('finishes a file across two sessions when the first one stalls', async () => {
    const stationA = makeLinkedStation('W1RX1')
    const stationB = makeLinkedStation('W1RX2')
    stationA.fileTransfer.setBlockParams({ blockSizeBytes: 128, pipelineBlocks: 2 })
    stationA.fileTransfer.setHandshakeTiming({ ...fast, idleTimeoutMs: 800 })
    stationB.fileTransfer.setHandshakeTiming({ ...fast, idleTimeoutMs: 800 })

    const { files, store } = memoryStore()
    stationB.fileTransfer.setPartialStore(store)

    const answers: string[] = []
    const peerSessionIds: number[] = []
    stationB.fileTransfer.setOnOffer((_filename, _size, sessionId) => {
      peerSessionIds.push(sessionId)
    })

    let deliveredDataBlocks = 0
    // The receiver's watchdog is a detached task, so its failure is not something a caller can catch:
    // the test has to wait for the callback to fire before reading the part file it left behind.
    const firstFailure = new Promise<FileTransferFailure>((resolve) => {
      stationB.fileTransfer.setOnFailure((failure) => resolve(failure))
    })

    // Session 1 is the field shape: the peer gets the offer and three blocks, then nothing reaches it,
    // so it keeps what it has and its watchdog fires. Session 2 is the same file on a link that
    // carries the blocks again, and it starts from the prefix instead of from 0.
    let session = 1
    const deliver = async (frame: DDT2Frame) => {
      await stationB.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await stationB.fileTransfer.handleIncoming(frame)
    }

    stationA.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationB.sessionMgr.getStation()) return

      if (session === 1) {
        // The control-channel frames have to reach the peer: without the negotiation the peer has
        // no session to answer for, so there is no receive-side watchdog to fire and no prefix to
        // leave behind — the test would hang instead of producing a cause.
        if (frame.header.sessionId === SESSION_CONTROL) {
          await deliver(frame)
          return
        }

        // The small request frames are what the reference's receiver answers with an ACK
        // (`recv_blocks()` acks only in answer to a REQACK), so the link has to carry them: the
        // peer can acknowledge the offer only because it was asked to. This is also the field
        // shape — the link delivered the ~10-byte REQACKs while the data block never arrived whole.
        if (frame.header.type === 5) {
          await deliver(frame)
          return
        }

        const isBlock = frame.header.type === 4
        const isOffer = isBlock && frame.header.seq === 0
        if (isBlock && (isOffer || deliveredDataBlocks < 3)) {
          if (!isOffer) deliveredDataBlocks += 1
          await deliver(frame)
        }
        // Data blocks past the third do not reach the peer, so it keeps what it has and its
        // watchdog fires; the sender keeps asking for an ack that can never come.
        return
      }

      await deliver(frame)
    })

    stationB.sessionMgr.setOutgoingCallback(async (frame: DDT2Frame) => {
      if (frame.header.destStation !== stationA.sessionMgr.getStation()) return
      if (frame.header.type === 4 && frame.header.seq === 0) answers.push(new TextDecoder().decode(frame.data))
      await stationA.sessionMgr.incoming(frame)
      if (frame.header.sessionId !== SESSION_CONTROL) await stationA.fileTransfer.handleIncoming(frame)
    })

    const original = new Uint8Array(2000)
    crypto.getRandomValues(original)
    const compressed = await deflate(original)

    await stationA.fileTransfer.sendFile('cross.bin', original, 'W1RX2').catch(() => {})
    const failure = await firstFailure
    // The cause is read-side wording, not a send-side timeout: the peer answered, then nothing arrived.
    // With part of the stream already in hand, the line has to say how much arrived before it stopped,
    // because that is what makes the next session's RESUME possible.
    expect(failure.reason).toContain('no data block from W1RX1')
    expect(failure.reason).toContain('the link carried 3 block(s)')
    expect(failure.reason).toContain('kept as the part file')
    // A stall that happened after real progress has to name the data phase, not the handshake one:
    // three blocks arrived before it stopped, so this is the fourth of the phases the issue lists and
    // the only one fixed by lowering the block size rather than by re-asking for the offer.
    expect(failure.phase).toBe('transferring')
    expect(answers.length).toBe(1)

    // `recv_file()` writes the prefix on a session that ends incomplete, which is the state the next
    // session reads. `persistPartial()` is fired from a detached task, so the write has to be awaited
    // rather than assumed.
    await vi.waitFor(() => expect(files.has('cross.bin.part')).toBe(true))
    const saved = files.get('cross.bin.part')!
    // The prefix the peer already holds is a slice of the compressed stream, not
    // a multiple of the block size — each block is the lesser of blockSize and what
    // remains of the zlib stream, so the part file length is `deliveredDataBlocks *
    // min(blockSize, remaining)`, which for this test (3 data blocks delivered before
    // the link stalls, each fitting in 128 bytes) equals `deliveredDataBlocks * 128`.
    expect(saved.byteLength).toBe(Math.min(deliveredDataBlocks * 128, compressed.byteLength))
    expect(saved).toEqual(compressed.slice(0, saved.byteLength))

    // Session 2: the same name, the link now carries the blocks. The answer is the offset the first
    // session left behind, and the completed file is the whole stream — prefix plus the tail.
    session = 2
    await stationA.fileTransfer.sendFile('cross.bin', original, 'W1RX2')

    expect(answers.length).toBe(2)
    expect(answers[0]).toBe('OK')
    expect(answers[1]).toBe(`RESUME:${saved.byteLength}`)
    expect(peerSessionIds.length).toBe(2)
    expect(stationB.fileTransfer.getCompletedData(peerSessionIds[1]!)).toEqual(original)
    // A completed download clears the part file, so a third session for the same name starts at 0.
    expect(files.has('cross.bin.part')).toBe(false)
  }, 30000)
})
