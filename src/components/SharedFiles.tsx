import { useCallback, useRef, useState } from 'react'
import { useLocalFilesStore } from '../store/local-files-store'
import { useFileStore } from '../store/file-store'
import { useConfigStore } from '../store/config-store'
import { useEventStore } from '../store/event-store'
import { isSupported, readFolderFile } from '../engine/local-files'
import { errorText, formatFileSize, rowState } from '../utils/format'
import { FileTransferError } from '../engine/file'
import type { FileTransferEngine } from '../engine/file'

interface SharedFilesProps {
  fileRef: React.MutableRefObject<FileTransferEngine | null>
  station: string
}

export function SharedFiles({ fileRef, station }: SharedFilesProps) {
  const handle = useLocalFilesStore((s) => s.handle)
  const folderName = useLocalFilesStore((s) => s.folderName)
  const permission = useLocalFilesStore((s) => s.permission)
  const files = useLocalFilesStore((s) => s.files)
  const loading = useLocalFilesStore((s) => s.loading)
  const error = useLocalFilesStore((s) => s.error)
  const pick = useLocalFilesStore((s) => s.pick)
  const reconnect = useLocalFilesStore((s) => s.reconnect)
  const refresh = useLocalFilesStore((s) => s.refresh)
  const addFile = useLocalFilesStore((s) => s.addFile)
  const removeFile = useLocalFilesStore((s) => s.removeFile)
  // The path recorded in Config → File Transfer. The handle itself never exposes
  // an absolute path, so this is the only path the page can show.
  const fileTransferPath = useConfigStore((s) => s.config.fileTransferPath)

  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [uploading, setUploading] = useState(false)
  const addInputRef = useRef<HTMLInputElement>(null)
  const { addTransfer, updateTransfer } = useFileStore()

  const toggleSelected = useCallback((name: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }, [])

  const handleAdd = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const picked = Array.from(e.target.files ?? [])
      e.target.value = ''
      for (const f of picked) {
        await addFile(f.name, new Uint8Array(await f.arrayBuffer()))
      }
    },
    [addFile],
  )

  const handleDelete = useCallback(async () => {
    if (selected.size === 0) return

    const names = [...selected]
    const question =
      names.length === 1
        ? `Delete "${names[0]}" from the shared folder? This cannot be undone.`
        : `Delete ${names.length} files from the shared folder? This cannot be undone.`
    if (!window.confirm(question)) return

    for (const name of names) await removeFile(name)
    setSelected(new Set())
  }, [selected, removeFile])

  const handleUpload = useCallback(async () => {
    if (!handle || selected.size !== 1 || !station || !fileRef.current) return
    const [filename] = [...selected]
    setUploading(true)
    let id: string | null = null
    try {
      const data = await readFolderFile(handle, filename!)
      if (!data) throw new Error(`Could not read "${filename}" from the shared folder`)

      id = crypto.randomUUID()
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[File] Negotiating session with ${station} for "${filename!}"`,
        type: 'frame',
      })
      addTransfer({ id, sessionId: -1, filename: filename!, size: data.byteLength, transferred: 0, direction: 'send', state: 'negotiating', station, timestamp: Date.now() })
      await fileRef.current.sendFile(filename!, data, station, (sessionId, compressedSize) => {
        console.log('[SharedFiles] onSessionId:', { sessionId, compressedSize, id })
        // Only the session id and the compressed size are known at this point.
        // The phase is reported by the engine, so the row cannot claim the peer
        // has answered before anything has been acknowledged.
        updateTransfer(id!, { sessionId, ...(compressedSize !== undefined ? { size: compressedSize } : {}) })
      })
    } catch (err) {
      // A stall inside the engine is reported by the engine, which is the only place that knows the
      // phase it stalled in; the row and the Events line are written there, so writing them again here
      // would put two wordings for the same fact in the same session. What is left for this catch is
      // what the engine could not report: a session that never started, or a file that could not be
      // read from the folder.
      if (!(err instanceof FileTransferError)) {
        const cause = errorText(err)
        if (id) updateTransfer(id, { state: rowState('failed'), timestamp: Date.now(), cause })
        useEventStore.getState().addEvent({
          time: Date.now(),
          text: `[File] Upload to ${station} failed: ${cause}`,
          type: 'frame',
        })
      }
    } finally {
      setUploading(false)
    }
  }, [handle, selected, station, fileRef, addTransfer, updateTransfer])

  if (!isSupported()) {
    return (
      <div className="file-pane">
        <h3>Local</h3>
        <p className="empty-state">
          Your browser doesn't support picking a local folder (File System Access API). Try Chrome or Edge.
        </p>
      </div>
    )
  }

  if (!folderName) {
    return (
      <div className="file-pane">
        <h3>Local</h3>
        <p className="empty-state">Choose the folder you want to share with other stations.</p>
        <button className="btn btn-sm btn-primary" onClick={() => void pick()}>Choose Folder…</button>
      </div>
    )
  }

  if (permission === 'needs-permission') {
    return (
      <div className="file-pane">
        <h3>Local</h3>
        <p className="empty-state">Reconnect to "{folderName}" to continue sharing it.</p>
        <button className="btn btn-sm btn-primary" onClick={() => void reconnect()}>Reconnect</button>
      </div>
    )
  }

  return (
    <div className="file-pane">
      <div className="file-pane-header">
        <h3>Local</h3>
        <div className="file-pane-toolbar">
          <button className="btn btn-sm" onClick={() => void refresh()} disabled={loading}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
          <button className="btn btn-sm btn-danger-outline" onClick={handleDelete} disabled={selected.size === 0}>
            Delete
          </button>
          <button
            className="btn btn-sm btn-primary"
            onClick={handleUpload}
            disabled={selected.size !== 1 || !station || uploading}
            title={!station ? 'Select a station on the right first' : undefined}
          >
            {uploading ? 'Uploading…' : 'Upload'}
          </button>
        </div>
      </div>
      {folderName && (
        <div className="folder-path-row">
          <span className="folder-path-label">Shared folder:</span>
          <span className="folder-path" title={fileTransferPath || 'Browser security prevents access to the full absolute path'}>
            {fileTransferPath || folderName}
            {!fileTransferPath && (
              <span className="path-note"> (full path hidden by browser — record it in Config)</span>
            )}
          </span>
          <button
            className="btn btn-xs btn-secondary"
            onClick={() => navigator.clipboard.writeText(fileTransferPath || folderName)}
            title="Copy path"
          >
            Copy
          </button>
        </div>
      )}
      <p className="help-text">
        <button className="btn-link" onClick={() => addInputRef.current?.click()}>+ Add file to folder</button>
        <input ref={addInputRef} type="file" multiple hidden onChange={handleAdd} />
      </p>

      {error && <p className="empty-state">{error}</p>}
      {!error && files.length === 0 && <p className="empty-state">This folder is empty.</p>}

      {files.length > 0 && (
        <table className="file-table">
          <thead>
            <tr>
              <th></th>
              <th>Filename</th>
              <th>Size</th>
              <th>Date</th>
            </tr>
          </thead>
          <tbody>
            {files.map((f) => (
              <tr key={f.name} className={selected.has(f.name) ? 'selected' : ''} onClick={() => toggleSelected(f.name)}>
                <td><input type="checkbox" checked={selected.has(f.name)} onChange={() => toggleSelected(f.name)} onClick={(e) => e.stopPropagation()} /></td>
                <td>{f.name}</td>
                <td>{formatFileSize(f.size)}</td>
                <td>{new Date(f.lastModified).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
