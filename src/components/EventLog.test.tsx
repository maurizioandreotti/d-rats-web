// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { EventLog } from './EventLog'
import { useEventStore } from '../store/event-store'
import { useFileStore } from '../store/file-store'
import { SessionManager } from '../engine/session-mgr'
import { makeControlLineWriter } from '../engine/control-line'
import {
  CONTROL_TYPE_ACK,
  SESSION_TYPE_FILEXFER,
  encodeSessionAck,
} from '../engine/control'
import { SESSION_CONTROL } from '../engine/ddt2'
import type { DDT2Frame } from '../types'

// The stores use zustand's persist middleware and this environment has no usable
// localStorage, so give the persist layer an in-memory one before the stores load.
vi.hoisted(() => {
  if (typeof globalThis.localStorage?.setItem !== 'function') {
    const data = new Map<string, string>()
    globalThis.localStorage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
      clear: () => data.clear(),
      key: (index: number) => Array.from(data.keys())[index] ?? null,
      get length() {
        return data.size
      },
    } as unknown as Storage
  }
})

// Issue #28: control-channel frames never reached this panel, so a negotiation could be read only in the
// Sniffer. The panel is tested through the engine that produces the lines — SessionManager → the writer the
// hook registers → the rows on screen — because the question a field test asks at 0% is answered by the text
// of the row, not by which callback fired.
function controlFrame(destStation: string, type: number, data: Uint8Array, sourceStation: string): DDT2Frame {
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

function wirePanelToEngine(): SessionManager {
  const sessionMgr = new SessionManager()
  sessionMgr.setStation('IZ2LXI-P')
  sessionMgr.setRetryTiming({ newSessionRetries: 1, newSessionRetryMsFirst: 5000 })
  sessionMgr.setOutgoingCallback(async () => {})
  sessionMgr.setOnControlFrame(
    makeControlLineWriter((text) => useEventStore.getState().addEvent({ time: Date.now(), text, type: 'frame' })),
  )
  return sessionMgr
}

function rowTexts(): string[] {
  return Array.from(document.querySelectorAll('.event-text')).map((el) => el.textContent ?? '')
}

describe('EventLog control-channel rows', () => {
  beforeEach(() => {
    useEventStore.getState().clearEvents()
    useFileStore.getState().clearTransfers()
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('shows that the peer answered a negotiation — the row that was missing in the 2026-12-04 capture', async () => {
    const sessionMgr = wirePanelToEngine()
    const negotiated = sessionMgr.startSession(SESSION_TYPE_FILEXFER, 'IZ2LXI', 'test.txt')

    // The two frames are read in the order the field log shows them: request at 15:55:34, answer at
    // 15:55:37. The panel sorts newest first, so the row that answers the question is the one on top.
    await vi.advanceTimersByTimeAsync(3459)
    await sessionMgr.incoming(controlFrame('IZ2LXI-P', CONTROL_TYPE_ACK, encodeSessionAck(4, 6), 'IZ2LXI'))
    await expect(negotiated).resolves.toBe(4)

    render(<EventLog />)

    // Each row answers one half of the question: what we asked for, and what came back. The pair is printed
    // because it is the id the data blocks travel on, so the row after this one ("block 0 not acknowledged")
    // reads as a link problem rather than a negotiation problem.
    expect(rowTexts()).toEqual([
      '[Control] ← IZ2LXI: ack, 4 → 6 — the peer answered our request',
      '[Control] → IZ2LXI: new-session request (file transfer) as session 4 — waiting for an answer',
    ])
  })

  it('reads as an unanswered negotiation when nothing comes back', async () => {
    const sessionMgr = wirePanelToEngine()
    const negotiated = sessionMgr.startSession(SESSION_TYPE_FILEXFER, 'IZ2LXI', 'test.txt')
    negotiated.catch(() => {})

    await vi.advanceTimersByTimeAsync(5000)
    await expect(negotiated).rejects.toThrow(/control-channel requests/)

    render(<EventLog />)

    // One row only, and it still names which side is waiting — the same shape as the other failure lines.
    expect(rowTexts()).toEqual([
      '[Control] → IZ2LXI: new-session request (file transfer) as session 4 — waiting for an answer',
    ])
  })

  it('writes exactly one row per control frame, so a negotiation is not counted twice', async () => {
    const sessionMgr = wirePanelToEngine()
    const negotiated = sessionMgr.startSession(SESSION_TYPE_FILEXFER, 'IZ2LXI', 'test.txt')

    await vi.advanceTimersByTimeAsync(10)
    await sessionMgr.incoming(controlFrame('IZ2LXI-P', CONTROL_TYPE_ACK, encodeSessionAck(4, 6), 'IZ2LXI'))
    await expect(negotiated).resolves.toBe(4)

    // A data frame on the negotiated session must not reach the control writer: its number-only `[Frame]`
    // line is a different fact, and the two rows would read as one negotiation happening twice.
    await sessionMgr.outgoing({
      header: {
        magic: 0x22,
        seq: 0,
        sessionId: 4,
        type: 4,
        checksum: 0,
        length: 0,
        sourceStation: 'IZ2LXI-P',
        destStation: 'IZ2LXI',
      },
      data: new Uint8Array(),
    })

    render(<EventLog />)
    expect(rowTexts()).toHaveLength(2)
  })
})
