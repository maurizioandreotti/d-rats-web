import { describe, it, expect } from 'vitest'
import { formatTime, displayName } from './format'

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
