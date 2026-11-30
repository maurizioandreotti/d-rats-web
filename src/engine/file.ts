import type { DDT2Frame } from '../types'
import { SessionManager } from './session-mgr'
import { SESSION_TYPE_FILEXFER } from './control'
import { deflate, inflate } from './ddt2'
import type { DecodeFailureReason } from './decode-failure'

// Block size is a wire parameter, not a local one: a block is an opaque byte slice of one
// continuous zlib stream with no size field in the frame, so a peer decodes whatever it is
// given and the receiver reassembles by accumulating. That is why any size the reference
// accepts is compatible — `config_defaults.py` ships 512 and its config UI allows 32–4096 in
// steps of 32 (`dratstransferspanel.py`), and we default to that 512 because it is what a peer
// left on its factory settings already has: a value the two ends disagree on cannot be detected
// from the wire. The smaller end of the same range is what matters on a weak RF path — the link
// measured on 2026-11-29 delivered ~120 bytes per attempt, so a 1 KB block could never complete
// while a 128-byte one can. Clamped to the reference's range so nothing we send is a value a
// real D-RATS peer would reject.
export const DEFAULT_FILE_BLOCK_SIZE = 512
export const FILE_BLOCK_SIZE_MIN = 32
export const FILE_BLOCK_SIZE_MAX = 4096
// stateful.py's `outlimit` (`ddt_block_outlimit`, UI range 1–32). The window is still capped
// by the reference's 4 KB hard limit: `min(outlimit, 4096 / block_size)`, floor 2. D-RATS ships
// 4 as the configured default, so we use 4 — stateful.py's code default of 8 is only what a
// session falls back to when the config value is missing.
export const DEFAULT_PIPELINE_BLOCKS = 4
export const PIPELINE_BLOCKS_MIN = 1
export const PIPELINE_BLOCKS_MAX = 32
// There is no FILE_BLOCK_SIZE constant any more: the size is a config value the peer must share,
// so a hard-coded "default" here would read as if the engine still had one.
export const FILE_MAX_RETRIES = 10

// The clamping the reference's config UI applies, so the values stored, sent and shown are
// always ones a real D-RATS peer would accept.
export function clampBlocksize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_FILE_BLOCK_SIZE
  return Math.min(FILE_BLOCK_SIZE_MAX, Math.max(FILE_BLOCK_SIZE_MIN, Math.round(value / 32) * 32))
}

export function clampPipelineBlocks(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_PIPELINE_BLOCKS
  return Math.min(PIPELINE_BLOCKS_MAX, Math.max(PIPELINE_BLOCKS_MIN, Math.round(value)))
}

// The reference's own window cap (stateful.py: `hardlimit = (1 << 12) / block_size`), floor 2.
export function windowBlocksFor(blockSize: number, pipeline: number): number {
  return Math.max(2, Math.min(pipeline, Math.floor(4096 / blockSize)))
}
// Base REQACK wait, in ms — D-RATS's stateful.py grows this per attempt
// (4s, 8s, 12s, 16s... i.e. base * (attempt+1)) rather than using a fixed
// wait, since a real half-duplex radio link's round trip can easily exceed
// a short fixed timeout, causing spurious retries.
export const FILE_MIN_TIMEOUT_MS = 4000
export const FILE_OFFER_RESPONSE_TIMEOUT_MS = 20000
// Plain-language reading of each decode failure, used in a transfer's cause line so the
// operator can act from one log entry: which of these is a bit flip, which is lost bytes,
// and which is a wrong zlib stream. See decode-failure.ts for the per-frame detail.
const DECODE_REASON_MEANING: Record<DecodeFailureReason, string> = {
  magic: 'frame did not start with the DDT2 magic byte',
  'lost-marker': 'frame boundary never arrived, so the span was not a frame on any reading',
  'short-header': 'frame was too short to contain a header',
  truncated: 'frame arrived cut short',
  crc: 'checksum mismatch (a bit flipped inside the frame)',
  inflate: 'checksum was right, only the zlib stream failed',
}
// stateful.py has no handshake timeout of its own; its worker falls into the "deep
// sleep" (IDLE_TIMEOUT = 90s) once nothing is outstanding and closes the session if
// nothing wakes it. This is the same bound, so a receive-side stall ends with a
// reported cause instead of a row that never moves.
export const FILE_IDLE_TIMEOUT_MS = 90000

// DDT2 header `type` values for a stateful (session id >= 2) data channel.
const STATEFUL_TYPE_ACK = 1
const STATEFUL_TYPE_DAT = 4
const STATEFUL_TYPE_REQACK = 5

export type FileTransferProgressCallback = (
  filename: string,
  transferred: number,
  total: number,
  sessionId: number,
) => void
export type FileOfferCallback = (filename: string, size: number, sessionId: number, fromStation: string) => void
export type FileTransferDropCallback = (sessionId: number, fromStation: string, frameType: number) => void
export type FileTransferNoAckCallback = (
  sessionId: number,
  peerStation: string,
  pendingSeqs: number[],
  // 'empty_ack' means the peer answered with an ACK that acks none of the
  // blocks we sent: it saw the request but never received the block. 'silent'
  // means nothing answered at all. On a half-duplex link these are different
  // facts — only 'silent' means the peer is not receiving us, and an
  // 'empty_ack' is recoverable by sending the block again.
  reason: 'empty_ack' | 'silent',
) => void
// What the transfer is actually sitting on, in order: the offer block not
// acknowledged, then the peer's answer not arriving (send side), or the answer
// sent and no data block coming back (receive side), then data. Reporting these
// as they happen is what lets a 0% row be read as a link problem instead of a
// stuck progress bar.
export type FileTransferPhase =
  | 'offer-unacked'
  | 'awaiting-offer'
  | 'awaiting-response'
  | 'awaiting-block'
  | 'transferring'
  | 'complete'
  | 'failed'
export type FileTransferPhaseCallback = (sessionId: number, phase: FileTransferPhase) => void
// The reason a transfer ended without moving, named from the engine's own view:
// which side lost the packet, and what we were waiting for when it stopped.
export type FileTransferFailureCallback = (sessionId: number, station: string, reason: string) => void

// An ACK is a real answer even when it acks nothing (the reference logs
// "Sending NAK for block %i" but never puts a NAK on the wire — the payload is
// simply the subset of blocks the receiver has). So a wait has to know whether
// a frame arrived, not only which blocks it acknowledged.
interface AckInbox {
  seqs: Set<number>
  frameSeen: boolean
}

// An answer only counts as progress when it acknowledges what the wait is asking for.
function covers(acked: Set<number>, wanted: number[]): boolean {
  return wanted.length > 0 && wanted.every((s) => acked.has(s))
}

// The receive-side wait has to tell three outcomes apart, because they lead to
// different actions: a data block (the transfer is moving), an ACK that does not
// cover our answer (the peer saw the request but never got the block, so the block
// goes out again), or silence (only the request is repeated, as send_blocks() does
// while an ack is still outstanding).
type ReceiveActivity = { kind: 'data' | 'ack' | 'nothing'; acked: Set<number> }

// 'offer-unacked' is the sender waiting for the offer block itself to be
// acknowledged; 'awaiting-response' is the sender after that ack, waiting for
// the peer's "OK"; 'awaiting-block' is the receiver after it has answered, waiting
// for the first data block. They are different failures and must not look the same
// in the UI: on a lossy link the first is far more common, and all of them show 0%.
type TransferPhase =
  | 'offer-unacked'
  | 'awaiting-offer'
  // Only the manual-accept path can sit here; the auto-accept path goes straight to
  // 'awaiting-block', so this phase is never reported to the UI.
  | 'awaiting-accept'
  | 'awaiting-response'
  | 'awaiting-block'
  | 'transferring'
  | 'complete'
  | 'failed'

interface TransferState {
  sessionId: number
  destStation: string
  filename: string
  totalSize: number
  originalSize: number
  direction: 'send' | 'receive'
  phase: TransferPhase
  oseq: number
  // receive-side reassembly. `chunks` accumulates the still-compressed wire
  // bytes — D-RATS compresses a whole file once with zlib before chunking,
  // blind to block boundaries, so individual chunks are not independently
  // decompressable; `decodedData` holds the final inflated result, set once
  // every chunk has arrived (see deliverInOrder).
  chunks: Uint8Array[]
  decodedData: Uint8Array | null
  recvList: Set<number>
  outOfOrder: Map<number, Uint8Array>
  expectedSeq: number
  // Last block actually processed, for the mod-256 wrap reset of recvList
  // (stateful.py: a block 0 following a block 255 means a new window). -1 until
  // the first block arrives, so the offer block itself never triggers a reset.
  lastSeq: number
  receivedBytes: number
  // What the wire actually delivered for this transfer, kept so a failure can name the
  // cause the engine saw instead of a guess. `framesSeen` counts decoded frames on this
  // session, `undecodable` counts spans attributed to it that could not be read. The two
  // read completely differently in a field log: "answered but nothing arrived" is silence,
  // "answered and the long frames never decoded" is a path that cannot carry a block — and
  // only the second one tells the operator to lower the block size.
  framesSeen: number
  undecodable: Map<DecodeFailureReason, number>
  // The last answer the peer gave, in the form that changes the diagnosis: an empty ACK
  // proves it reads us, no answer at all proves it does not.
  lastAnswer: 'empty_ack' | 'acked' | 'silent' | null
}

export class FileTransferEngine {
  private sessionManager: SessionManager
  private activeTransfers = new Map<number, TransferState>()
  private onProgress: FileTransferProgressCallback | null = null
  private onOffer: FileOfferCallback | null = null
  private onDrop: FileTransferDropCallback | null = null
  private onNoAck: FileTransferNoAckCallback | null = null
  private onPhase: FileTransferPhaseCallback | null = null
  private onFailure: FileTransferFailureCallback | null = null
  // Configurable timing (for testing) — the default is a real half-duplex link's
  // schedule, which no unit test can wait out.
  private minTimeoutMs = FILE_MIN_TIMEOUT_MS
  private idleTimeoutMs = FILE_IDLE_TIMEOUT_MS
  // Block size and outstanding window come from config (the wire parameter a real D-RATS
  // peer also has to be set to), defaulted to the reference's values. Clamped to the
  // reference's UI range so nothing we put on the wire is outside what D-RATS accepts.
  private blockSize = DEFAULT_FILE_BLOCK_SIZE
  private pipelineBlocks = DEFAULT_PIPELINE_BLOCKS
  // Acks/replies can arrive before the code that's about to wait for them
  // gets a chance to register a waiter (the peer may process and respond to
  // a request within the same synchronous callback chain that sent it). Both
  // pairs below use an inbox pattern so nothing is lost to that race: an
  // arriving ack/reply is recorded immediately, and waitFor*() drains
  // whatever's already there before falling back to actually waiting.
  private pendingAcked = new Map<number, AckInbox>()
  private ackWaiters = new Map<number, (result: AckInbox, forced: boolean) => void>()
  private pendingReplies = new Map<number, Uint8Array>()
  private dataWaiters = new Map<number, () => void>()
  // Receive-side view of the same race: what the peer did during a wait (a data
  // block, an ack, or nothing) can arrive before the watchdog registers it, so the
  // answer has to be recorded before anyone can consume it.
  private pendingActivity = new Map<number, ReceiveActivity>()
  private activityWaiters = new Map<number, (activity: ReceiveActivity, forced: boolean) => void>()

  constructor(sessionManager: SessionManager) {
    this.sessionManager = sessionManager
    this.sessionManager.setOnIncomingSession((localId, sessionType, sourceStation) => {
      if (sessionType !== SESSION_TYPE_FILEXFER) return

      this.activeTransfers.set(localId, {
        sessionId: localId,
        destStation: sourceStation,
        filename: '',
        totalSize: 0,
        originalSize: 0,
        direction: 'receive',
        phase: 'awaiting-offer',
        oseq: 0,
        chunks: [],
        decodedData: null,
        recvList: new Set(),
        outOfOrder: new Map(),
        expectedSeq: 0,
        lastSeq: -1,
        receivedBytes: 0,
        framesSeen: 0,
        undecodable: new Map(),
        lastAnswer: null,
      })
    })
  }

  setOnProgress(cb: FileTransferProgressCallback): void {
    this.onProgress = cb
  }

  setOnOffer(cb: FileOfferCallback): void {
    this.onOffer = cb
  }

  // Fires when a decoded frame's session id doesn't match anything this
  // engine is tracking — e.g. a peer addressing blocks with an id we never
  // acked, or acking a session we've already torn down. Previously this was
  // a silent no-op (console.warn only), which looked identical to "nothing
  // arrived at all" from the UI.
  setOnDrop(cb: FileTransferDropCallback): void {
    this.onDrop = cb
  }

  // Fires when a window's first request goes unanswered, once per window. This is
  // the earliest observable sign that a transfer will not move: a block lost on
  // the air is now recovered by retransmission, so without this the only visible
  // symptom is a progress bar that never moves, and nothing distinguishes "the
  // peer is not answering" from "the UI is not updating".
  setOnNoAck(cb: FileTransferNoAckCallback): void {
    this.onNoAck = cb
  }

  // Reports every phase the transfer actually sits in, so the UI row cannot show a
  // state the engine is not in — which is how a 0% transfer looked like a stalled
  // progress bar even when the engine was waiting for the peer's first data block.
  setOnPhase(cb: FileTransferPhaseCallback): void {
    this.onPhase = cb
  }

  // Reports why a transfer stopped moving, in words a field test can act on.
  setOnFailure(cb: FileTransferFailureCallback): void {
    this.onFailure = cb
  }

  // Same shape as SessionManager.setRetryTiming: the retry schedule is a real
  // link's timing (seconds to minutes), so a test that wants to see a stalled
  // transfer actually report its cause has to be able to shorten it.
  setHandshakeTiming(opts: { minTimeoutMs?: number; idleTimeoutMs?: number }): void {
    if (opts.minTimeoutMs !== undefined) this.minTimeoutMs = opts.minTimeoutMs
    if (opts.idleTimeoutMs !== undefined) this.idleTimeoutMs = opts.idleTimeoutMs
  }

  // Clamped to the reference's ranges (config UI: block size 32–4096 in steps of 32,
  // pipeline blocks 1–32). A peer's block size cannot be negotiated on the wire, so the
  // clamping is what keeps us inside the values a real D-RATS installation accepts.
  setBlockParams(opts: { blockSizeBytes?: number; pipelineBlocks?: number }): void {
    if (opts.blockSizeBytes !== undefined) this.blockSize = clampBlocksize(opts.blockSizeBytes)
    if (opts.pipelineBlocks !== undefined) this.pipelineBlocks = clampPipelineBlocks(opts.pipelineBlocks)
  }

  // stateful.py's queue_next(): `min(out_limit, 4096 / block_size)`, floor 2.
  private windowSize(): number {
    return windowBlocksFor(this.blockSize, this.pipelineBlocks)
  }

  // A span that could not be read is attributed to a transfer when its header named this
  // session — that is the only attribution the wire allows. Without this the failure could
  // only say "the peer stopped answering", which is false on a link that keeps answering
  // requests while its data blocks arrive damaged.
  noteDecodeFailure(sessionId: number, reason: DecodeFailureReason): void {
    const state = this.activeTransfers.get(sessionId)
    if (!state) return
    state.undecodable.set(reason, (state.undecodable.get(reason) ?? 0) + 1)
  }

  // What the peer's last answer proved about the direction it received us in: silence means
  // our frames are not reaching it, an empty ACK means it read the request but not the block,
  // an ACK that covers a block means it has that block. The three read as three different
  // faults in a field log, so the line has to say which one happened.
  private peerAnswerState(state: TransferState): string {
    if (state.lastAnswer === 'acked') return `${state.destStation} acknowledged our request`
    if (state.lastAnswer === 'empty_ack')
      return `${state.destStation} answered with an ACK that acks nothing, so it read the request but not the block`
    return `${state.destStation} never answered the request for those blocks`
  }

  // The receive side's cause, read from the counters instead of assumed from the timeout:
  // undecodable spans means the air path cannot carry a full block, silence means the peer
  // really stopped answering, an ack that covers nothing means the peer read our answer but
  // never confirmed it. The recommended action follows from the reason, because those three
  // faults are fixed differently.
  private receiveIdleCause(state: TransferState): string {
    if (state.undecodable.size > 0) {
      const top = Array.from(state.undecodable.entries()).sort((a, b) => b[1] - a[1])[0]
      const meaning = top ? DECODE_REASON_MEANING[top[0]] : 'unreadable spans'
      return `spans attributed to this session could not be read (${meaning}), ` +
        'so the link is not carrying whole blocks — lower the block size on both sides'
    }
    if (state.lastAnswer === 'empty_ack') {
      return 'the peer kept answering with an ACK that acks nothing, so it never received our answer block'
    }
    if (state.lastAnswer === 'silent') return 'nothing answered during the wait'
    return 'the peer answered but never sent a data block'
  }

  // The counters in words, in the order that matters for a field test: what the peer proved
  // about the direction it receives us in, then what arrived here and what could not be read.
  private wireObservation(state: TransferState): string {
    const parts: string[] = []
    if (state.lastAnswer) parts.push(this.peerAnswerState(state))
    if (state.framesSeen > 0) parts.push(`${state.framesSeen} frame(s) arrived on this session`)
    if (state.undecodable.size > 0) {
      const total = Array.from(state.undecodable.values()).reduce((a, b) => a + b, 0)
      const reasons = Array.from(state.undecodable.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([reason, count]) => `${reason} x${count}`)
        .join(', ')
      parts.push(`${total} could not be read (${reasons})`)
    }
    return parts.length > 0 ? parts.join(', ') : 'nothing arrived on this session'
  }

  // Every phase change goes through here, so the row in the UI can only ever show the
  // phase the engine is in. The row used to be set once at session establishment and
  // never moved, which is why a receive-side stall looked like a stuck progress bar.
  private setPhase(state: TransferState, phase: TransferPhase): void {
    if (state.phase === phase) return
    state.phase = phase
    // 'awaiting-accept' is internal: the engine answers every offer by itself, so a UI
    // state for it would last microseconds.
    if (phase !== 'awaiting-accept') this.onPhase?.(state.sessionId, phase)
  }

  // A stall has to name its cause — which side lost the packet and what we were
  // waiting for when it stopped. Only the receive side needs this as a callback,
  // because its wait runs detached from any caller that could catch an error; the send
  // side still throws to the caller that created the row.
  private failTransfer(state: TransferState, reason: string): void {
    this.setPhase(state, 'failed')
    this.onFailure?.(state.sessionId, state.destStation, reason)
  }

  // Records what the peer did while the receive-side watchdog is waiting, before anyone
  // can consume it: an arriving block or ack may land in the same callback chain that
  // sent the request, so a wait that registered afterwards would miss it.
  private recordActivity(sessionId: number, activity: ReceiveActivity): void {
    // Activities seen during one wait accumulate: several empty acks during a single
    // backoff are the same fact (the peer is answering), and the watchdog must see the
    // union, not only the last one.
    const stored = this.pendingActivity.get(sessionId)
    if (stored && activity.kind !== 'data' && stored.kind !== 'data') {
      for (const s of activity.acked) stored.acked.add(s)
      activity = stored
    }
    this.pendingActivity.set(sessionId, activity)

    // What the peer answered is the fact a failure line has to quote, so it is recorded as it
    // happens rather than reconstructed at the end: an ack that covers our block, an ack that
    // covers nothing, or silence. A data block is progress, not an answer, and is not counted
    // as one here.
    const state = this.activeTransfers.get(sessionId)
    if (state && activity.kind !== 'data') {
      state.lastAnswer = activity.acked.size > 0 ? 'acked' : activity.kind === 'ack' ? 'empty_ack' : 'silent'
    }

    // The waiter decides whether this activity is progress; an ack for nothing is an
    // answer, not progress, so it stays pending and the wait runs out its own timeout.
    const waiter = this.activityWaiters.get(sessionId)
    if (waiter) waiter(activity, false)
  }

  async handleIncoming(frame: DDT2Frame): Promise<void> {
    const { sessionId, type, seq } = frame.header
    const state = this.activeTransfers.get(sessionId)
    if (!state) {
      this.onDrop?.(sessionId, frame.header.sourceStation, type)
      return
    }

    // Any decoded frame on this session is evidence the peer is answering, whether it is a
    // block, an ack or a request for an ack — so it counts even when it changes nothing.
    state.framesSeen += 1

    if (type === STATEFUL_TYPE_DAT) {
      // stateful.py resets the received list when a block 0 arrives after a
      // block 255: the sender only does that once it has been acked through the
      // whole 0-255 range, so a new window starts here. Without this the wrap
      // would make a retransmitted block look like a duplicate we already have.
      if (seq === 0 && state.lastSeq === 255) state.recvList.clear()

      // A block already in the received list is a retransmission of something we
      // have — the reference ignores it (`if b_block.seq not in self.recv_list`).
      // Processing it again would append the same bytes twice, so the inflate
      // result would be garbage and the byte count would be wrong.
      if (state.recvList.has(seq)) return
      state.recvList.add(seq)
      state.lastSeq = seq

      if (state.phase === 'awaiting-offer') {
        if (frame.data.byteLength < 4) return
        const view = new DataView(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength)
        state.totalSize = view.getUint32(0, true)
        state.filename = new TextDecoder().decode(frame.data.slice(4))
        state.expectedSeq = (seq + 1) % 256
        this.setPhase(state, 'awaiting-accept')
        this.onOffer?.(state.filename, state.totalSize, sessionId, state.destStation)
        // Matches the reference protocol exactly: file.py's recv_file() acks
        // "OK" unconditionally for any offer on a newly negotiated session —
        // there's no accept/reject gate in D-RATS at all, pulled or
        // unsolicited. Replying immediately also avoids racing the sender's
        // FILE_OFFER_RESPONSE_TIMEOUT_MS wait, which a manual UI click can't
        // reliably beat.
        await this.acceptOffer(sessionId)
        return
      }

      // The peer's "OK"/"RESUME" answer is only a reply for the side that made the
      // offer. For the receiver every data block is file data, including the first
      // one, which is what ends the "waiting for first block" state — treating it as
      // a reply here would drop the block and the transfer would never complete.
      if (
        state.direction === 'send' &&
        (state.phase === 'awaiting-response' || state.phase === 'offer-unacked')
      ) {
        this.pendingReplies.set(sessionId, new Uint8Array(frame.data))
        const waiter = this.dataWaiters.get(sessionId)
        if (waiter) {
          this.dataWaiters.delete(sessionId)
          waiter()
        }
        return
      }

      if (state.phase !== 'transferring' && state.phase !== 'awaiting-block') return

      // Any block past the offer proves the peer is actually sending, which is what the
      // handshake's wait acts on. It has to be recorded here, before the offer branch
      // can be mistaken for a first data block by a watchdog that is already waiting.
      if (state.direction === 'receive') this.recordActivity(sessionId, { kind: 'data', acked: new Set<number>() })

      await this.deliverInOrder(state, seq, new Uint8Array(frame.data))
      return
    }

    if (type === STATEFUL_TYPE_ACK) {
      let inbox = this.pendingAcked.get(sessionId)
      if (!inbox) {
        inbox = { seqs: new Set(), frameSeen: false }
        this.pendingAcked.set(sessionId, inbox)
      }
      inbox.frameSeen = true
      for (const s of frame.data) inbox.seqs.add(s)

      // An answer that acks nothing is still an answer: it says the peer saw the
      // request, which is the fact the receive-side watchdog acts on. It is not
      // progress, so it does not resolve the wait by itself.
      if (state.direction === 'receive') this.recordActivity(sessionId, { kind: 'ack', acked: inbox.seqs })

      const ackWaiter = this.ackWaiters.get(sessionId)
      if (ackWaiter) ackWaiter(inbox, false)
      return
    }

    if (type === STATEFUL_TYPE_REQACK) {
      const requested = Array.from(frame.data)
      const toAck = requested.filter((s) => state.recvList.has(s))
      const ackFrame: DDT2Frame = {
        header: {
          ...frame.header,
          type: STATEFUL_TYPE_ACK,
          seq: 0,
          length: toAck.length,
          // frame.header is the incoming REQACK's header (source=them,
          // dest=us) — spreading it as-is left our reply addressed to
          // ourselves, since outgoing() only ever fixes sourceStation, not
          // destStation. The peer never saw our ack and kept re-requesting
          // it forever.
          sourceStation: this.sessionManager.getStation(),
          destStation: state.destStation,
        },
        data: new Uint8Array(toAck),
      }
      await this.sessionManager.outgoing(ackFrame)
    }
  }

  private async deliverInOrder(state: TransferState, seq: number, data: Uint8Array): Promise<void> {
    // The first block that arrives after our answer ends the "waiting for first block"
    // state — the same moment the reference's status line changes from
    // "Waiting for first block" to "Receiving".
    if (state.phase === 'awaiting-block') this.setPhase(state, 'transferring')

    if (seq !== state.expectedSeq) {
      state.outOfOrder.set(seq, data)
    } else {
      state.chunks.push(data)
      state.receivedBytes += data.byteLength
      state.expectedSeq = (state.expectedSeq + 1) % 256

      while (state.outOfOrder.has(state.expectedSeq)) {
        const next = state.outOfOrder.get(state.expectedSeq)!
        state.outOfOrder.delete(state.expectedSeq)
        state.chunks.push(next)
        state.receivedBytes += next.byteLength
        state.expectedSeq = (state.expectedSeq + 1) % 256
      }
    }

    // Finalize completion (inflate + phase) *before* reporting 100% progress
    // — a caller watching for transferred>=total via onProgress must be able
    // to safely call getCompletedData() as soon as it sees that, not race
    // the still-pending inflate.
    if (state.receivedBytes >= state.totalSize) {
      // Every chunk is a blind byte-slice of one continuous zlib stream
      // (see sendFile) — concatenate everything before inflating once, not
      // per block, or the result is still-compressed garbage.
      const compressed = new Uint8Array(state.receivedBytes)
      let offset = 0
      for (const chunk of state.chunks) {
        compressed.set(chunk, offset)
        offset += chunk.byteLength
      }

      try {
        state.decodedData = await inflate(compressed)
        this.setPhase(state, 'complete')
      } catch (err) {
        this.failTransfer(state, `received data did not inflate: ${err instanceof Error ? err.message : String(err)}`)
        console.error(`[FileTransfer] Failed to inflate received data for "${state.filename}":`, err)
      }
      void this.sessionManager.endSession(state.sessionId)
    }

    this.onProgress?.(state.filename, Math.min(state.receivedBytes, state.totalSize), state.totalSize, state.sessionId)
  }

  // A plain property comparison narrows `state.phase`'s literal type across
  // the rest of the function for TS's control-flow analysis, which then
  // flags a later identical comparison as "no overlap" — routing the check
  // through a call sidesteps that without weakening the type anywhere else.
  private isCancelled(state: TransferState): boolean {
    return state.phase === 'failed'
  }

  private nextSeq(state: TransferState): number {
    const seq = state.oseq
    state.oseq = (state.oseq + 1) % 256
    return seq
  }

  private async sendDataBlock(state: TransferState, seq: number, data: Uint8Array): Promise<void> {
    const frame: DDT2Frame = {
      header: {
        magic: 0xdd,
        seq,
        sessionId: state.sessionId,
        type: STATEFUL_TYPE_DAT,
        checksum: 0,
        length: data.length,
        sourceStation: this.sessionManager.getStation(),
        destStation: state.destStation,
      },
      data,
    }
    await this.sessionManager.outgoing(frame)
  }

  private async sendReqAck(state: TransferState, seqs: number[]): Promise<void> {
    const payload = new Uint8Array(seqs)
    const frame: DDT2Frame = {
      header: {
        magic: 0xdd,
        seq: 0,
        sessionId: state.sessionId,
        type: STATEFUL_TYPE_REQACK,
        checksum: 0,
        length: payload.length,
        sourceStation: this.sessionManager.getStation(),
        destStation: state.destStation,
      },
      data: payload,
    }
    await this.sessionManager.outgoing(frame)
  }

  // Resolves as soon as an ACK arrives, not at the end of the timeout: the
  // reference waits on `block.ackd_event.wait(timeout)`, so a window moves on the
  // moment the peer answers. Waiting the full timeout made a healthy link look
  // stalled — an answer that arrived in one second still caused a REQACK retry
  // four seconds later, and the two look the same in a log.
  // Resolves only when something we are actually waiting for is acknowledged, or the
  // timeout expires. A frame that acks nothing is an answer, not progress, and must not
  // wake the wait: `recv_blocks()` clears `waiting_for_ack` and zeros `__attempts`, then
  // `send_blocks()` acts only when `is_timeout()` says the window's time has elapsed.
  // Resolving on any frame instead lets a peer that keeps answering with empty ACKs drive
  // an endless retransmission loop — the promise chain never yields to the timer queue,
  // so the backoff never applies and the worker spins (seen as a process pinned at 100%
  // CPU with nothing reported). The timeout path still carries `frameSeen`, so an empty
  // ack can be reported as `empty_ack` rather than silence.
  private waitForAck(state: TransferState, wanted: number[], timeoutMs: number): Promise<AckInbox> {
    const sessionId = state.sessionId
    const inbox = this.pendingAcked.get(sessionId)
    if (inbox && covers(inbox.seqs, wanted)) {
      this.pendingAcked.delete(sessionId)
      return Promise.resolve(inbox)
    }

    return new Promise((resolve) => {
      const settle = (result: AckInbox): void => {
        this.ackWaiters.delete(sessionId)
        clearTimeout(timer)
        resolve(result)
      }
      const timer = setTimeout(() => settle(this.pendingAcked.get(sessionId) ?? { seqs: new Set(), frameSeen: false }), timeoutMs)

      this.ackWaiters.set(sessionId, (result, forced) => {
        if (!forced && !covers(result.seqs, wanted)) return
        settle(result)
      })
    })
  }

  // Same rule on the receive side: data, or an ack that covers our answer, is progress;
  // an ack for nothing is an answer that has to wait out its own timeout.
  private waitForActivity(sessionId: number, wantedSeq: number, timeoutMs: number): Promise<ReceiveActivity> {
    const already = this.pendingActivity.get(sessionId)
    if (already && (already.kind === 'data' || already.acked.has(wantedSeq))) {
      this.pendingActivity.delete(sessionId)
      return Promise.resolve(already)
    }

    return new Promise((resolve) => {
      const settle = (activity: ReceiveActivity): void => {
        this.activityWaiters.delete(sessionId)
        clearTimeout(timer)
        resolve(activity)
      }
      const timer = setTimeout(() => settle(this.pendingActivity.get(sessionId) ?? { kind: 'nothing', acked: new Set<number>() }), timeoutMs)

      this.activityWaiters.set(sessionId, (activity, forced) => {
        if (!forced && activity.kind !== 'data' && !activity.acked.has(wantedSeq)) return
        settle(activity)
      })
    })
  }

  private waitForData(sessionId: number, timeoutMs: number): Promise<Uint8Array | null> {
    const already = this.pendingReplies.get(sessionId)
    if (already) {
      this.pendingReplies.delete(sessionId)
      return Promise.resolve(already)
    }

    return new Promise((resolve) => {
      const settle = (reply: Uint8Array | null): void => {
        this.dataWaiters.delete(sessionId)
        clearTimeout(timer)
        resolve(reply)
      }
      const timer = setTimeout(() => settle(null), timeoutMs)

      this.dataWaiters.set(sessionId, () => {
        const reply = this.pendingReplies.get(sessionId) ?? null
        this.pendingReplies.delete(sessionId)
        settle(reply)
      })
    })
  }

  // Sends `chunks` as sequence-numbered data blocks in windows, acknowledging a
  // window before advancing (mod-256 block numbers, REQACK-driven ack, 4KB hard
  // window cap). Two failures look identical in a progress bar and need
  // different handling — this is the difference a real RF link exposes:
  //   - nothing answers at all -> ask again with the growing backoff, which is
  //     stateful.py's `waiting_for_ack` short-circuit;
  //   - the peer answers with an ACK that acks none of our blocks -> it received
  //     the request but not the block, so the block itself must be sent again.
  // Only re-asking, as this function used to, can never recover a block lost on
  // the air: a peer cannot ack what it never received, so a transfer would sit
  // at 0% until the retry cap. The reference re-sends its `outstanding` blocks
  // on each pass, which is what makes a lossy link recover.
  // `onWindowSent`, if given, fires once a window is fully acked with the
  // cumulative bytes sent so far in *this* call — used to report real
  // incremental progress while sending, instead of a single jump to 100%
  // once the whole (possibly multi-minute, over real RF) send completes.
  private async sendReliable(
    state: TransferState,
    chunks: Uint8Array[],
    onWindowSent?: (sentBytes: number) => void,
  ): Promise<void> {
    const blocks = chunks.map((data) => ({ seq: this.nextSeq(state), data }))
    // The window is reported in the failure lines as `<pipeline> blocks of <blocksize>`,
    // because a stalled transfer is diagnosed by comparing this against the peer's own
    // "Block size"/"Pipeline blocks" settings — the two have to be the same on a real link.
    const windowSize = this.windowSize()
    const acked = new Set<number>()
    let base = 0
    let sentBytes = 0

    while (base < blocks.length) {
      if (this.isCancelled(state)) {
        throw new Error(`File transfer to ${state.destStation} was cancelled`)
      }

      const windowEnd = Math.min(base + windowSize, blocks.length)
      const window = blocks.slice(base, windowEnd)
      this.pendingAcked.delete(state.sessionId)

      // `attempt` counts consecutive unanswered requests and drives the backoff;
      // a reply — even one that acks nothing — resets it, as the reference does.
      // The reference puts no cap on retransmission while the peer keeps answering: its
      // worker re-sends the `outstanding` blocks on every pass, which is what recovers a
      // block lost on the air, and the only bound is IDLE_TIMEOUT. `resends` counts those
      // passes for reporting; `deadline` is the same bound, so a link that answers every
      // request but never receives a block ends with a named cause instead of retransmitting
      // the same block forever.
      let attempt = 0
      let resends = 0
      let reported = false
      let waitingForAck = false
      let sentOnce = false
      const deadline = Date.now() + this.idleTimeoutMs

      for (;;) {
        if (this.isCancelled(state)) {
          throw new Error(`File transfer to ${state.destStation} was cancelled`)
        }

        const pending = window.filter((b) => !acked.has(b.seq))
        if (pending.length === 0) break

        if (attempt >= FILE_MAX_RETRIES) {
          throw new Error(
            `File transfer to ${state.destStation} failed: no ACK for block(s) ` +
              `[${pending.map((b) => b.seq).join(', ')}] after ${FILE_MAX_RETRIES} attempts ` +
              `(${this.peerAnswerState(state)}; window ${windowSize} x ${this.blockSize} bytes)`,
          )
        }
        if (Date.now() > deadline) {
          const cause = resends > 0
            ? `the peer answered ${resends} time(s) without ever acknowledging the block — ` +
              'retransmitting the same block cannot recover it if the peer never receives it'
            : 'the peer stopped answering'
          throw new Error(
            `File transfer to ${state.destStation} failed: no progress on block(s) ` +
              `[${pending.map((b) => b.seq).join(', ')}] for ` +
              `${Math.round(this.idleTimeoutMs / 1000)}s (${cause}; ` +
              `what arrived here: ${this.wireObservation(state)}; ` +
              `we are sending ${windowSize} blocks of ${this.blockSize} bytes — check the peer's Block size)`,
          )
        }

        if (waitingForAck) {
          await this.sendReqAck(state, pending.map((b) => b.seq))
        } else {
          for (const block of pending) {
            await this.sendDataBlock(state, block.seq, block.data)
          }
          if (sentOnce) resends++
          sentOnce = true
          await this.sendReqAck(state, pending.map((b) => b.seq))
        }

        const wanted = pending.map((b) => b.seq)
        const result = await this.waitForAck(
          state,
          wanted,
          Math.max(1, Math.min(deadline - Date.now(), this.minTimeoutMs * (attempt + 1))),
        )
        if (result.seqs.size === 0 && !reported) {
          reported = true
          this.onNoAck?.(state.sessionId, state.destStation, wanted, result.frameSeen ? 'empty_ack' : 'silent')
        }
        state.lastAnswer = result.seqs.size > 0 ? 'acked' : result.frameSeen ? 'empty_ack' : 'silent'
        for (const s of result.seqs) acked.add(s)

        // stateful.py's accounting: recv_blocks() clears waiting_for_ack and zeros
        // __attempts on any ACK frame, and send_blocks() acts again only once
        // is_timeout() elapses. So an answer that acks nothing is not progress: the
        // block goes out on the next pass, which the paced wait above has already
        // produced. Silence keeps the counter growing, which is the backoff.
        if (result.frameSeen) {
          waitingForAck = false
          attempt = 0
        } else {
          attempt += 1
          waitingForAck = true
        }
      }

      base = windowEnd
      sentBytes += window.reduce((sum, b) => sum + b.data.byteLength, 0)
      onWindowSent?.(sentBytes)
    }
  }

  async sendFile(
    filename: string,
    data: Uint8Array,
    dest: string,
    onSessionId?: (sessionId: number, compressedSize?: number) => void,
  ): Promise<number> {
    const sessionId = await this.sessionManager.startSession(SESSION_TYPE_FILEXFER, dest, filename)
    console.log('[sendFile] session established', { sessionId, dest, filename })
    // The first call only hands the caller the session id, so its row stops being
    // "session not established yet". No size is known at this point — passing 0 made
    // the row briefly show a total of 0 bytes, which a progress bar renders as an
    // indeterminate bar, and the real size arrives one await later.
    onSessionId?.(sessionId)

    const compressed = await deflate(data)
    onSessionId?.(sessionId, compressed.byteLength)
    console.log('[sendFile] compressed', { originalSize: data.byteLength, compressedSize: compressed.byteLength })

    const state: TransferState = {
      sessionId,
      destStation: dest,
      filename,
      totalSize: compressed.byteLength,
      originalSize: data.byteLength,
      direction: 'send',
      phase: 'offer-unacked',
      oseq: 0,
      chunks: [],
      decodedData: null,
      recvList: new Set(),
      outOfOrder: new Map(),
      expectedSeq: 0,
      lastSeq: -1,
      receivedBytes: 0,
      framesSeen: 0,
      undecodable: new Map(),
      lastAnswer: null,
    }
    this.activeTransfers.set(sessionId, state)
    // Reported explicitly rather than through setPhase: the state is constructed in this
    // phase, so setPhase would see no change. The caller's row is created before this
    // point (it exists to show "session not established yet"), so it has to be moved to
    // the real phase as soon as the engine is actually sitting in it.
    this.onPhase?.(sessionId, 'offer-unacked')

    const filenameBytes = new TextEncoder().encode(filename)
    const offer = new Uint8Array(4 + filenameBytes.length)
    new DataView(offer.buffer).setUint32(0, compressed.byteLength, true)
    offer.set(filenameBytes, 4)

    console.log('[sendFile] sending offer', { sessionId })
    await this.sendReliable(state, [offer])
    // Reaching here means the peer acknowledged the offer block, so anything
    // still missing is its answer, not the offer. Before this point the two must
    // not be reported as the same state. Going through setPhase keeps the UI row
    // and the engine on the same phase — the row used to be written once at session
    // establishment and never moved afterwards.
    this.setPhase(state, 'awaiting-response')
    console.log('[sendFile] offer acked, waiting for response')

    const response = await this.waitForData(sessionId, FILE_OFFER_RESPONSE_TIMEOUT_MS)
    if (!response) {
      const cancelled = this.isCancelled(state)
      // The send side reports the cause to its caller as an error, not through
      // onFailure: the row was created by that caller and it is the one that can
      // name the file. Only the receive side's wait runs detached from any caller.
      this.setPhase(state, 'failed')
      this.activeTransfers.delete(sessionId)
      console.log('[sendFile] offer timeout/cancelled', { cancelled, sessionId })
      throw new Error(
        cancelled
          ? `File transfer to ${dest} was cancelled`
          : `File transfer to ${dest} failed: the offer was acknowledged but ` +
            `no answer arrived from ${dest} within ${Math.round(FILE_OFFER_RESPONSE_TIMEOUT_MS / 1000)}s ` +
            `(D-RATS has no reject path, so its "OK" was either lost on the link or never sent — ` +
            `what arrived here: ${this.wireObservation(state)})`,
      )
    }

    const text = new TextDecoder().decode(response)
    console.log('[sendFile] offer response', { text, sessionId })
    let offset = 0
    if (text.startsWith('RESUME:')) {
      offset = parseInt(text.slice(7), 10) || 0
    } else if (text !== 'OK') {
      this.setPhase(state, 'failed')
      this.activeTransfers.delete(sessionId)
      throw new Error(`File transfer to ${dest} failed: unexpected response "${text}"`)
    }
    this.setPhase(state, 'transferring')

    const remaining = compressed.slice(offset)
    const chunks: Uint8Array[] = []
    for (let i = 0; i < remaining.length; i += this.blockSize) {
      chunks.push(remaining.slice(i, i + this.blockSize))
    }
    console.log('[sendFile] starting data transfer', { chunks: chunks.length, sessionId })

    await this.sendReliable(state, chunks, (sentBytes) => {
      this.onProgress?.(filename, Math.min(offset + sentBytes, compressed.byteLength), compressed.byteLength, sessionId)
    })

    this.setPhase(state, 'complete')
    console.log('[sendFile] data transfer complete', { sessionId })
    this.onProgress?.(filename, compressed.byteLength, compressed.byteLength, sessionId)
    await this.sessionManager.endSession(sessionId)

    return sessionId
  }

  // Accepts a pending incoming offer and tells the sender to start streaming
  // data. Resuming a partial download isn't implemented (no persisted partial
  // state across sessions), so this always replies "OK".
  async acceptOffer(sessionId: number): Promise<void> {
    const state = this.activeTransfers.get(sessionId)
    // Accept both 'awaiting-offer' (offer just arrived, auto-ack) and
    // 'awaiting-accept' (manual accept via UI) — the reference D-RATS
    // auto-acks every offer immediately without user interaction.
    if (!state || (state.phase !== 'awaiting-offer' && state.phase !== 'awaiting-accept')) return

    const answer = new TextEncoder().encode('OK')
    // The reference numbers the receiver's answer as block 0 — the same number its own
    // offer block would have had, because each side counts its own blocks from 0. It has
    // to be captured before nextSeq() advances the counter, or the answer would go out as
    // block 1 and the peer's ack for block 0 could never match it.
    const answerSeq = state.oseq
    state.oseq = (state.oseq + 1) % 256

    await this.sendDataBlock(state, answerSeq, answer)
    // The reference sends the answer with `timeout=0` — `ackd_event.wait(0)` returns
    // immediately, which is why D-RATS logs "No ACK received (probably canceled)" and
    // leaves all the retrying to its worker thread. Asking for the ack here is our
    // addition; a real peer answers it from its received list, so it is wire-safe.
    await this.sendReqAck(state, [answerSeq])
    if (this.isCancelled(state)) return

    this.setPhase(state, 'awaiting-block')
    // Detached on purpose: handleIncoming is awaited by the routing chain, so blocking
    // here on the peer's first data block would stop the very frame we are waiting for
    // from ever being processed. This is the faithful port of the reference's worker
    // thread, and it is what a field test sees as the transfer moving.
    void this.awaitFirstBlock(state, answerSeq, answer)
  }

  // The receive-side half of the retry schedule. Three outcomes lead to three different
  // actions, so the wait has to tell them apart:
  //   - a data block: the transfer is moving, nothing left to do here;
  //   - an ACK that does not cover our answer: the peer saw the request but never
  //     received the answer, so the answer goes out again (send_blocks() re-sends data
  //     only once an ACK frame has actually arrived);
  //   - silence: only the request is repeated, as send_blocks() does while an ack is
  //     still outstanding.
  // Once the peer has acknowledged the answer there is nothing left to resend, so the only
  // protection is the idle window: a peer can hold our answer and still never put a block
  // on the air. Without a deadline the transfer just closes with no cause — which is what
  // a field test sees as a row stuck at 0% and cannot explain.
  private async awaitFirstBlock(state: TransferState, answerSeq: number, answer: Uint8Array): Promise<void> {
    const deadline = Date.now() + this.idleTimeoutMs
    // The cause names what the wire actually did during the wait, not what a timeout would
    // imply: "the peer stopped answering" is only true when nothing answered, and on the real
    // link the peer kept answering while its data blocks arrived undecodable — a completely
    // different fault, with a different fix.
    const idleReason = (cause: string) =>
      `no data block from ${state.destStation} within ${Math.round(this.idleTimeoutMs / 1000)}s of our answer ` +
      `(${cause}; what arrived here: ${this.wireObservation(state)}; ` +
      `we read blocks of ${this.blockSize} bytes, so the peer has to be configured with the same value)`
    const stop = (reason: string) => {
      this.failTransfer(state, reason)
      void this.sessionManager.endSession(state.sessionId)
    }

    // Mirrors the worker thread: one pass = one send, then a paced wait. `waitingForAck`
    // is stateful.py's flag of the same name — while it is set a pass only re-requests the
    // ack, and any ACK frame (even one that acks nothing) clears it, so the answer block
    // goes out again on the next pass. `attempt` is `__attempts`, which any reply zeroes
    // and silence grows, producing the 4s/8s/12s schedule.
    let attempt = 0
    let waitingForAck = true

    while (!this.isCancelled(state) && state.phase === 'awaiting-block') {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        stop(idleReason(this.receiveIdleCause(state)))
        return
      }
      if (attempt >= FILE_MAX_RETRIES) {
        stop(
          `no ACK for our answer block from ${state.destStation} after ${FILE_MAX_RETRIES} requests ` +
            `(${this.peerAnswerState(state)})`,
        )
        return
      }

      if (waitingForAck) {
        await this.sendReqAck(state, [answerSeq])
      } else {
        await this.sendDataBlock(state, answerSeq, answer)
      }

      const activity = await this.waitForActivity(
        state.sessionId,
        answerSeq,
        Math.min(remaining, this.minTimeoutMs * (attempt + 1)),
      )
      if (this.isCancelled(state) || state.phase !== 'awaiting-block') return
      // A data block means the transfer is moving; deliverInOrder owns the phase from here.
      if (activity.kind === 'data') return

      if (activity.acked.has(answerSeq)) {
        // Nothing is outstanding any more, so the reference's worker would simply sit on
        // its idle timeout here. Re-requesting on every reply would turn this into a spin
        // loop against a peer that answers each request immediately, so the only thing
        // left is one long wait for the first block.
        const settled = await this.waitForActivity(state.sessionId, answerSeq, deadline - Date.now())
        if (this.isCancelled(state) || state.phase !== 'awaiting-block') return
        if (settled.kind === 'data') return
        stop(idleReason('the answer was acked'))
        return
      }

      if (activity.kind === 'ack') {
        // The peer saw the request but never got the block — recv_blocks() clears
        // waiting_for_ack and zeroes __attempts on any ACK, so the block is re-sent.
        attempt = 0
        waitingForAck = false
      } else {
        attempt += 1
        waitingForAck = true
      }
    }
  }

  // Cancels an in-progress transfer, either direction — e.g. a user-clicked
  // Abort. sendReliable's retry loop checks for this phase so an outgoing
  // transfer actually stops instead of continuing to retry against a
  // session that's being torn down. Also wakes up anything blocked in
  // waitForAck/waitForData right now, so cancelling takes effect
  // immediately instead of waiting out whichever timeout happens to be in
  // flight (up to FILE_OFFER_RESPONSE_TIMEOUT_MS = 20s otherwise).
  cancelTransfer(sessionId: number): void {
    const state = this.activeTransfers.get(sessionId)
    if (!state || state.phase === 'complete' || state.phase === 'failed') return

    state.phase = 'failed'

    const ackWaiter = this.ackWaiters.get(sessionId)
    if (ackWaiter) {
      this.ackWaiters.delete(sessionId)
      ackWaiter({ seqs: new Set(), frameSeen: false }, true)
    }
    const dataWaiter = this.dataWaiters.get(sessionId)
    if (dataWaiter) {
      this.dataWaiters.delete(sessionId)
      dataWaiter()
    }
    const activityWaiter = this.activityWaiters.get(sessionId)
    if (activityWaiter) {
      this.activityWaiters.delete(sessionId)
      activityWaiter({ kind: 'nothing', acked: new Set<number>() }, true)
    }

    void this.sessionManager.endSession(sessionId)
  }

  getTransfer(sessionId: number): TransferState | undefined {
    return this.activeTransfers.get(sessionId)
  }

  getCompletedData(sessionId: number): Uint8Array | null {
    const state = this.activeTransfers.get(sessionId)
    if (!state || state.phase !== 'complete') return null
    return state.decodedData
  }
}
