import { describe, it, expect } from 'vitest'
import { formatTime, displayName, errorText, shortCause, rowState, phaseHint, stallLine, controlTypeName, controlLine } from './format'
import {
  CONTROL_TYPE_ACK,
  CONTROL_TYPE_END,
  SESSION_TYPE_FILEXFER,
  encodeNewSessionRequest,
  encodeSessionAck,
  encodeSessionEnd,
  newSessionControlType,
} from '../engine/control'
import { SESSION_CONTROL } from '../engine/ddt2'
import type { DDT2Frame } from '../types'

// The audit rule this test protects: a Config-panel field has to decide something. `showUtc` decides
// the clock every panel prints, so the panels have to go through this function rather than calling
// `toLocaleTimeString()` themselves — which is what made the checkbox do nothing.
describe('formatTime', () => {
  const sameInstant = new Date('2026-12-03T09:00:00Z').getTime()

  it('prints UTC when the option is on', () => {
    expect(formatTime(sameInstant, true)).toBe('09:00:00')
  })

  it('prints the local clock when the option is off', () => {
    // Only the clock changes, not the instant: the same timestamp is the same event in both.
    const local = formatTime(sameInstant, false)
    expect(local).toMatch(/^\d{2}:\d{2}:\d{2}$/)
    expect(local === formatTime(sameInstant, true)).toBe(
      new Date(sameInstant).getTimezoneOffset() === 0,
    )
  })
})

describe('displayName', () => {
  it('shows the configured name next to the callsign when there is one', () => {
    expect(displayName('IZ2LXI-P', 'Maurizio')).toBe('IZ2LXI-P (Maurizio)')
  })

  it('shows only the callsign when the name is empty', () => {
    // A config field that is empty must not become an empty parenthetical in the chat line.
    expect(displayName('IZ2LXI-P', '')).toBe('IZ2LXI-P')
  })
})

// Issue #22: the transfer row has to carry the fact that made it red, because the Files tab is the
// tab a field test reads while the transfer is running. These two functions are the whole difference
// between a row that says `error` and a row that says what happened.
describe('errorText', () => {
  it('keeps the message of a caught Error', () => {
    expect(errorText(new Error('RPC RPCDeleteFileJob to IW2LXI timed out after 30s'))).toBe(
      'RPC RPCDeleteFileJob to IW2LXI timed out after 30s',
    )
  })

  it('renders a non-Error as readable text rather than an object', () => {
    // The peer's refusal arrives as a string, not as an Error, and it is the fact the row has to show.
    expect(errorText('Access denied (Incorrect Password)')).toBe('Access denied (Incorrect Password)')
    expect(errorText(undefined)).toBe('undefined')
  })
})

describe('shortCause', () => {
  it('keeps the clause that names the fact and leaves the evidence in the title', () => {
    const cause =
      'no data block from IW2HJT within 90s of our answer (spans attributed to this session could not be read)'
    expect(shortCause(cause)).toBe('no data block from IW2HJT within 90s of our answer')
  })

  it('does not return an empty row when the cause begins with the evidence', () => {
    expect(shortCause('(truncated x1) one frame arrived on this session')).toBe(
      '(truncated x1) one frame arrived on this session',
    )
  })

  it('keeps the block number when the parenthesis is part of the fact, not the evidence', () => {
    // `block(s)` is the fact; the evidence is the group that follows. Cutting at the first parenthesis
    // in the string left the row reading "no progress on block" — a block named without a number.
    const cause = 'no progress on block(s) [0] for 90s (the peer stopped answering)'
    expect(shortCause(cause)).toBe('no progress on block(s) [0] for 90s')
  })
})

// Issue #26: a red row says something failed, not where. These three functions are what make a field
// test readable from one line — the row and the Events line read the same sentence because both go
// through them, so a wording cannot drift in one place and not the other.
describe('rowState', () => {
  it('shows the engine\'s word for a stopped transfer as the row\'s error', () => {
    expect(rowState('failed')).toBe('error')
  })

  it('leaves a phase the transfer is still in as its own name', () => {
    // Only the stopped case is renamed. A row that is still waiting has to show what it is waiting
    // for, otherwise the Files tab loses the state the Stop button is acting on.
    expect(rowState('awaiting-block')).toBe('awaiting-block')
    expect(rowState('offer-unacked')).toBe('offer-unacked')
    expect(rowState('transferring')).toBe('transferring')
  })
})

describe('phaseHint', () => {
  it('names what block 0 is on each side, because the same number is two different faults', () => {
    // Block 0 is the offer on the send side and our own "OK" on the receive side. A row that only
    // shows the block number reads as both, and the two are fixed differently.
    expect(phaseHint('offer-unacked')).toContain('offer block')
    expect(phaseHint('awaiting-block')).toContain('we answered')
    expect(phaseHint('offer-unacked')).not.toBe(phaseHint('awaiting-block'))
  })

  it('says the session is not established yet for a row that has no session', () => {
    expect(phaseHint('negotiating')).toContain('session not established')
    expect(phaseHint('awaiting-offer')).toContain('the peer has not sent the offer')
  })

  it('says nothing for a phase that is not waiting for anything', () => {
    // A row that is moving, finished or failed must not show a stall hint: the hint is only for a
    // transfer that is sitting on something.
    expect(phaseHint('transferring')).toBe('')
    expect(phaseHint('complete')).toBe('')
  })
})

describe('stallLine', () => {
  const fieldLine =
    'no progress on block(s) [0] for 90s (the peer stopped answering; what arrived here: IZ2LXI ' +
    'never answered the request for those blocks; we are sending 2 blocks of 32 bytes (configured ' +
    'pipeline 4) — check the peer\'s Block size)'

  it('puts the phase before the cause, so the row reads where it stopped', () => {
    expect(stallLine('offer-unacked', fieldLine)).toBe(`stalled in phase offer-unacked — ${fieldLine}`)
  })

  it('keeps the phase on the short row line, which is what a field test actually sees', () => {
    // The row shows the clause and puts the evidence in the title. If the phase were inside the
    // parentheses it would disappear from the row, which is where somebody is looking while the
    // transfer is running.
    expect(shortCause(stallLine('offer-unacked', fieldLine))).toBe(
      'stalled in phase offer-unacked — no progress on block(s) [0] for 90s',
    )
  })

  it('does not invent a phase for a failure the engine could not report', () => {
    // A session that never started or a folder that could not be read has no phase, and the row must
    // say the fact rather than claim a phase it was never in.
    expect(stallLine(undefined, 'Could not read "a.txt" from the shared folder')).toBe(
      'Could not read "a.txt" from the shared folder',
    )
  })
})

// Issue #28: the control channel is where a negotiation is decided, and its frames never reached the
// Events panel. A line that only carries `type=8` cannot be read, so the type has to come out as the
// action it stands for, and an ack has to carry the pair it carries — the two numbers that decide which
// session the data blocks travel on.
describe('controlTypeName', () => {
  it('names the action a control type number stands for', () => {
    expect(controlTypeName(newSessionControlType(SESSION_TYPE_FILEXFER))).toBe('new-session request (file transfer)')
    expect(controlTypeName(newSessionControlType(7))).toBe('new-session request (RPC)')
    expect(controlTypeName(CONTROL_TYPE_ACK)).toBe('ack')
    expect(controlTypeName(CONTROL_TYPE_END)).toBe('end-of-session')
    expect(controlTypeName(0)).toBe('control ping')
  })

  it('keeps the number when the session type is one it does not know', () => {
    // A peer can put any number on the wire. The line has to stay readable without inventing a name for
    // a session type this app does not have.
    expect(controlTypeName(newSessionControlType(9))).toBe('new-session request (session type 9)')
  })
})

describe('controlLine', () => {
  function controlFrame(type: number, data: Uint8Array, from: string, to: string): DDT2Frame {
    return {
      header: {
        magic: 0x22,
        seq: 0,
        sessionId: SESSION_CONTROL,
        type,
        checksum: 0,
        length: data.length,
        sourceStation: from,
        destStation: to,
      },
      data,
    }
  }

  it('reads in one line that the peer answered, the way the 2026-12-04 capture shows it', () => {
    const ack = controlFrame(CONTROL_TYPE_ACK, encodeSessionAck(4, 6), 'IZ2LXI', 'IZ2LXI-P')
    expect(controlLine(ack, 'incoming')).toBe('[Control] ← IZ2LXI: ack, 4 → 6 — the peer answered our request')
  })

  it('prints the same pair when we are the answering side, with the perspective flipped', () => {
    const ack = controlFrame(CONTROL_TYPE_ACK, encodeSessionAck(4, 6), 'IZ2LXI-P', 'IZ2LXI')
    expect(controlLine(ack, 'outgoing')).toBe('[Control] → IZ2LXI: ack, 4 → 6 — we answered their request')
  })

  it('shows the request we sent as a question still open', () => {
    const request = controlFrame(
      newSessionControlType(SESSION_TYPE_FILEXFER),
      encodeNewSessionRequest(4, 'test.txt'),
      'IZ2LXI-P',
      'IZ2LXI',
    )
    expect(controlLine(request, 'outgoing', 'Radio')).toBe(
      '[Control] → IZ2LXI: new-session request (file transfer) as session 4 — waiting for an answer via Radio',
    )
  })

  it('shows a request that came in as the peer asking us', () => {
    const request = controlFrame(
      newSessionControlType(SESSION_TYPE_FILEXFER),
      encodeNewSessionRequest(4, 'test.txt'),
      'IZ2LXI',
      'IZ2LXI-P',
    )
    expect(controlLine(request, 'incoming')).toBe(
      '[Control] ← IZ2LXI: new-session request (file transfer) as session 4 — the peer asked us',
    )
  })

  it('names an end-of-session by the id it closes', () => {
    const end = controlFrame(CONTROL_TYPE_END, encodeSessionEnd(6), 'IZ2LXI', 'IZ2LXI-P')
    expect(controlLine(end, 'incoming')).toBe('[Control] ← IZ2LXI: end-of-session for session 6')
  })

  it('reports an ack whose payload cannot be read as unreadable, not as a pair of undefined', () => {
    // A control frame cut short on the air still has to say what it is; `4 → undefined` would read as a
    // negotiation with a number that never existed.
    const truncated = controlFrame(CONTROL_TYPE_ACK, new Uint8Array([4]), 'IZ2LXI', 'IZ2LXI-P')
    expect(controlLine(truncated, 'incoming')).toBe('[Control] ← IZ2LXI: ack with no pair to read (1 byte(s))')
  })
})
