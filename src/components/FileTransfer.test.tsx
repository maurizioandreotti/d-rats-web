// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { FileTransfer } from './FileTransfer'
import { useFileStore } from '../store/file-store'
import { useConfigStore } from '../store/config-store'
import type { FileTransferEngine } from '../engine/file'
import type { RPCEngine } from '../engine/rpc'
import type { SerialConfig } from '../types'
import { shortCause } from '../utils/format'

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

// Only the calls the row makes are needed. No transport, no serial port, no real peer: what is
// under test is what the Files tab shows while a transfer is running, which is the tab a field test
// reads without opening Events.
const cancelTransfer = vi.fn()
const fileRef = { current: { cancelTransfer } as unknown as FileTransferEngine }
const rpcRef = { current: {} as unknown as RPCEngine }

describe('the transfer row and its cause', () => {
  beforeEach(() => {
    cancelTransfer.mockReset()
    useFileStore.getState().clearTransfers()
  })

  afterEach(() => {
    cleanup()
  })

  it('shows the fact the engine produced, not only the word error', () => {
    const cause =
      'no data block from IW2HJT within 90s of our answer (spans attributed to this session could ' +
      'not be read (frame arrived cut short), so the link is not carrying whole blocks)'
    useFileStore.getState().addTransfer({
      id: 'row-1',
      sessionId: 5,
      filename: 'test.txt',
      size: 27,
      transferred: 0,
      direction: 'receive',
      state: 'error',
      station: 'IW2HJT',
      timestamp: 1,
      cause,
    })

    render(<FileTransfer fileRef={fileRef} rpcRef={rpcRef} />)

    // The row keeps the readable clause, and the whole sentence stays available: a long engine line
    // cannot be read on a narrow row, but dropping it would put the fact only in Events.
    const row = screen.getByTitle(cause)
    expect(row.textContent).toBe(shortCause(cause))
    expect(row.textContent).not.toContain('spans attributed')
  })

  // Issue #26: two stalls that both show 0% and `Error` are not the same fault. Block 0 is the offer
  // on the send side and our own answer on the receive side, so the row has to carry the phase the
  // engine was in when the wait fired — that is the only thing that tells an operator which of the
  // two to fix. The same field cause is used for both rows on purpose: what differs is the phase.
  it('names the phase a red row stopped in, so the same block number is not read as one fault', () => {
    const cause =
      'no progress on block(s) [0] for 90s (the peer stopped answering; what arrived here: IZ2LXI ' +
      'never answered the request for those blocks)'

    useFileStore.getState().addTransfer({
      id: 'row-send',
      sessionId: 7,
      filename: 'test.txt',
      size: 22,
      transferred: 0,
      direction: 'send',
      state: 'error',
      station: 'IZ2LXI',
      timestamp: 1,
      cause,
      failedPhase: 'offer-unacked',
    })
    useFileStore.getState().addTransfer({
      id: 'row-recv',
      sessionId: 8,
      filename: 'out.bin',
      size: 22,
      transferred: 0,
      direction: 'receive',
      state: 'error',
      station: 'IZ2LXI',
      timestamp: 1,
      cause,
      failedPhase: 'awaiting-block',
    })

    render(<FileTransfer fileRef={fileRef} rpcRef={rpcRef} />)

    // The phase is the first thing on the row, so it survives the clause being cut: the evidence is
    // in the title, and the phase has to be on the part a field test reads.
    expect(screen.getByTitle(`stalled in phase offer-unacked — ${cause}`).textContent).toBe(
      'stalled in phase offer-unacked — no progress on block(s) [0] for 90s',
    )
    expect(screen.getByText('the peer has not received the offer block')).toBeTruthy()

    expect(screen.getByTitle(`stalled in phase awaiting-block — ${cause}`).textContent).toBe(
      'stalled in phase awaiting-block — no progress on block(s) [0] for 90s',
    )
    expect(screen.getByText('we answered "OK"; nothing has come back from the peer yet')).toBeTruthy()
  })

  it('shows the cause alone for a failure the engine had no phase for', () => {
    // A session that never started or a folder that could not be read is not a stalled transfer, so
    // the row must not claim a phase it was never in.
    const cause = 'Could not read "a.txt" from the shared folder'
    useFileStore.getState().addTransfer({
      id: 'row-no-phase',
      sessionId: -1,
      filename: 'a.txt',
      size: 5,
      transferred: 0,
      direction: 'send',
      state: 'error',
      station: 'IZ2LXI',
      timestamp: 1,
      cause,
    })

    render(<FileTransfer fileRef={fileRef} rpcRef={rpcRef} />)

    expect(screen.getByTitle(cause).textContent).toBe(cause)
    expect(screen.queryByText((_, element) => element?.className === 'transfer-hint')).toBeNull()
  })

  it('records a Stop as our own action, so a red row does not read as a peer that stopped answering', () => {
    useFileStore.getState().addTransfer({
      id: 'row-2',
      sessionId: 6,
      filename: 'out.bin',
      size: 512,
      transferred: 128,
      direction: 'send',
      state: 'transferring',
      station: 'IZ2LXI',
      timestamp: 1,
    })

    render(<FileTransfer fileRef={fileRef} rpcRef={rpcRef} />)
    fireEvent.click(screen.getByText('Stop'))

    const row = useFileStore.getState().transfers[0]!
    expect(cancelTransfer).toHaveBeenCalledWith(6)
    expect(row.state).toBe('error')
    expect(row.cause).toBe('stopped by the operator')
  })
})

// What the pacing paragraph says for a given port. The numbers on screen have to be the numbers the write
// loop uses, and the sentence has to name which of the two physical parts it is waiting for — a line that
// only prints one number is the reason the field test read the wrong link as the limit.
describe('the write pacing line', () => {
  function pacingLine(): string {
    const el = screen.getByText((_, element) => element?.className === 'help-text' && element.textContent?.startsWith('Write pacing'))
    return el.textContent ?? ''
  }

  function serial(over: Partial<SerialConfig> = {}): SerialConfig {
    return {
      baudRate: 9600,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      flowControl: 'xon/xoff',
      chunkBytes: 8,
      chunkPauseMs: 10,
      airBitsPerSec: 1200,
      ixany: true,
      ...over,
    }
  }

  beforeEach(() => {
    useConfigStore.getState().resetConfig()
  })

  afterEach(() => {
    cleanup()
  })

  it('names the air time as the part that binds, not the serial drain', () => {
    render(<FileTransfer fileRef={fileRef} rpcRef={rpcRef} />)
    const line = pacingLine()

    // 8 bytes is 8 ms at 9600 8N1 and 53 ms on the data channel at 1200 bit/s, so the wait is 63 ms. The
    // row has to say both, otherwise an operator reading it thinks the port is what the loop is waiting for.
    expect(line).toContain('Write pacing for Radio: 8 bytes per write, then 63 ms')
    expect(line).toContain('Serial part 8 ms at 9600 8N1; air part 53 ms at 1200 bit/s, which is the part that binds here')
  })

  it('names the serial part when the assumed air rate is faster than the port', () => {
    useConfigStore.getState().updatePort(0, { serial: serial({ airBitsPerSec: 128000 }) })
    render(<FileTransfer fileRef={fileRef} rpcRef={rpcRef} />)
    const line = pacingLine()

    // At 128000 bit/s the same piece is 1 ms of air, so the port's 8 ms is what decides the wait: the
    // line has to name that one instead, and the total is the one the loop sleeps.
    expect(line).toContain('then 18 ms')
    expect(line).toContain('air part 1 ms at 128000 bit/s, which is not enough to bind here')
  })

  it('with the air part turned off the wait is the serial drain plus the pause', () => {
    useConfigStore.getState().updatePort(0, { serial: serial({ airBitsPerSec: 0 }) })
    render(<FileTransfer fileRef={fileRef} rpcRef={rpcRef} />)

    // 0 is the setting for a link with no data channel, so the line cannot claim an air time.
    expect(pacingLine()).toContain('air part 0 ms at 0 bit/s, which is not enough to bind here')
    expect(pacingLine()).toContain('then 18 ms')
  })

  it('does not print a pacing line for a port with no framing', () => {
    // A ratflector port has no baud rate and no data channel: a line that printed a drain time for it
    // would describe a link the app is not writing to.
    useConfigStore.getState().updateConfig({
      ports: [
        {
          enabled: true,
          type: 'ratflector',
          settings: '',
          sniff: false,
          raw: false,
          name: 'RAT',
          ratflector: { host: 'sewx.ratflector.com', port: 9000, callsign: '', password: '' },
        },
      ],
    })
    render(<FileTransfer fileRef={fileRef} rpcRef={rpcRef} />)
    expect(screen.queryByText((_, element) => element?.className === 'help-text' && element.textContent?.startsWith('Write pacing'))).toBeNull()
  })
})
