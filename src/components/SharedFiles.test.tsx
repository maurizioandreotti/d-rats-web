// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { SharedFiles } from './SharedFiles'
import { FileTransferError } from '../engine/file'
import type { FileTransferEngine } from '../engine/file'
import type { FileTransferFailure } from '../types'
import { useFileStore } from '../store/file-store'
import { useEventStore } from '../store/event-store'
import { useLocalFilesStore } from '../store/local-files-store'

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

  // `isSupported()` is the pane's gate for the File System Access API, which jsdom does not
  // implement; without this the render stops at "Your browser doesn't support picking a folder"
  // and the upload path this test is about never runs.
  const w = globalThis.window as unknown as Record<string, unknown>
  if (typeof w.showDirectoryPicker === 'undefined') w.showDirectoryPicker = () => {}
})

// No serial port, no real peer: what is under test is which facts this pane writes for itself and
// which it leaves to the engine. `report` stands for the callback the hook registers on the engine —
// the engine's own way of saying where a stall happened.
function engineStub(report: (failure: FileTransferFailure) => void, err: Error) {
  return {
    sendFile: async (_filename: string, _data: Uint8Array, station: string) => {
      // The engine reports the phase it was in, which a caller catching an error cannot know.
      if (err instanceof FileTransferError) report({ sessionId: 5, station, phase: err.phase, reason: err.message })
      throw err
    },
  } as unknown as FileTransferEngine
}

function readableFolder(name: string) {
  return {
    name,
    getFileHandle: async (file: string) => ({
      name: file,
      getFile: async () => ({ name: file, size: 5, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4, 5]) }),
    }),
  } as unknown as FileSystemDirectoryHandle
}

describe('what the Local pane writes and what it leaves to the engine', () => {
  beforeEach(() => {
    useFileStore.getState().clearTransfers()
    useEventStore.getState().clearEvents()
    useLocalFilesStore.setState({
      handle: readableFolder('test'),
      folderName: 'test',
      permission: 'granted',
      files: [{ name: 'a.txt', size: 5, lastModified: 1 }],
      loading: false,
      error: '',
    })
  })

  afterEach(() => {
    cleanup()
  })

  async function upload(fileRef: FileTransferEngine) {
    render(<SharedFiles fileRef={{ current: fileRef }} station="IZ2LXI" />)
    fireEvent.click(screen.getByText('a.txt'))
    fireEvent.click(screen.getByText('Upload'))
    await waitFor(() => expect(useEventStore.getState().events.length).toBeGreaterThan(0))
  }

  it('leaves a stall the engine reported to the engine, so one stall is written once', async () => {
    const reported: FileTransferFailure[] = []
    await upload(
      engineStub(
        (failure) => reported.push(failure),
        new FileTransferError('no progress on block(s) [0] for 90s (the peer stopped answering)', 'offer-unacked'),
      ),
    )

    expect(reported).toHaveLength(1)
    expect(reported[0]!.phase).toBe('offer-unacked')

    // The engine knows the phase; this pane only catches the sentence. Writing a row and a line here as
    // well would put two wordings for the same fact in the same session, so the pane stays quiet when
    // the error is one the engine already reported — the only line here is the one it wrote before the
    // transfer started, and the row is left as the engine's report will show it.
    expect(useEventStore.getState().events.map((e) => e.text)).toEqual(['[File] Negotiating session with IZ2LXI for "a.txt"'])
    const row = useFileStore.getState().transfers[0]!
    expect(row.state).toBe('negotiating')
    expect(row.cause).toBeUndefined()
  })

  it('still writes what the engine could not report — a session that never started', async () => {
    // Nothing was on the wire, so there is no phase to name: the row has to show the fact rather than
    // claim a phase it was never in. This is the only case left for this catch, because a stall inside
    // the engine is reported there.
    const reported: FileTransferFailure[] = []
    await upload(engineStub((failure) => reported.push(failure), new Error('Session with IZ2LXI could not be established')))

    expect(reported).toHaveLength(0)
    const row = useFileStore.getState().transfers[0]!
    expect(row.state).toBe('error')
    expect(row.failedPhase).toBeUndefined()
    expect(row.cause).toBe('Session with IZ2LXI could not be established')
    expect(useEventStore.getState().events.map((e) => e.text)).toEqual([
      '[File] Negotiating session with IZ2LXI for "a.txt"',
      '[File] Upload to IZ2LXI failed: Session with IZ2LXI could not be established',
    ])
  })

  it('does not write a row for a file that could not be read, because there is no transfer to mark', async () => {
    // The pane reads the file before it creates the row, so a folder that cannot be read has nothing to
    // mark red: the fact belongs in the event log only, and no row claiming a failed transfer appears.
    const unreadable = {
      name: 'test',
      getFileHandle: async () => {
        throw new Error('permission revoked')
      },
    } as unknown as FileSystemDirectoryHandle
    useLocalFilesStore.setState({ handle: unreadable })

    const reported: FileTransferFailure[] = []
    await upload(engineStub((failure) => reported.push(failure), new Error('Could not read "a.txt" from the shared folder')))

    expect(reported).toHaveLength(0)
    expect(useFileStore.getState().transfers).toHaveLength(0)
    expect(useEventStore.getState().events.map((e) => e.text)).toEqual([
      '[File] Upload to IZ2LXI failed: Could not read "a.txt" from the shared folder',
    ])
  })
})
