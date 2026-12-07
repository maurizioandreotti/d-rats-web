import { describe, it, expect } from 'vitest'
import { formatTime, displayName, errorText, shortCause, rowState, phaseHint, stallLine } from './format'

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
