import { useCallback, useRef, useEffect } from 'react'
import type { PortConfig } from '../types'
import { SessionManager } from '../engine/session-mgr'
import { ChatEngine } from '../engine/chat'
import { FileTransferEngine, blockParamsFromConfig } from '../engine/file'
import { RPCEngine, formatFileListInfo, JOB_FILE_LIST } from '../engine/rpc'
import { isValidCallsign } from '../engine/callsign'
import { makeControlLineWriter } from '../engine/control-line'
import { parseGps } from '../engine/gps'
import { TransportManager } from '../engine/transport-manager'
import { SESSION_CONTROL, SESSION_CHAT, SESSION_RPC, SESSION_POSITION } from '../engine/ddt2'
import { useChatStore } from '../store/chat-store'
import { usePingStore } from '../store/ping-store'
import { useStationStore } from '../store/station-store'
import { useFileStore } from '../store/file-store'
import { useLocalFilesStore } from '../store/local-files-store'
import { readFolderFile, partialStoreFor } from '../engine/local-files'
import { useConfigStore } from '../store/config-store'
import { useEventStore } from '../store/event-store'
import type { DDT2Frame } from '../types'
import { StationStatus } from '../types'
import { rowState, stallLine } from '../utils/format'

export function useDratsEngine() {
  const transportMgrRef = useRef<TransportManager | null>(null)
  const sessionMgrRef = useRef<SessionManager | null>(null)
  const chatRef = useRef<ChatEngine | null>(null)
  const fileRef = useRef<FileTransferEngine | null>(null)
  const rpcRef = useRef<RPCEngine | null>(null)
  const initializedRef = useRef(false)

  const addChatMessage = useChatStore((s) => s.addMessage)
  const addPing = usePingStore((s) => s.addPing)
  const { updateStation, setStationPosition } = useStationStore()
  const { addTransfer, updateTransfer } = useFileStore()
  const config = useConfigStore((s) => s.config)

  const handleFrame = useCallback(
    async (frame: DDT2Frame, portName: string) => {
      // A frame whose source station doesn't look like a real callsign is
      // almost certainly corrupted (e.g. a checksum-mismatched frame that
      // still decoded "successfully") — don't let it pollute heard-station
      // tracking or get attributed as a real sender downstream.
      if (!isValidCallsign(frame.header.sourceStation)) return

      const sessionMgr = sessionMgrRef.current
      if (sessionMgr) {
        sessionMgr.heardOnPort(frame.header.sourceStation, portName)
        await sessionMgr.incoming(frame)
      }

      useStationStore.getState().updateStation(frame.header.sourceStation, {
        lastHeard: Date.now(),
      })

      const { sessionId } = frame.header
      // The control line was already written by `setOnControlFrame` when `incoming()` ran the FSM, so
      // nothing is added here — and the number-only `[Frame]` line would read as a second fact for the
      // same negotiation.
      if (sessionId === SESSION_CONTROL) return

      // The peer's negotiated session ID may collide with our fixed IDs (e.g.
      // SESSION_POSITION=7, or even SESSION_CHAT=1 / SESSION_RPC=2 in rare
      // cases). Look up the session manager for any negotiated session whose
      // remoteId matches, and if found, rewrite the frame's sessionId to our
      // local ID so the target engine can find the transfer in its bookkeeping.
      const negotiatedSession = sessionMgrRef.current?.getSessionByRemoteId(sessionId, frame.header.sourceStation)
      const effectiveSessionId = negotiatedSession?.localId ?? sessionId
      const routeFrame = effectiveSessionId !== sessionId
        ? { ...frame, header: { ...frame.header, sessionId: effectiveSessionId } }
        : frame

      const direction = frame.header.sourceStation !== config.myCallsign ? 'incoming' : 'outgoing'

      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[Frame] ${direction === 'incoming' ? '←' : '→'} session=${sessionId}${effectiveSessionId !== sessionId ? '→' + effectiveSessionId : ''} type=${frame.header.type} seq=${frame.header.seq} ${frame.header.sourceStation} → ${frame.header.destStation}`,
        type: 'frame',
      })

      // Log routing decision for incoming non-control frames
      if (direction === 'incoming') {
        const routeTo = effectiveSessionId === SESSION_CHAT ? 'chat'
          : effectiveSessionId === SESSION_RPC ? 'rpc'
          : effectiveSessionId === SESSION_POSITION ? 'position'
          : 'xfer'
        console.log('[route] session=' + sessionId + (effectiveSessionId !== sessionId ? '→' + effectiveSessionId : '') + ' type=' + frame.header.type + ' seq=' + frame.header.seq + ' src=' + frame.header.sourceStation + ' → ' + routeTo)
      }

      if (effectiveSessionId === SESSION_CHAT) {
        await chatRef.current?.handleIncoming(routeFrame)
      } else if (effectiveSessionId === SESSION_RPC) {
        await rpcRef.current?.handleIncoming(routeFrame)
      } else if (effectiveSessionId === SESSION_POSITION) {
        const text = new TextDecoder().decode(frame.data)
        if (text === 'position?') {
          usePingStore.getState().addPing({
            from: frame.header.sourceStation,
            to: frame.header.destStation,
            type: 'position_request',
            data: text,
            timestamp: Date.now(),
          })
        } else {
          const fix = parseGps(text)
          if (fix) setStationPosition(frame.header.sourceStation, fix)
          usePingStore.getState().addPing({
            from: frame.header.sourceStation,
            to: frame.header.destStation,
            type: 'position_response',
            data: fix ? `${fix.lat.toFixed(5)}, ${fix.lon.toFixed(5)}` : text,
            timestamp: Date.now(),
          })
        }
      } else {
        await fileRef.current?.handleIncoming(routeFrame)
      }
    },
    [config.myCallsign],
  )

  const initEngine = useCallback(() => {
    if (initializedRef.current) return

    const transportMgr = new TransportManager()
    transportMgrRef.current = transportMgr

    const sessionMgr = new SessionManager()
    sessionMgr.setStation(config.myCallsign || 'N0CALL')
    // The control channel gets its own writer, for both directions. It used to be skipped in both paths
    // — the incoming handler returned before writing anything, and the outgoing one returned on
    // sessionId 0 — so a negotiation never appeared in Events even when the peer answered it, and the
    // answer could be read only in the Sniffer. That is the question a field test asks when a transfer
    // sits at 0%, so the line is written here: type name, the pair the ack carries, and which side
    // answered.
    const writeControlLine = makeControlLineWriter((text) =>
      useEventStore.getState().addEvent({ time: Date.now(), text, type: 'frame' }),
    )
    sessionMgr.setOnControlFrame(writeControlLine)
    sessionMgr.setOnOutgoing((frame, portName) => {
      // Control frames are handed to `setOnControlFrame` by the engine instead, so this line never
      // double-writes a negotiation.
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[Frame] → session=${frame.header.sessionId} type=${frame.header.type} seq=${frame.header.seq} ${frame.header.sourceStation} → ${frame.header.destStation} via ${portName ?? 'first connected port'}`,
        type: 'frame',
      })
    })
    sessionMgr.setIsPortConnected((portName) => transportMgr.isPortConnected(portName))
    sessionMgr.setOnMissingRemoteId((localId, hasRecord) => {
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[Session] Sending on local session ${localId} with no confirmed peer id yet (record ${hasRecord ? 'exists' : 'missing'}) — frame carries our own unrewritten id`,
        type: 'frame',
      })
    })
    sessionMgrRef.current = sessionMgr

    const chat = new ChatEngine(sessionMgr)
    chat.setPingInfo(config.pingInfo)
    chat.setOnMessage((from, to, text) => {
      const id = crypto.randomUUID()
      addChatMessage({ id, from, to, text, timestamp: Date.now(), direction: 'incoming', type: 'chat' })
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[Chat] ← ${from} → ${to}: ${text.substring(0, 80)}`,
        type: 'chat-in',
      })
    })
    chat.setOnPing((from, to, type, data) => {
      addPing({ from, to, type: type as 'request' | 'response' | 'echo_request' | 'echo_response', data, timestamp: Date.now() })
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[Ping] ${from} → ${to} (${type})`,
        type: 'ping',
      })
    })
    chat.setOnGpsFix((from, lat, lon) => {
      setStationPosition(from, { lat, lon, timestamp: Date.now() })
    })
    chat.setOnStatus((from, status) => {
      updateStation(from, { status: status as StationStatus, lastHeard: Date.now() })
    })
    chatRef.current = chat

    const fileTransfer = new FileTransferEngine(sessionMgr)
    // Block size and pipeline come from config, clamped to the reference's ranges. A peer's
    // block size is not negotiated on the wire, so this is the number both ends have to share
    // for a block to mean the same thing on both sides.
    fileTransfer.setBlockParams(blockParamsFromConfig(config))
    // A stalled download leaves its compressed prefix as `<name>.part` in the picked folder, and
    // the next offer for the same name is answered `RESUME:<size>` instead of "OK" — the only way
    // a file can finish on a link that carries ~120 bytes per attempt. Without a picked folder
    // there is nothing to resume from, so the engine keeps answering "OK".
    fileTransfer.setPartialStore(partialStoreFor(() => useLocalFilesStore.getState().handle))
    // Attribute an undecodable span to the transfer its header names, so a failure can report
    // how many frames arrived and how many could not be read instead of assuming the peer
    // stopped answering. A span with no readable header cannot be attributed to anything.
    transportMgr.setOnDecodeFailure((failure) => {
      const sessionId = failure.header?.sessionId
      if (sessionId === undefined) return
      fileTransfer.noteDecodeFailure(sessionId, failure.reason)
    })
    fileTransfer.setOnOffer((filename, size, sessionId, fromStation) => {
      // If we asked for this file from the Remote pane, a pending row already exists
      // for it (created when the request was sent, sessionId -1): fill that row
      // instead of showing the same transfer twice.
      const store = useFileStore.getState()
      const pending = store.transfers.find(
        (t) => t.sessionId === -1 && t.direction === 'receive' && t.station === fromStation && t.filename === filename,
      )
      if (pending) {
        store.updateTransfer(pending.id, { sessionId, size, state: 'offer', timestamp: Date.now() })
      } else {
        const id = crypto.randomUUID()
        addTransfer({ id, sessionId, filename, size, transferred: 0, direction: 'receive', state: 'offer', station: fromStation, timestamp: Date.now() })
      }
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[File] Offer from ${fromStation}: ${filename} (${size} bytes)`,
        type: 'frame',
      })
    })
    fileTransfer.setOnProgress((_filename, transferred, total, sessionId, info) => {
      const store = useFileStore.getState()
      const existing = store.transfers.find((t) => t.sessionId === sessionId)
      if (existing) {
        const state = transferred >= total ? 'complete' : transferred > 0 ? 'transferring' : existing.state
        updateTransfer(existing.id, {
          transferred,
          state,
          timestamp: Date.now(),
          speedBps: info?.speedBps,
          retries: info?.retries,
          resumedFrom: info?.resumedFrom,
        })
      }
    })
    fileTransfer.setOnDrop((sessionId, fromStation, frameType) => {
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[File] Dropped a type=${frameType} frame for session ${sessionId} from ${fromStation} — no active transfer registered under that id`,
        type: 'frame',
      })
    })
    fileTransfer.setOnPhase((sessionId, phase) => {
      const store = useFileStore.getState()
      const existing = store.transfers.find((t) => t.sessionId === sessionId)
      if (!existing) return
      // The row has to mirror the phase the engine is actually in — it used to be set
      // once at session establishment, so a receive-side stall showed a state the engine
      // had already left. The engine's 'failed' and the row's 'error' are the same fact, and
      // `rowState()` is the only place that decides how it is shown.
      store.updateTransfer(existing.id, { state: rowState(phase), timestamp: Date.now() })
      // The moment worth a line in the log is the one a field test cannot see from a
      // progress bar: we answered, and the peer has not sent anything since.
      if (phase === 'awaiting-block') {
        useEventStore.getState().addEvent({
          time: Date.now(),
          text: `[File] Answered "OK" to ${existing.station} for "${existing.filename}" — waiting for the first block`,
          type: 'frame',
        })
      }
      // A completed download has to land somewhere, which is what D-RATS does: its
      // receiver writes the file straight into the File Transfer Path. A row stuck at
      // 100% that needs another click before anything is on disk is not a finished
      // download, so the received bytes are written as soon as they inflate. A name
      // conflict is left to the Save button, because overwriting a user's file without
      // asking is the one thing here that would lose data.
      if (phase === 'complete' && existing.direction === 'receive') {
        const data = fileTransfer.getCompletedData(sessionId)
        const local = useLocalFilesStore.getState()
        if (!data || !local.handle) return
        if (local.permission !== 'granted') {
          useEventStore.getState().addEvent({
            time: Date.now(),
            text: `[File] "${existing.filename}" received — the shared folder needs permission re-granted (click Reconnect in the Files tab) before it can be saved`,
            type: 'frame',
          })
          return
        }
        if (local.files.some((f) => f.name === existing.filename)) {
          useEventStore.getState().addEvent({
            time: Date.now(),
            text: `[File] "${existing.filename}" received — the shared folder already has a file with that name; use Save on the transfer row to overwrite it`,
            type: 'frame',
          })
          return
        }
        const label = useConfigStore.getState().config.fileTransferPath || local.folderName || 'the shared folder'
        void local
          .addFile(existing.filename, data)
          .then(() => {
            // The row shows where the file landed, so a field test can tell a saved
            // download from one that only reached 100%. Path is read through getState():
            // these engine callbacks are registered once, so a captured `config` would
            // report the path the app had at first mount, not the one set since.
            useFileStore.getState().updateTransfer(existing.id, { savedTo: label })
            useEventStore.getState().addEvent({
              time: Date.now(),
              text: `[File] Saved "${existing.filename}" to ${label}`,
              type: 'frame',
            })
          })
          .catch((err) =>
            useEventStore.getState().addEvent({
              time: Date.now(),
              text: `[File] Could not save "${existing.filename}": ${err instanceof Error ? err.message : String(err)}`,
              type: 'frame',
            }),
          )
      }
    })
    // Every stall is reported here, on both sides, because the engine is the only place that knows the
    // phase it happened in: the send-side wait runs inside the engine too, so a caller that catches the
    // error has the sentence but not the phase. What this adds is the reason a transfer sits at 0%
    // instead of closing silently after the idle window, and the same sentence is kept on the row so the
    // Files tab can be read while the transfer is running instead of after the fact.
    fileTransfer.setOnFailure((failure) => {
      const store = useFileStore.getState()
      const existing = store.transfers.find((t) => t.sessionId === failure.sessionId)
      if (existing) {
        // `error` says it stopped, `failedPhase` says where, `cause` says what the wire did. Without the
        // phase a red row reads as both a handshake frame lost on the air and a peer that never sent a
        // block, and those are fixed differently.
        store.updateTransfer(existing.id, {
          state: rowState('failed'),
          failedPhase: failure.phase,
          cause: failure.reason,
          timestamp: Date.now(),
        })
      }
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[File] Transfer with ${failure.station} stopped: ${stallLine(failure.phase, failure.reason)}`,
        type: 'frame',
      })
    })
    fileTransfer.setOnNoAck((sessionId, peerStation, pendingSeqs, reason) => {
      useEventStore.getState().addEvent({
        time: Date.now(),
        text:
          `[File] Block(s) [${pendingSeqs.join(', ')}] not acked for session ${sessionId} — ` +
          (reason === 'empty_ack'
            ? `${peerStation} answered with an empty ACK, so it saw the request but never received the block. `
            : `${peerStation} did not answer at all. `) +
          'Retransmitting the block; a transfer that stays at 0% from here is the link losing it, not the progress bar.',
        type: 'frame',
      })
    })
    fileRef.current = fileTransfer

    const rpc = new RPCEngine(sessionMgr)
    rpc.setFileTransferEngine(fileTransfer)
    rpc.setPullGate(() => useConfigStore.getState().config.allowRemoteFileTransfers)
    rpc.setDeletePassword(() => useConfigStore.getState().config.remoteDeletePassword)
    // Read from config on every request, as the password is, so a change in the Config panel takes
    // effect without recreating the engine. The default is empty, which denies every remote delete —
    // matching D-RATS's shipped default rather than accepting requests it would refuse.
    rpc.setDeleteAllowList(() => useConfigStore.getState().config.remoteDeleteAllowList)
    rpc.setFileProvider({
      list: async () => {
        const { files, handle, permission } = useLocalFilesStore.getState()
        // After a reload the stored folder handle comes back needing a fresh
        // user gesture to re-grant, so `files` is empty until the user clicks
        // reconnect — and we'd answer a peer's list request with an empty
        // dict, which real D-RATS shows as a failed connect rather than an
        // empty folder. Say so in the log instead of leaving it a mystery.
        if (files.length === 0) {
          useEventStore.getState().addEvent({
            time: Date.now(),
            text: !handle
              ? '[RPC] File list requested but no shared folder is selected — replying with an empty list'
              : permission !== 'granted'
                ? `[RPC] File list requested but the shared folder needs permission re-granted (click Reconnect in the Files tab) — replying with an empty list`
                : '[RPC] File list requested and the shared folder is empty — replying with an empty list',
            type: 'frame',
          })
        }
        return files.map((f) => ({
          name: f.name,
          info: formatFileListInfo(f.size, f.lastModified),
        }))
      },
      get: async (name) => {
        const { handle } = useLocalFilesStore.getState()
        if (!handle) return null
        return readFolderFile(handle, name)
      },
      remove: (name) => useLocalFilesStore.getState().removeFile(name),
    })
    rpc.setOnPullSend((filename, size, station) => {
      const id = crypto.randomUUID()
      addTransfer({ id, sessionId: -1, filename, size, transferred: 0, direction: 'send', state: 'negotiating', station, timestamp: Date.now() })
      return (sessionId, compressedSize) =>
        updateTransfer(id, { sessionId, ...(compressedSize !== undefined ? { size: compressedSize } : {}) })
    })
    rpc.setOnPullSendError((filename, station, err) => {
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[File] Send of "${filename}" to ${station} (triggered by their pull) failed: ${err instanceof Error ? err.message : String(err)}`,
        type: 'frame',
      })
    })
    rpc.setOnJobServed((jobType, requester, reply) => {
      const summary =
        jobType === JOB_FILE_LIST
          ? `${Object.keys(reply).length} file(s): ${Object.keys(reply).join(', ') || '(none)'}`
          : (reply.rc ?? JSON.stringify(reply))
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[RPC] Served "${jobType}" for ${requester} → ${summary}`,
        type: 'frame',
      })
    })
    rpc.setOnJobError((jobType, requester, err) => {
      useEventStore.getState().addEvent({
        time: Date.now(),
        text: `[RPC] Failed to answer "${jobType}" from ${requester}: ${err instanceof Error ? err.message : String(err)}`,
        type: 'frame',
      })
    })
    rpcRef.current = rpc

    transportMgr.setOnFrame(handleFrame)

    sessionMgr.setOutgoingCallback(async (frame: DDT2Frame, portName?: string) => {
      const mgr = transportMgrRef.current
      if (!mgr) return
      await mgr.sendFrame(frame, portName)
    })

    initializedRef.current = true
  }, [
    config.myCallsign,
    config.pingInfo,
    config.blockSizeBytes,
    config.pipelineBlocks,
    addChatMessage,
    addPing,
    updateStation,
    setStationPosition,
    addTransfer,
    updateTransfer,
    handleFrame,
  ])

  const connectPort = useCallback(
    async (name: string, config: PortConfig) => {
      initEngine()
      const mgr = transportMgrRef.current
      if (!mgr) return

      if (config.type === 'serial') {
        await mgr.connectSerial(name, config)
      } else if (config.type === 'ratflector') {
        await mgr.connectRatflector(name, config)
      }

      // Broadcast sign-on status
      const appConfig = useConfigStore.getState().config
      chatRef.current?.sendStatus(appConfig.signOnMessage || 'Online (D-RATS Web)')
    },
    [initEngine],
  )

  const disconnectPort = useCallback(async (name: string) => {
    const mgr = transportMgrRef.current
    if (!mgr) return

    // The sign-off has to go out while the port is still open. It was a field the panel offered and
    // nothing ever sent, so the value on screen promised a message the app never produced.
    const appConfig = useConfigStore.getState().config
    if (appConfig.signOffMessage) {
      try {
        await chatRef.current?.sendStatus(appConfig.signOffMessage)
      } catch (err) {
        // A sign-off that cannot be written is not a reason to leave the port open: the operator
        // asked for the port to close, so the error is reported and the close continues.
        console.error(`[Sign-off] ${name}:`, err)
      }
    }

    await mgr.disconnect(name)
  }, [])

  useEffect(() => {
    // initEngine() only sets the SessionManager's station once, at whatever
    // config.myCallsign happened to be at that moment (which can be the
    // empty default if the persisted config hadn't hydrated yet, or if the
    // engine started before the callsign was ever set). Keep it in sync for
    // the rest of the session — every outgoing frame's source station comes
    // from here, so a stale value corrupts chat/RPC/file-transfer traffic
    // and any remote peer's replies get addressed to the wrong callsign.
    sessionMgrRef.current?.setStation(config.myCallsign || 'N0CALL')
  }, [config.myCallsign])

  useEffect(() => {
    // The engine sends with whatever it was constructed with, so a change in the config panel
    // has to reach it: a block size the two ends disagree on is the fault a field test cannot
    // see from the wire, because a block carries no size field.
    fileRef.current?.setBlockParams(blockParamsFromConfig(config))
  }, [config.blockSizeBytes, config.pipelineBlocks])

  useEffect(() => {
    // Same for the per-port flags: sniff decides which port's bytes the Sniffer panel can show, raw
    // decides which port reports text, flow control decides which port treats 0x11/0x13 as control
    // bytes. Applying them here is what makes a change in the panel work on a port that is already
    // connected — and the panel now says which ports are captured, so an empty Sniffer list can be
    // read as "this port is off" rather than as "nothing arrived".
    transportMgrRef.current?.applyPortFlags()
  }, [config.ports])

  useEffect(() => {
    // Same for the transmit gate: the wait before a burst and the idle warm-up decide whether the
    // first bytes of a transmission reach the peer, and the gate reads them from config, so a
    // change here has to reach the ports that are already connected.
    transportMgrRef.current?.applyTransmitGateOptions()
  }, [config.forceDelaySeconds, config.warmupIdleSeconds, config.warmupLengthBytes])

  const autoConnectRan = useRef(false)

  useEffect(() => {
    if (autoConnectRan.current) return
    if (!config.autoConnect) return

    const enabledPorts = config.ports.filter((p) => p.enabled)
    if (enabledPorts.length === 0) return

    autoConnectRan.current = true
    for (const port of enabledPorts) {
      connectPort(port.name, port).catch((err) => {
        console.error(`[AutoConnect] ${port.name}:`, err)
      })
    }
  }, [config.autoConnect, config.ports, connectPort])

  return {
    transportMgrRef,
    sessionMgrRef,
    chatRef,
    fileRef,
    rpcRef,
    connectPort,
    disconnectPort,
  } as const
}