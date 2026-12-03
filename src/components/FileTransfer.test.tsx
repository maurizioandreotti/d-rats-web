// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { FileTransfer } from './FileTransfer'
import { useFileStore } from '../store/file-store'
import type { FileTransferEngine } from '../engine/file'
import type { RPCEngine } from '../engine/rpc'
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
