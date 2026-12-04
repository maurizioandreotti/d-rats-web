// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { RemoteBrowser } from './RemoteBrowser'
import { useEventStore } from '../store/event-store'
import { useRpcStore } from '../store/rpc-store'
import { useConfigStore } from '../store/config-store'
import type { RPCEngine } from '../engine/rpc'
import type { RemoteFileEntry } from '../types'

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

// Only the calls the Delete button makes are needed: no transport, no serial port, no
// real peer. What is under test is what the pane does with the answer, and with the
// absence of one — a refusal and a timeout are different facts and have to read as two
// different lines.
const deleteFile = vi.fn()
const listFiles = vi.fn(async (): Promise<RemoteFileEntry[]> => [])
const rpcRef = { current: { deleteFile, listFiles } as unknown as RPCEngine }

// The confirmation is what is under test in the whitelist cases: it is the only place the operator
// is told that the peer's answer depends on a setting we cannot change from here. The spy keeps the
// answer per test — the ones that check the wording cancel, so nothing goes on the air. Its argument
// is the message as the operator sees it, which is what these tests assert.
const confirmAnswer = { value: true }
const confirmSpy = vi.fn<(message: string) => boolean>(() => confirmAnswer.value)

function renderPanel() {
  render(
    <RemoteBrowser
      rpcRef={rpcRef}
      heardStations={['IW2HJT']}
      station="IW2HJT"
      onStationChange={() => {}}
      connectedPorts={[]}
      port=""
      onPortChange={() => {}}
    />,
  )
}

function selectFile(name: string) {
  useRpcStore.getState().setConnected('IW2HJT', [{ name, info: '1 B (2026-12-03 09:00:00)' }])
  renderPanel()
  fireEvent.click(screen.getByText(name))
}

describe('RemoteBrowser delete', () => {
  beforeEach(() => {
    deleteFile.mockReset()
    listFiles.mockResolvedValue([])
    useEventStore.getState().clearEvents()
    useRpcStore.getState().setDisconnected('IW2HJT')
    // The button asks for confirmation and for the password; both are answered here so the
    // test is about what happens after the request, not about the prompts.
    confirmAnswer.value = true
    confirmSpy.mockReset()
    useConfigStore.getState().updateConfig({ myCallsign: 'IZ2LXI' })
    vi.stubGlobal('confirm', confirmSpy)
    vi.stubGlobal('prompt', () => 'secret')
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('writes a line when the peer never answers, which is what a timeout looked like as nothing', async () => {
    deleteFile.mockRejectedValue(new Error('RPC RPCDeleteFileJob to IW2HJT timed out after 30s'))
    selectFile('old.log')
    fireEvent.click(screen.getByText('Delete'))
    await vi.waitFor(() => {
      const events = useEventStore.getState().events
      expect(events).toHaveLength(1)
      expect(events[0]!.text).toContain('timed out after 30s')
      expect(events[0]!.type).toBe('error')
    })
    expect(useEventStore.getState().events[0]!.text).toContain('Delete "old.log" on IW2HJT failed')
  })

  it('shows the peer refusal exactly as the peer worded it', async () => {
    deleteFile.mockResolvedValue({ ok: false, message: 'Access denied for IZ2LXI' })
    selectFile('old.log')
    fireEvent.click(screen.getByText('Delete'))
    await vi.waitFor(() => {
      expect(useEventStore.getState().events).toHaveLength(1)
      expect(useEventStore.getState().events[0]!.text).toBe(
        '[RPC] Delete "old.log" on IW2HJT failed: Access denied for IZ2LXI',
      )
    })
  })

  it('records an accepted delete and refreshes the listing from the peer', async () => {
    deleteFile.mockResolvedValue({ ok: true, message: 'File old.log deleted' })
    listFiles.mockResolvedValue([{ name: 'left.log', info: '2 B (2026-12-03 09:01:00)' }])
    selectFile('old.log')
    fireEvent.click(screen.getByText('Delete'))
    await vi.waitFor(() => {
      expect(deleteFile).toHaveBeenCalledWith('IW2HJT', 'old.log', 'secret', undefined)
      const events = useEventStore.getState().events
      expect(events).toHaveLength(1)
      expect(events[0]!.text).toContain('accepted: File old.log deleted')
      expect(useRpcStore.getState().listings['IW2HJT']!.files.map((f) => f.name)).toEqual(['left.log'])
    })
  })

  it('names the peer allow list the callsign has to be on, in the confirmation the operator reads', async () => {
    deleteFile.mockResolvedValue({ ok: false, message: 'Access denied for IZ2LXI' })
    selectFile('old.log')
    fireEvent.click(screen.getByText('Delete'))

    const message = confirmSpy.mock.calls[0]![0]
    // The gate is the peer's own setting, so the line has to say where it lives rather than
    // implying a button here can satisfy it.
    expect(message).toContain('"Allow files delete from"')
    expect(message).toContain('on the peer')
    expect(message).toContain('IZ2LXI')
    // And the refusal it produces when the entry is missing, which is the sentence that turns
    // "the Delete button does nothing" into a missing list entry.
    expect(message).toContain('Access denied for IZ2LXI')
    expect(deleteFile).toHaveBeenCalled()
  })

  it('names the callsign as the peer compares it, which is the 8-byte header field and not the panel value', () => {
    // Cancelled on purpose: a wording test must not put a delete request on the air.
    confirmAnswer.value = false
    useConfigStore.getState().updateConfig({ myCallsign: 'IZ2LXI-PPP' })
    selectFile('old.log')
    fireEvent.click(screen.getByText('Delete'))

    const message = confirmSpy.mock.calls[0]![0]
    expect(message).toContain('first 8 bytes')
    expect(message).toContain('"IZ2LXI-P"')
    expect(deleteFile).not.toHaveBeenCalled()
  })

  it('says a blank callsign can never be matched, instead of asking for a delete that can only be refused', () => {
    confirmAnswer.value = false
    useConfigStore.getState().updateConfig({ myCallsign: '' })
    selectFile('old.log')
    fireEvent.click(screen.getByText('Delete'))

    expect(confirmSpy.mock.calls[0]![0]).toContain('Your callsign is not configured')
    expect(deleteFile).not.toHaveBeenCalled()
  })
})
