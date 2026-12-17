import type { AppConfig, DDT2Frame, FileTransferFailure, FileTransferPhase } from '../types'
import { SessionManager } from './session-mgr'
import { SESSION_TYPE_FILEXFER } from './control'
import { deflate, inflate, ENCODED_HEADER, ENCODED_TRAILER, HEADER_SIZE } from './ddt2'
import { yencodeLength } from './yencode'
import type { DecodeFailureReason } from './decode-failure'
// The same name rule the Local pane uses. A `.part` name is built from a peer-supplied
// filename, so both paths have to reject the same shapes; keeping it in one place is what
// stops the engine writing where the pane would refuse.
import { isWritableName } from './local-files'

// Default D-RATS Python values (config_defaults.py: ddt_block_size=512, ddt_block_outlimit=4).
// These match what a standard D-RATS peer expects — the block size is NOT negotiated on the
// wire, so both sides MUST agree. We use the Python defaults to maximize compatibility.
// These are only the fallback defaults: the configured values do reach the engine, through
// setBlockParams() at init and again whenever the config changes (useDratsEngine.ts). So the
// UI is not bypassed, and a field test can lower the block size on both sides.
export const DEFAULT_FILE_BLOCK_SIZE = 512
export const FILE_BLOCK_SIZE_MIN = 32
export const FILE_BLOCK_SIZE_MAX = 4096
// stateful.py's `outlimit` (`ddt_block_outlimit`, UI range 1–32). Matches D-RATS Python default.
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

// Config → engine, in one place. The panel clamps through the same functions used here, so the
// block size the operator reads on screen is the block size that goes on the wire; the two ends of
// a field link have to agree on it because a block carries no size field.
export function blockParamsFromConfig(config: AppConfig): {
  blockSizeBytes: number
  pipelineBlocks: number
} {
  return {
    blockSizeBytes: clampBlocksize(config.blockSizeBytes),
    pipelineBlocks: clampPipelineBlocks(config.pipelineBlocks),
  }
}

// The reference's own window cap (stateful.py: `hardlimit = (1 << 12) / block_size`), floor 2.
export function windowBlocksFor(blockSize: number, pipeline: number): number {
  return Math.max(2, Math.min(pipeline, Math.floor(4096 / blockSize)))
}

// The same window with the dynamic part `queue_next()` adds: `out_limit + __full_acks`, clamped to
// [2, floor(4096/block_size)]. `windowBlocksFor` is the configured number the UI shows and the peer
// has to be set to; this is what the reference is actually using at any moment, and a fixed window
// cannot reproduce it — a peer running the reference will not agree with one.
export function windowLimitFor(blockSize: number, pipeline: number, fullAcks: number): number {
  const hardLimit = Math.floor(4096 / blockSize)
  const limit = pipeline + fullAcks
  if (limit < 2) return 2
  return Math.min(limit, hardLimit)
}
// Base REQACK wait, in ms — D-RATS's stateful.py grows this per attempt
// (4s, 8s, 12s, 16s... i.e. base * (attempt+1)) rather than using a fixed
// wait, since a real half-duplex radio link's round trip can easily exceed
// a short fixed timeout, causing spurious retries. This is the schedule *after*
// a request has gone unanswered; the first wait for a window is an estimate from
// the measured link rate (see `ackWaitMs`), not this number.
export const FILE_MIN_TIMEOUT_MS = 4000
export const FILE_OFFER_RESPONSE_TIMEOUT_MS = 20000
// stateful.py's `is_timeout()`: the first wait for a window is not a fixed number but
// `pending_wire_bytes / rate * 1.5`, where `rate` is the round-trip rate the session has
// measured and 80 when nothing has been measured yet, with a 12 s floor so a small request
// cannot be mistaken for an instant turnaround. On the 2026-11-29 field link this is what
// decides how many bursts go on the air: with blocks of 64 bytes and a window of 2 the
// reference waits ~12 s per pass, while a fixed 4 s wait retried three times as often —
// and the part of a transmission that never arrives is its beginning, so more passes means
// more lost heads, not more chances.
// The unit has to be kept as the reference computes it: it labels this "bps" but divides a
// byte count by seconds, so its 80 is 80 bytes/s (640 bps). Reading the label literally
// would make every wait eight times longer than the reference's.
export const FILE_MIN_LINK_RATE_BPS = 80
export const FILE_ACK_TIMEOUT_FLOOR_MS = 12000
// stateful.py's `calculate_rtt()` only trusts a measurement when the window was big enough
// (`size > 300`); otherwise it keeps the last known rate, or leaves it 0 so `is_timeout()`
// falls back to the worst case. Small request frames are therefore never measured.
export const RATE_MEASURE_MIN_BYTES = 300
// file.py's `write(data[offset:], timeout=120)`: the per-block ACK wait on the send side is
// 120 s, longer than the worker's 90 s idle bound, because a whole file is one `write()` and
// each block gets its own wait. The two bounds have to be reported as two numbers or a field
// log cannot be compared with the peer's debug output.
export const FILE_BLOCK_ACK_TIMEOUT_MS = 120000
// Sentinel for a wait that only a data block can satisfy. Block numbers are 0-255, so no answer can
// match it: after our answer has been acknowledged the worker has nothing left to send or re-request,
// and its pass is the reference's `event.wait(IDLE_TIMEOUT)` — a timer. A wait that a peer's answer
// can resolve is a microtask, and a loop whose every pass is a microtask never yields to the timer
// queue, so the backoff and the idle bound both stop working while the loop runs. Keeping the pass on
// a timer is what makes the bound fire against a peer that answers every request.
const DATA_ONLY_SEQ = -1

// `is_timeout()`, in milliseconds, for the pass that is about to be waited out. It is not one
// number: the first wait for a window is the rate estimate with the 12 s floor, and from the
// second pass on it is the per-attempt backoff (`4 + attempts*4` seconds), which is what a field
// log sees as the passes slowing down. Kept as a pure function so the two branches can be checked
// without waiting out a real link.
export function windowWaitMsFor(opts: {
  pendingWire: number
  // Rate already measured for this session; 0 means nothing trustworthy yet.
  rateBps: number
  attempt: number
  floorMs: number
  minTimeoutMs: number
  minRateBps: number
}): number {
  if (opts.attempt > 0) return opts.minTimeoutMs * (opts.attempt + 1)
  const rate = opts.rateBps > 0 ? opts.rateBps : opts.minRateBps
  if (rate <= 0) return opts.floorMs
  // `pending_wire / rate` is seconds; x1500 is the reference's 1.5 factor in ms.
  return Math.max(opts.floorMs, (opts.pendingWire / rate) * 1500)
}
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

// What the progress line has to carry to be comparable with D-RATS's own
// `"<pct>% <speed B/s> (<Total> <bytes>) (<n> retries)"`: the rate measured over the whole
// transfer and the number of blocks put on the air again. Without retries a field test cannot
// tell a link that is working slowly from a link that is working at all.
export type FileTransferProgressInfo = {
  speedBps: number
  retries: number
  // Bytes already taken from a `<name>.part` when this transfer started, so a resumed row can
  // say where it began instead of looking like it started from 0.
  resumedFrom: number
}

export type FileTransferProgressCallback = (
  filename: string,
  transferred: number,
  total: number,
  sessionId: number,
  info?: FileTransferProgressInfo,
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
export type { FileTransferPhase } from '../types'
export type FileTransferPhaseCallback = (sessionId: number, phase: FileTransferPhase) => void
// The reason a transfer ended without moving, named from the engine's own view: which side lost the
// packet, and what we were waiting for when it stopped. The phase is part of it because the block
// number cannot say which of the two it is — see `FileTransferFailure` in types.
export type FileTransferFailureCallback = (failure: FileTransferFailure) => void

// The error a stalled transfer throws to its caller. The phase has to travel with it: a component that
// catches an error outside the engine has the sentence but not the phase, and the phase is only known
// inside the loop that was waiting. So the engine reports the stall through `failTransfer()` and hands
// the caller the same fact as data, not as a sentence to re-parse.
export class FileTransferError extends Error {
  phase: FileTransferPhase

  constructor(message: string, phase: FileTransferPhase, cause?: unknown) {
    super(message)
    this.name = 'FileTransferError'
    this.phase = phase
    // `cause` is the standard field for what an error is wrapping (ES2022), so the underlying fact — a
    // stream that would not inflate, for example — survives instead of being flattened into the message.
    if (cause !== undefined) this.cause = cause
  }
}

// An ACK is a real answer even when it acks nothing (the reference logs
// "Sending NAK for block %i" but never puts a NAK on the wire — the payload is
// simply the subset of blocks the receiver has). So a wait has to know whether
// a frame arrived, not only which blocks it acknowledged.
// `bytes` is the wire size of the answer (header + payload), which is half of what
// stateful.py's `calculate_rtt()` divides by elapsed time; without it a rate can only
// be estimated from what we sent, and the reference measures the round trip.
interface AckInbox {
  seqs: Set<number>
  frameSeen: boolean
  bytes: number
}

// An answer only counts as progress when it acknowledges what the wait is asking for.
function covers(acked: Set<number>, wanted: number[]): boolean {
  return wanted.length > 0 && wanted.every((s) => acked.has(s))
}

// The rate estimate is only comparable with the peer's debug log if it is built from the same
// quantities the reference divides by, and those are two different units:
//   - sent side: `block._xmit_z` = 25-byte header + compressed payload, no markers, no escapes;
//   - received side: `len(frame.get_packed())`, the frame as it appears on the wire.
// A third unit would give a different rate, and therefore a different number of passes per
// minute, which is exactly the behaviour a field log is being compared against.
function sentWireSize(payloadBytes: number): number {
  return HEADER_SIZE + payloadBytes
}

// The quantity the reference's rate divides by on the received side. When the frame came from a
// real span we already have it; for a frame built in memory (a test harness) the best available
// equivalent is the escaped length of the payload, which is what get_packed() would produce for
// an uncompressed frame.
function receivedWireSize(frame: DDT2Frame): number {
  return frame.wireBytes ?? ENCODED_HEADER.length + yencodeLength(frame.data) + ENCODED_TRAILER.length
}

// A data block as the reference's outq holds it: sequence number, payload, and whether it has
// already been put on the air. `send_blocks()` counts a retry when it re-sends a block whose
// sent flag was already set, so the count in the progress line is re-sent blocks, not passes.
interface DataBlock {
  seq: number
  data: Uint8Array
  sent: boolean
}

// The receive-side wait has to tell three outcomes apart, because they lead to
// different actions: a data block (the transfer is moving), an ACK that does not
// cover our answer (the peer saw the request but never got the block, so the block
// goes out again), or silence (only the request is repeated, as send_blocks() does
// while an ack is still outstanding).
type ReceiveActivity = { kind: 'data' | 'ack' | 'nothing'; acked: Set<number> }

// Where a half-received file survives between sessions. The reference keeps it as
// `<name>.part` in its download_dir: the compressed prefix, not a partial file on disk,
// because a zlib stream cannot be decompressed halfway. A new session for the same name
// then answers `RESUME:<offset>` instead of "OK" and the sender streams from that byte.
// On a link that carries ~120 bytes per attempt this is the only mechanism that can finish
// a file, since no single session can hold the whole stream. The engine is given the store
// so the same logic runs against a real picked folder and against a test double.
// Implementations must treat the filename as peer-supplied: reject a name with a slash or a
// lone dot before touching the filesystem.
export interface PartialFileStore {
  read(filename: string): Promise<Uint8Array | null>
  write(filename: string, data: Uint8Array): Promise<void>
  remove(filename: string): Promise<void>
}

// 'offer-unacked' is the sender waiting for the offer block itself to be
// acknowledged; 'awaiting-response' is the sender after that ack, waiting for
// the peer's "OK"; 'awaiting-block' is the receiver after it has answered, waiting
// for the first data block. They are different failures and must not look the same
// in the UI: on a lossy link the first is far more common, and all of them show 0%.
// The engine's phases are the ones in types (`FileTransferPhase`), so the engine, the row and the
// wording function cannot disagree about what a phase is called.
type TransferPhase = FileTransferPhase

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
  // proves it reads us, no answer at all proves it does not. `answers` is how many there
  // were, because a peer that answers every request is not a peer that is delivering, and
  // a line that only says "answered" cannot tell one answer from forty.
  lastAnswer: 'empty_ack' | 'acked' | 'silent' | null
  answers: number
  // stateful.py's `__full_acks`: the window is not the configured number but that number
  // plus this counter, which grows while an ACK leaves blocks outstanding and shrinks when
  // an ACK covers everything or a request has to be asked again. A fixed window cannot show
  // this, and a peer that runs the reference will not agree with one.
  fullAcks: number
  // `stats["retries"]` and the clock it is measured from, so a progress line can be read the
  // same way as the peer's own ("<pct>% <speed B/s> (<Total> <bytes>) (<n> retries)").
  retries: number
  transferred: number
  startAt: number
  // `self._rtr`, the round-trip rate in bytes/second, and the measurement window that
  // produces it. Only a window bigger than RATE_MEASURE_MIN_BYTES is trusted.
  measuredRate: number
  rttStart: number
  rttSize: number
  // Bytes taken from a `<name>.part` before the answer went out, so a resumed transfer
  // reports its progress from the offset instead of from 0.
  resumedFrom: number
  // Whether this transfer has already left its `.part` behind, so the completed file and the
  // failure path cannot both write it.
  partialSaved: boolean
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
  private ackTimeoutFloorMs = FILE_ACK_TIMEOUT_FLOOR_MS
  private blockAckTimeoutMs = FILE_BLOCK_ACK_TIMEOUT_MS
  private minRateBps = FILE_MIN_LINK_RATE_BPS
  // Set by the layer that owns a real filesystem (the Files tab's picked folder) so a
  // stalled download leaves a `.part` behind and the next session can resume from it.
  // Without a store the engine behaves as it always has: every offer answered "OK",
  // every session starting the file from byte 0.
  private partialStore: PartialFileStore | null = null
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

      this.activeTransfers.set(
        localId,
        this.makeState({
          sessionId: localId,
          destStation: sourceStation,
          direction: 'receive',
          phase: 'awaiting-offer',
        }),
      )
    })
  }

  // Both directions need the same counters (window growth, retries, measured rate), which is
  // why the state is built here once instead of in two places that had already drifted apart.
  private makeState(init: {
    sessionId: number
    destStation: string
    direction: 'send' | 'receive'
    phase: TransferPhase
  }): TransferState {
    return {
      sessionId: init.sessionId,
      destStation: init.destStation,
      filename: '',
      totalSize: 0,
      originalSize: 0,
      direction: init.direction,
      phase: init.phase,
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
      answers: 0,
      fullAcks: 0,
      retries: 0,
      transferred: 0,
      startAt: Date.now(),
      measuredRate: 0,
      rttStart: 0,
      rttSize: 0,
      resumedFrom: 0,
      partialSaved: false,
    }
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
  // transfer actually report its cause has to be able to shorten it. The floor is
  // part of the schedule, not decoration: the first wait for a window is the rate
  // estimate with a 12 s minimum, and a test that only shortens the base would still
  // sit on the floor.
  setHandshakeTiming(opts: {
    minTimeoutMs?: number
    idleTimeoutMs?: number
    timeoutFloorMs?: number
    blockAckTimeoutMs?: number
    minRateBps?: number
  }): void {
    if (opts.minTimeoutMs !== undefined) this.minTimeoutMs = opts.minTimeoutMs
    if (opts.idleTimeoutMs !== undefined) this.idleTimeoutMs = opts.idleTimeoutMs
    if (opts.timeoutFloorMs !== undefined) this.ackTimeoutFloorMs = opts.timeoutFloorMs
    if (opts.blockAckTimeoutMs !== undefined) this.blockAckTimeoutMs = opts.blockAckTimeoutMs
    if (opts.minRateBps !== undefined) this.minRateBps = opts.minRateBps
  }

  // Given by the layer that owns a real folder. Null keeps the old behaviour: no `.part`
  // is ever written, and no `RESUME` is ever sent.
  setPartialStore(store: PartialFileStore | null): void {
    this.partialStore = store
  }

  // Clamped to the reference's ranges (config UI: block size 32–4096 in steps of 32,
  // pipeline blocks 1–32). A peer's block size cannot be negotiated on the wire, so the
  // clamping is what keeps us inside the values a real D-RATS installation accepts.
  setBlockParams(opts: { blockSizeBytes?: number; pipelineBlocks?: number }): void {
    if (opts.blockSizeBytes !== undefined) this.blockSize = clampBlocksize(opts.blockSizeBytes)
    if (opts.pipelineBlocks !== undefined) this.pipelineBlocks = clampPipelineBlocks(opts.pipelineBlocks)
  }

  // The dynamic window the reference actually uses: `out_limit + __full_acks`, clamped to
  // [2, floor(4096/block_size)]. `windowBlocksFor` (the configured number) is what the UI shows and
  // what a peer has to be configured to; this is what the reference is using at any moment, and a
  // fixed window cannot reproduce it — a peer running the reference will not agree with one.
  private windowLimit(state: TransferState): number {
    return windowLimitFor(this.blockSize, this.pipelineBlocks, state.fullAcks)
  }

  // The two waits stateful.py actually distinguishes, which one fixed timeout cannot express:
  //   - the first wait for a window is `pending_wire / rate * 1.5` with a 12 s floor, so a small
  //     request is not mistaken for an instant turnaround;
  //   - once a request has gone unanswered, the schedule becomes `4 + attempts*4` seconds.
  // This is `is_timeout()`, in ms, for the pass that is about to be waited out.
  private windowWaitMs(state: TransferState, pendingWire: number, attempt: number): number {
    return windowWaitMsFor({
      pendingWire,
      rateBps: state.measuredRate,
      attempt,
      floorMs: this.ackTimeoutFloorMs,
      minTimeoutMs: this.minTimeoutMs,
      minRateBps: this.minRateBps,
    })
  }

  // `calculate_rtt()`: only a window bigger than 300 bytes is trusted, so the small
  // REQACK/ACK exchanges never change the rate. On the 2026-11-29 link every frame that
  // arrived was one of those small frames, which is why the reference kept estimating the
  // worst-case 80 B/s and never shortened its waits.
  private measureRate(state: TransferState, answerBytes: number, pendingWire: number): void {
    if (state.rttStart === 0) return
    state.rttSize += answerBytes + pendingWire
    const seconds = (Date.now() - state.rttStart) / 1000
    if (state.rttSize > RATE_MEASURE_MIN_BYTES && seconds > 0) {
      state.measuredRate = state.rttSize / seconds
    }
    state.rttStart = 0
    state.rttSize = 0
  }

  // Progress in the shape a field log compares with the peer's own line: percentage from the
  // bytes counted so far, the rate since the transfer started, and the re-sent blocks.
  private reportProgress(state: TransferState): void {
    const seconds = (Date.now() - state.startAt) / 1000
    this.onProgress?.(
      state.filename,
      Math.min(state.transferred, state.totalSize),
      state.totalSize,
      state.sessionId,
      {
        speedBps: seconds > 0 ? Math.round(state.transferred / seconds) : 0,
        retries: state.retries,
        resumedFrom: state.resumedFrom,
      },
    )
  }

  // `<name>.part` is what a stalled download leaves behind, and it is the compressed prefix, not
  // a half-written file: a zlib stream cannot be decompressed halfway. The next session for the
  // same name answers `RESUME:<offset>` and the sender streams from that byte, so a file can
  // finish across several sessions on a link that carries ~120 bytes per attempt.
  private partKey(filename: string): string {
    return `${filename}.part`
  }

  // A peer-supplied name is not usable as a path, so the part file is only read or written
  // when the name is one the filesystem can accept. Without this a garbled offer (a name from a
  // checksum-mismatched frame) would reach the File System Access API as a slash or a lone dot.
  private async readPartial(filename: string): Promise<Uint8Array | null> {
    if (!this.partialStore || !isWritableName(filename)) return null
    try {
      return await this.partialStore.read(this.partKey(filename))
    } catch (err) {
      console.warn('[FileTransfer] Could not read the partial file:', err)
      return null
    }
  }

  private async removePartial(filename: string): Promise<void> {
    if (!this.partialStore || !isWritableName(filename)) return
    try {
      await this.partialStore.remove(this.partKey(filename))
    } catch (err) {
      console.warn('[FileTransfer] Could not remove the partial file:', err)
    }
  }

  private async persistPartial(state: TransferState): Promise<void> {
    if (!this.partialStore || state.direction !== 'receive' || state.receivedBytes === 0) return
    // The completed file and the failure paths both reach this, and a part file written after the
    // transfer is already complete would be a stale prefix the next session resumes from — so one
    // write per transfer is enough.
    if (state.partialSaved) return
    state.partialSaved = true
    try {
      const compressed = new Uint8Array(state.receivedBytes)
      let offset = 0
      for (const chunk of state.chunks) {
        compressed.set(chunk, offset)
        offset += chunk.byteLength
      }
      await this.partialStore.write(this.partKey(state.filename), compressed)
    } catch (err) {
      // A partial file that cannot be written is reported as itself: the transfer did not
      // fail because of this, but the next session will not be able to resume from it.
      console.warn('[FileTransfer] Could not save the partial file:', err)
    }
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
    if (state.chunks.length > 0) {
      // Part of the stream arrived and then stopped, which is the field shape on a link that can
      // carry small frames but not a whole block: the bytes that arrived are kept as the part file,
      // so the next session for the same name resumes from them instead of starting at 0.
      return (
        `the link carried ${state.chunks.length} block(s) (${state.receivedBytes} of ` +
        `${state.totalSize} bytes) and then stopped; the prefix is kept as the part file so the next ` +
        'session can resume from it'
      )
    }
    if (state.lastAnswer === 'empty_ack') {
      return `the peer answered ${state.answers} time(s) with an ACK that acks nothing, so it never received our answer block`
    }
    if (state.lastAnswer === 'silent') return 'nothing answered during the wait'
    if (state.answers > 0) return `the peer answered ${state.answers} time(s) but never sent a data block`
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
  // waiting for when it stopped — and the phase it was sitting in, because the block
  // number alone cannot: block 0 is the offer on the send side and our own answer on
  // the receive side. The reference reports its failure from inside the loop that owns
  // the phase (`status()` in `send_file()`/`recv_file()`) and its caller only ever sees
  // "Failed to send file (incomplete)", so the phase is captured here, before `failed`
  // replaces it, and both sides report through this one path: the engine's event for the
  // detached receive-side wait, and the same fact as data for the caller that created the row.
  private failTransfer(state: TransferState, reason: string, cause?: unknown): FileTransferError {
    const stalledIn = state.phase
    this.setPhase(state, 'failed')
    // A stalled download leaves its compressed prefix behind, which is what `recv_file()` does on
    // a session that ends incomplete: the next offer for the same name is answered with
    // RESUME:<size> and the transfer continues from there instead of starting at 0. Nothing is
    // saved when nothing arrived, and the write itself is never the cause reported here.
    void this.persistPartial(state)
    this.onFailure?.({ sessionId: state.sessionId, station: state.destStation, phase: stalledIn, reason })
    return new FileTransferError(reason, stalledIn, cause)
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
      state.answers += 1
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

    console.log('[FileTransfer] handleIncoming', { sessionId, type, seq, phase: state.phase, direction: state.direction })

    // Any decoded frame on this session is evidence the peer is answering, whether it is a
    // block, an ack or a request for an ack — so it counts even when it changes nothing.
    state.framesSeen += 1

    if (type === STATEFUL_TYPE_DAT) {
      console.log('[FileTransfer] DAT frame', { seq, dataLen: frame.data?.byteLength, phase: state.phase })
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
        // The offer stays in recvList: the sender REQACKs it like any other
        // block and an ack is built from recvList, so dropping it here would
        // answer the request with an empty ACK and the offer would be
        // retransmitted until the idle window runs out. expectedSeq is already
        // (seq + 1) % 256 from above — the offer consumed block 0 and the
        // file's blocks continue from 1, on both sides. A retransmitted offer
        // is caught by the duplicate check above, because the offer is still
        // in recvList at that point.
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
        inbox = { seqs: new Set(), frameSeen: false, bytes: 0 }
        this.pendingAcked.set(sessionId, inbox)
      }
      inbox.frameSeen = true
      // The wire size of the answer, not only its payload: `calculate_rtt()` divides the bytes that
      // arrived by the elapsed time, and this answer is half of the measurement.
      inbox.bytes += receivedWireSize(frame)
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
    console.log('[FileTransfer] deliverInOrder', { 
      sessionId: state.sessionId, 
      direction: state.direction, 
      phase: state.phase,
      seq, expectedSeq: state.expectedSeq, 
      receivedBytes: state.receivedBytes, totalSize: state.totalSize,
      dataLen: data.byteLength 
    })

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
      console.log('[FileTransfer] COMPLETION CHECK', { 
        receivedBytes: state.receivedBytes, 
        totalSize: state.totalSize, 
        chunks: state.chunks.length,
        phase: state.phase,
        direction: state.direction,
        filename: state.filename 
      })
      // Every chunk is a blind byte-slice of one continuous zlib stream
      // (see sendFile) — concatenate everything before inflating once, not
      // per block, or the result is still-compressed garbage.
      const compressed = new Uint8Array(state.receivedBytes)
      let offset = 0
      for (const chunk of state.chunks) {
        compressed.set(chunk, offset)
        offset += chunk.byteLength
      }
      console.log('[FileTransfer] Compressed data hex (first 64B):', Array.from(compressed.slice(0, 64)).map(b => b.toString(16).padStart(2, '0')).join(' '))

      try {
        state.decodedData = await inflate(compressed)
        console.log('[FileTransfer] Inflate OK, decoded length:', state.decodedData?.length)
        this.setPhase(state, 'complete')
        // `recv_file()` removes the part file after a successful write: the file is complete, so
        // a leftover prefix would make the next session for the same name answer RESUME with an
        // offset the peer cannot match, and the file would be written with a duplicated head.
        await this.removePartial(state.filename)
      } catch (err) {
        // A stream that cannot be inflated is kept as the compressed prefix, which is exactly what
        // `recv_file()` does on a `zlib.error`: write `<name>.part` and let the next session resume
        // from it. On a link that cannot carry a whole file this is the difference between a
        // transfer that eventually finishes and one that starts from 0 every time.
        await this.persistPartial(state)
        this.failTransfer(
          state,
          `received data did not inflate: ${err instanceof Error ? err.message : String(err)}`,
          err,
        )
        console.error(`[FileTransfer] Failed to inflate received data for "${state.filename}":`, err)
      }
      void this.sessionManager.endSession(state.sessionId)
    }

    state.transferred = state.receivedBytes
    this.reportProgress(state)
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
    // LOGGING: This is where each data block becomes a DDT2 frame - critical for RF debugging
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
    console.log('[FileTransfer][WIRE] sending DAT block | seq:', seq, '| len:', data.length, '| dest:', state.destStation, '| source:', this.sessionManager.getStation(), '| session:', state.sessionId)
    console.log('[FileTransfer][WIRE] frame header hex:', {
      magic: 0xdd,
      seq: seq,
      session: state.sessionId,
      type: STATEFUL_TYPE_DAT,
      length: data.length,
      source: this.sessionManager.getStation(),
      dest: state.destStation,
    })
    console.log('[FileTransfer][WIRE] payload hex (first 32B):', Array.from(data.slice(0, Math.min(32, data.length))).map(b => b.toString(16).padStart(2, '0')).join(' '))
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
  // An answer that arrived before the wait was registered is still an answer, but reading it has to go
  // through the timer queue. Resolving it in the same microtask chain makes every pass a microtask, and a
  // peer that answers as fast as it is asked then keeps the loop out of the timer queue altogether: the
  // backoff and the idle bound are both timers, so neither can fire while the loop runs — which is how a
  // worker pins a process at 100% CPU and reports nothing. The reference cannot do this because its pass
  // is `event.wait(timeout)`: the wait is always a timer, and only `write()` or `set_state()` wake it.
  private yieldTo(settle: () => void): void {
    setTimeout(settle, 0)
  }

  private waitForAck(state: TransferState, wanted: number[], timeoutMs: number): Promise<AckInbox> {
    const sessionId = state.sessionId
    const inbox = this.pendingAcked.get(sessionId)
    if (inbox && covers(inbox.seqs, wanted)) {
      this.pendingAcked.delete(sessionId)
      return new Promise((resolve) => this.yieldTo(() => resolve(inbox)))
    }

    return new Promise((resolve) => {
      const settle = (result: AckInbox): void => {
        this.ackWaiters.delete(sessionId)
        clearTimeout(timer)
        this.yieldTo(() => resolve(result))
      }
      const timer = setTimeout(
        () => settle(this.pendingAcked.get(sessionId) ?? { seqs: new Set(), frameSeen: false, bytes: 0 }),
        timeoutMs,
      )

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
      return new Promise((resolve) => this.yieldTo(() => resolve(already)))
    }

    return new Promise((resolve) => {
      const settle = (activity: ReceiveActivity): void => {
        this.activityWaiters.delete(sessionId)
        clearTimeout(timer)
        // The window's facts are read once. A pass that resolves without consuming them makes the
        // next pass read the same answer again, and a stale "answered with nothing" then looks like
        // a fresh answer: `stateful.py:373` clears `waiting_for_ack` only when an ACK frame
        // actually arrives, so a pass whose wait merely elapsed keeps re-requesting instead of
        // putting the block back on the air.
        this.pendingActivity.delete(sessionId)
        this.yieldTo(() => resolve(activity))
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
      return new Promise((resolve) => this.yieldTo(() => resolve(already)))
    }

    return new Promise((resolve) => {
      const settle = (reply: Uint8Array | null): void => {
        this.dataWaiters.delete(sessionId)
        clearTimeout(timer)
        this.yieldTo(() => resolve(reply))
      }
      const timer = setTimeout(() => settle(null), timeoutMs)

      this.dataWaiters.set(sessionId, () => {
        const reply = this.pendingReplies.get(sessionId) ?? null
        this.pendingReplies.delete(sessionId)
        settle(reply)
      })
    })
  }

  // Sends blocks as sequence-numbered data blocks in windows, acknowledging a window before
  // advancing (mod-256 block numbers, REQACK-driven ack, 4 KB window cap). The window is the
  // reference's dynamic one, not the configured pipeline: `pipeline + full_acks`, clamped to
  // [2, floor(4096/block_size)], because a peer running the reference will not agree with a fixed
  // window. `full_acks` grows while an ACK leaves blocks outstanding and shrinks when an ACK
  // covers the whole window (stateful.py:388-399); its two log strings are swapped relative to the
  // branches they sit in, so the behaviour is what has to be reproduced, not the wording. On a
  // stall this is the branch that makes the reference send *bigger* bursts while the peer keeps
  // answering with empty ACKs, which is the opposite of what a link that cannot carry a whole
  // block needs — that is why the operator sets pipeline and block size by hand instead of relying
  // on the growth. Blocks taken back out of the window go to the head of the queue rather than
  // being dropped: `BlockQueue.requeue()` appends to the list the worker pops from the end, so a
  // shrunken window is sent later. Two failures look identical in a progress bar and need
  // different handling — this is the difference a real RF link exposes:
  //   - nothing answers at all -> ask again with the growing backoff, which is
  //     stateful.py's `waiting_for_ack` short-circuit;
  //   - the peer answers with an ACK that acks none of our blocks -> it received
  //     the request but not the block, so the block itself must be sent again.
  // Only re-asking, as this function used to, can never recover a block lost on
  // the air: a peer cannot ack what it never received, so a transfer would sit
  // at 0% until the retry cap. The reference re-sends its `outstanding` blocks
  // on each pass, which is what makes a lossy link recover.
  // Progress advances when a block is *acknowledged* (`stats["sent_size"]` grows inside
  // `recv_blocks()`), not when it is put on the air, so a report here is a confirmed byte —
  // which is what a field log needs to tell a slow link from a dead one.
  private async sendReliable(state: TransferState, blocks: DataBlock[]): Promise<void> {
    // The reference's outq, in send order. `requeue()` puts a block back at the head of the
    // queue instead of dropping it, which is how a window that shrank gets sent later.
    const queue = [...blocks]
    const outstanding: DataBlock[] = []

    // `attempt` counts consecutive unanswered requests and drives the backoff; a reply — even
    // one that acks nothing — resets it, as the reference does. The reference puts no cap on
    // retransmission while the peer keeps answering: its worker re-sends the `outstanding` blocks
    // on every pass, which is what recovers a block lost on the air, and the only bound is
    // IDLE_TIMEOUT. `answered` counts the answers for reporting; `deadline` is the same bound, so
    // a link that answers every request but never receives a block ends with a named cause
    // instead of retransmitting the same block forever.
    let attempt = 0
    let answered = 0
    let reported = false
    let waitingForAck = false
    let deadline = Date.now() + this.idleTimeoutMs

    const queueNext = (): void => {
      const limit = this.windowLimit(state)
      const count = limit - outstanding.length
      if (count < 0) {
        // `queue_next()` requeues the tail to shrink the window; nothing is discarded.
        for (let i = 0; i < -count; i++) {
          const block = outstanding.pop()
          if (!block) break
          queue.unshift(block)
        }
        return
      }
      for (let i = 0; i < count; i++) {
        const block = queue.shift()
        if (!block) break
        // `queue_next()` pauses at the mod-256 boundary: it will not put a block 0 in the window
        // while earlier blocks are still outstanding, because the receiver only resets its
        // received list on a 0 following a 255 once the whole 0-255 range has been acknowledged.
        if (block.seq === 0 && outstanding.length > 0) {
          queue.unshift(block)
          return
        }
        outstanding.push(block)
      }
    }

    while (queue.length > 0 || outstanding.length > 0) {
      if (this.isCancelled(state)) {
        throw this.failTransfer(state, `File transfer to ${state.destStation} was cancelled`)
      }

      queueNext()
      if (outstanding.length === 0) {
        // Nothing in the window: either every block has been acknowledged, or the window was
        // emptied while the queue still held a block 0 (the boundary pause above). The second case
        // is the worker's "Short-circuit because we have things to send", and it must not end the
        // transfer.
        if (queue.length === 0) break
        continue
      }

      const pending = [...outstanding]
      const pendingWire = pending.reduce((sum, block) => sum + sentWireSize(block.data.byteLength), 0)
      // The window is reported in the failure lines as `<pipeline> blocks of <blocksize>`, because
      // a stalled transfer is diagnosed by comparing this against the peer's own "Block
      // size"/"Pipeline blocks" settings — the two have to be the same on a real link, and this is
      // the number actually in use, not the configured one.
      const windowSize = this.windowLimit(state)
      // One answer per pass, as the reference's worker consumes its inbound queue once per pass.
      this.pendingAcked.delete(state.sessionId)

      // `_rtt_measure` is reset at the start of a data pass and filled by the answer, so the rate
      // is measured over a round trip rather than over the request alone.
      state.rttStart = Date.now()
      state.rttSize = 0

      if (attempt >= FILE_MAX_RETRIES) {
        throw this.failTransfer(
          state,
          `File transfer to ${state.destStation} failed: no ACK for block(s) ` +
            `[${pending.map((b) => b.seq).join(', ')}] after ${FILE_MAX_RETRIES} attempts ` +
            `(${this.peerAnswerState(state)}; window ${windowSize} x ${this.blockSize} bytes)`,
        )
      }
      if (Date.now() > deadline) {
        const cause = answered > 0
          ? `the peer answered ${answered} time(s) without ever acknowledging the block — ` +
            'retransmitting the same block cannot recover it if the peer never receives it'
          : 'the peer stopped answering'
        throw this.failTransfer(
          state,
          `File transfer to ${state.destStation} failed: no progress on block(s) ` +
            `[${pending.map((b) => b.seq).join(', ')}] for ` +
            `${Math.round(this.idleTimeoutMs / 1000)}s (${cause}; ` +
            `what arrived here: ${this.wireObservation(state)}; ` +
            `we are sending ${windowSize} blocks of ${this.blockSize} bytes ` +
            `(configured pipeline ${this.pipelineBlocks}) — check the peer's Block size)`,
        )
      }

      if (waitingForAck) {
        // `send_blocks()` short-circuits to only a request while an ack is still outstanding, and
        // this is the branch that shrinks the window on a stall.
        await this.sendReqAck(state, pending.map((b) => b.seq))
        if (state.fullAcks > 0) state.fullAcks = 0
        else state.fullAcks -= 1
        attempt += 1
      } else {
        // LOGGING: This is the critical path - each block here is going onto the RF link
        console.log('[FileTransfer][DEBUG] RETRANSMISSION attemt', attempt, '| pending blocks:', pending.length, '| blockSize:', this.blockSize, '| windowSize:', windowSize)
        for (const block of pending) {
          // `stats["retries"]` counts blocks put on the air again, not passes.
          if (block.sent) state.retries += 1
          block.sent = true
          console.log('[FileTransfer][DEBUG] sending block seq:', block.seq, '| size:', block.data.byteLength, '| total retries:', state.retries)
          await this.sendDataBlock(state, block.seq, block.data)
        }
        await this.sendReqAck(state, pending.map((b) => b.seq))
      }

      const wanted = pending.map((b) => b.seq)
      const remaining = deadline - Date.now()
      if (remaining <= 0) continue
      const result = await this.waitForAck(
        state,
        wanted,
        Math.max(
          1,
          Math.min(remaining, Math.min(this.blockAckTimeoutMs, this.windowWaitMs(state, pendingWire, attempt))),
        ),
      )
      this.pendingAcked.delete(state.sessionId)
      if (result.seqs.size === 0 && !reported) {
        reported = true
        this.onNoAck?.(state.sessionId, state.destStation, wanted, result.frameSeen ? 'empty_ack' : 'silent')
      }
      if (result.frameSeen) answered += 1
      state.lastAnswer = result.seqs.size > 0 ? 'acked' : result.frameSeen ? 'empty_ack' : 'silent'
      this.measureRate(state, result.bytes, pendingWire)

      // Progress advances on acknowledged bytes, and only an answer that names a block in the
      // window can remove one from it.
      let ackedNow = 0
      for (const seq of result.seqs) {
        const index = outstanding.findIndex((block) => block.seq === seq)
        if (index < 0) continue
        ackedNow += outstanding[index]!.data.byteLength
        outstanding.splice(index, 1)
      }
      if (ackedNow > 0) {
        state.transferred += ackedNow
        this.reportProgress(state)
        // The bound is a window of inactivity, not a limit on how long a transfer may take: the
        // reference arms its deep sleep again at every pass, so a link that keeps acknowledging blocks
        // is never ended by it. Measuring the bound from the last progress is also the only way the
        // failure line's "for Ns" can be read as true — a fixed deadline measured from the start would
        // end a slow but working transfer and report it as silence.
        deadline = Date.now() + this.idleTimeoutMs
      }

      // stateful.py's accounting: recv_blocks() clears waiting_for_ack and zeros
      // __attempts on any ACK frame, and send_blocks() acts again only once
      // is_timeout() elapses. So an answer that acks nothing is not progress: the
      // block goes out on the next pass, which the paced wait above has already
      // produced. Silence keeps the counter growing, which is the backoff.
      if (result.frameSeen) {
        waitingForAck = false
        attempt = 0
        // `__full_acks` moves with whether this answer left anything outstanding: an ACK that
        // still has blocks in the window grows the window, an ACK that covered it shrinks it.
        if (outstanding.length > 0) {
          if (state.fullAcks >= 0) state.fullAcks += 1
          else state.fullAcks = 0
        } else {
          if (state.fullAcks > 0) state.fullAcks = 0
          else state.fullAcks -= 1
        }
      } else {
        attempt += 1
        waitingForAck = true
      }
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

    const state = this.makeState({
      sessionId,
      destStation: dest,
      direction: 'send',
      phase: 'offer-unacked',
    })
    state.filename = filename
    state.originalSize = data.byteLength
    state.totalSize = compressed.byteLength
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

    // `total_size = len(data) + len(offer) - offset`: the offer block is part of the counted
    // transfer, so the sender's percentage moves during the handshake. The receiver's total is the
    // size field in the offer (the compressed bytes only), which is also what the reference does —
    // the two totals are deliberately not the same number, and a progress bar that mixed them could
    // exceed 100%.
    state.totalSize = compressed.byteLength + offer.byteLength

    // Hard-coded block size for RF compatibility (link carries ~156 byte/frame max)
    const BLOCK_SIZE = this.blockSize
    
    console.log('[sendFile] sending offer', { sessionId })
    // The offer is an ordinary data block in the same outq, so it uses the same window, the same
    // REQACK and the same retransmission as the file's own blocks. It consumes the session's
    // block 0 and the file's own blocks continue from 1: the receiver keeps the offer in its
    // received list so it can ack it on request, so a data block re-using seq 0 would be dropped
    // as a duplicate of the offer and the transfer could never reach its total size. A fresh
    // transfer starts with oseq at 0, so nextSeq() numbers the offer 0.
    const offerBlock = { seq: this.nextSeq(state), data: offer, sent: false }
    console.log('[FileTransfer][DEBUG] sending offer block seq=0 | size:', offer.length, '| blockSize:', BLOCK_SIZE)
    await this.sendReliable(state, [offerBlock])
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
      // Both sides report the stall through `failTransfer()`, so the phase the transfer was sitting in
      // reaches the row even here: the caller that created the row cannot know that the offer was
      // already acknowledged and only the peer's answer is missing — that is what separates
      // `offer-unacked` from `awaiting-response`, and the two are fixed differently.
      const error = this.failTransfer(
        state,
        cancelled
          ? `File transfer to ${dest} was cancelled`
          : `File transfer to ${dest} failed: the offer was acknowledged but ` +
            `no answer arrived from ${dest} within ${Math.round(FILE_OFFER_RESPONSE_TIMEOUT_MS / 1000)}s ` +
            `(D-RATS has no reject path, so its "OK" was either lost on the link or never sent — ` +
            `what arrived here: ${this.wireObservation(state)})`,
      )
      this.activeTransfers.delete(sessionId)
      console.log('[sendFile] offer timeout/cancelled', { cancelled, sessionId })
      throw error
    }

    const text = new TextDecoder().decode(response)
    console.log('[sendFile] offer response', { text, sessionId })
    let offset = 0
    if (text.startsWith('RESUME:')) {
      offset = parseInt(text.slice(7), 10) || 0
    } else if (text !== 'OK') {
      const error = this.failTransfer(
        state,
        `File transfer to ${dest} failed: unexpected response "${text}"`,
      )
      this.activeTransfers.delete(sessionId)
      throw error
    }
    // A `RESUME` means the peer already holds the compressed prefix up to `offset` in its
    // `<name>.part`, so the total shrinks to what is still to go. The stream is continuous across
    // sessions, which is why the peer can inflate it once the rest arrives: a zlib stream is not
    // decompressable halfway, so the part file is the compressed bytes, not a half-written file.
    state.totalSize = compressed.byteLength + offer.byteLength - offset
    this.setPhase(state, 'transferring')
    
    const remaining = compressed.slice(offset)
    const blocks: DataBlock[] = []
    for (let i = 0; i < remaining.length; i += this.blockSize) {
      const blockData = remaining.slice(i, i + this.blockSize)
      blocks.push({ seq: this.nextSeq(state), data: blockData, sent: false })
    }
    // LOGGING: This is the critical point where we see the actual block size being used
    console.log('[FileTransfer][DEBUG] Block size in use:', this.blockSize, 'bytes', '| Blocks to send:', blocks.length, '| Total data:', remaining.length, 'bytes', '| Session:', sessionId, '| Dest:', dest)
    console.log('[FileTransfer][DEBUG] Block size from engine property:', this.blockSize, '| Pipeline:', this.pipelineBlocks)
    console.log('[sendFile] starting data transfer', { blocks: blocks.length, blockSize: this.blockSize, sessionId })
    
    await this.sendReliable(state, blocks)
    
    this.setPhase(state, 'complete')
    console.log('[sendFile] data transfer complete', { sessionId })
    // Reported through reportProgress so the last line carries the same fields the peer's own
    // progress line has: bytes/s since the transfer started and the blocks put on the air again.
    this.reportProgress(state)
    await this.sessionManager.endSession(sessionId)

    return sessionId
  }

  // Accepts a pending incoming offer and tells the sender to start streaming
  // data. A `<name>.part` left by an earlier session makes the answer
  // "RESUME:<offset>" instead of "OK" — see readPartial() below and the
  // resumed-download tests in file-transfer.test.ts.
  async acceptOffer(sessionId: number): Promise<void> {
    const state = this.activeTransfers.get(sessionId)
    // Accept both 'awaiting-offer' (offer just arrived, auto-ack) and
    // 'awaiting-accept' (manual accept via UI) — the reference D-RATS
    // auto-acks every offer immediately without user interaction.
    if (!state || (state.phase !== 'awaiting-offer' && state.phase !== 'awaiting-accept')) return

    // `file.py`'s recv_file(): a `<name>.part` left by an earlier session is the offset, and the
    // answer becomes `RESUME:<offset>` instead of "OK". The prefix has to be put in `chunks` as
    // well, because the blocks that follow are appended to it and the stream is inflated once at
    // the end — a zlib stream is not decompressable from the middle, so the part file is the
    // compressed prefix, not a half-written file. This is the only mechanism that can finish a
    // file on a link that carries ~120 bytes per attempt: no single session holds the whole stream.
    const prefix = await this.readPartial(state.filename)
    if (prefix) {
      state.chunks.push(prefix)
      state.receivedBytes = prefix.byteLength
      state.resumedFrom = prefix.byteLength
    }
    const answer = new TextEncoder().encode(prefix ? `RESUME:${prefix.byteLength}` : 'OK')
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
    // IDLE_TIMEOUT is one bound for the whole receive phase, not only for the first block: the
    // worker's `event.wait(self.IDLE_TIMEOUT)` covers the whole file, so a stall before the first
    // block and a stall after three of them are the same fault. A watchdog that stops at the first
    // block is what leaves a partially received download with no cause in the log, and the prefix
    // the peer already holds is never written. What arms the bound again is progress, not an answer:
    // the event is set by `write()` and by `set_state()`, never by an incoming ACK, so a peer that
    // answers forever without delivering keeps the same deadline running to the end.
    let idleDeadline = Date.now() + this.idleTimeoutMs
    // The cause names what the wire actually did during the wait, not what a timeout would
    // imply: "the peer stopped answering" is only true when nothing answered, and on the real
    // link the peer kept answering while its data blocks arrived undecodable — a completely
    // different fault, with a different fix.
    const idleReason = (cause: string) =>
      `no data block from ${state.destStation} within ${Math.round(this.idleTimeoutMs / 1000)}s of ${
        state.receivedBytes === 0 ? 'our answer' : 'the last block we received'
      } ` +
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
    let answerAcked = false

    // 'transferring' is included because the watchdog has to outlive the first block: the phase
    // changes when a block arrives, but the worker keeps its idle bound for the rest of the file.
    const receiving = () => state.phase === 'awaiting-block' || state.phase === 'transferring'

    while (!this.isCancelled(state) && receiving()) {
      const remaining = idleDeadline - Date.now()
      if (remaining <= 0) {
        stop(idleReason(this.receiveIdleCause(state)))
        return
      }
      // `send_blocks()` checks the retry cap only while something is outstanding, and returns
      // earlier when the queue is empty, so once our answer is acknowledged the cap no longer
      // applies: what ends the session is the idle bound, not a counter.
      if (!answerAcked && attempt >= FILE_MAX_RETRIES) {
        stop(
          `no ACK for our answer block from ${state.destStation} after ${FILE_MAX_RETRIES} requests ` +
            `(${this.peerAnswerState(state)})`,
        )
        return
      }

      // Once our answer is acknowledged nothing is outstanding, so the worker's pass sends nothing
      // and sits on its idle timeout. Re-requesting on every reply would turn this into a spin loop
      // against a peer that answers each request immediately.
      if (!answerAcked) {
        if (waitingForAck) {
          await this.sendReqAck(state, [answerSeq])
        } else {
          await this.sendDataBlock(state, answerSeq, answer)
          await this.sendReqAck(state, [answerSeq])
          // `send_blocks()` asks for the ack of what it just put on the air and sets
          // `waiting_for_ack` in the same pass (stateful.py:313-314). So a pass that gets no answer
          // re-requests instead of re-sending: the block goes back on the air only after an ACK
          // frame has arrived, which is what `stateful.py:277` ("Didn't get last ack, asking again")
          // and `recv_blocks()` clearing the flag (stateful.py:373) together produce.
          waitingForAck = true
        }
      }

      const activity = await this.waitForActivity(
        state.sessionId,
        answerAcked ? DATA_ONLY_SEQ : answerSeq,
        answerAcked ? remaining : Math.min(remaining, this.minTimeoutMs * (attempt + 1)),
      )
      if (this.isCancelled(state) || !receiving()) return

      // Only progress re-arms the bound. The reference's deep sleep is `event.wait(IDLE_TIMEOUT)`,
      // and the event is set by `write()` and by `set_state()` — never by an incoming ACK — so a
      // peer that answers every request without delivering anything leaves the bound running the
      // whole time and the session closes at the bound. Re-arming on an answer made the bound
      // unfireable against exactly the peer a field test reports as "still answering": with the
      // retry cap already out of the way once our answer is acked, nothing else could end the
      // session, so the watchdog ran until the process was killed.
      // A data block is also the only thing here that is progress: `deliverInOrder` owns the bytes
      // and the phase from that point, and this loop keeps the bound alive and nothing else.
      if (activity.kind === 'data') {
        idleDeadline = Date.now() + this.idleTimeoutMs
        continue
      }

      if (activity.acked.has(answerSeq)) {
        answerAcked = true
        attempt = 0
        waitingForAck = false
        continue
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
      // A cancelled transfer must wake the wait with the same shape a real answer has, or a caller
      // reading `result.bytes` for the rate measurement gets undefined.
      ackWaiter({ seqs: new Set(), frameSeen: false, bytes: 0 }, true)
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
