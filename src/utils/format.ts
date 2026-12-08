import type { DDT2Frame, FileTransferPhase, TransferRowState } from '../types'
import {
  CONTROL_TYPE_ACK,
  CONTROL_TYPE_END,
  CONTROL_TYPE_NEW_BASE,
  CONTROL_TYPE_PING,
  decodeNewSessionRequest,
  decodeSessionAck,
  decodeSessionEnd,
} from '../engine/control'

// 24-hour clock: an event log and a chat line have to be read at the same precision, and a
// locale-dependent 12-hour clock makes "14:03" and "2:03 pm" two different things in one session.
export function formatTime(timestamp: number, showUtc: boolean): string {
  const date = new Date(timestamp)
  return date.toLocaleTimeString('it-IT', {
    hour12: false,
    timeZone: showUtc ? 'UTC' : undefined,
  })
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// The operator name is a display label, not a wire field: the reference shows it next to the callsign
// in its own chat window. It has to appear somewhere, or the config row promises something the app
// never does.
export function displayName(callsign: string, name: string): string {
  return name ? `${callsign} (${name})` : callsign
}

// The row has to stay readable while a transfer is running, so it shows the clause that names the
// fact — the part before the parentheses that list the evidence — and the full sentence goes in the
// title. The wording is the engine's, so nothing here re-explains it.
// The evidence is the group that opens after a space. A parenthesis that is part of the fact itself —
// `block(s) [0]` — is not evidence, and cutting at it left the row naming a block without saying which
// one, which is the half of the line a field test reads.
export function shortCause(cause: string): string {
  const evidence = cause.search(/(?:^|\s)\(/)
  if (evidence < 0) return cause
  const clause = cause.slice(0, evidence).trim()
  return clause || cause
}

// The cause a row shows has to be the sentence the engine or the caught error produced. A component
// that catches an error and marks the row red without keeping the text loses the fact that made it
// red, and `String(err)` on a non-Error is not a fact either — so this is the one place that decides
// how an error becomes readable text.
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// The row's state is the phase the engine reported, and the engine's word for a stopped transfer
// (`failed`) is shown as `error`. One mapping, so the two tabs cannot call the same thing by two
// names, and a row cannot show a state the engine is not in.
export function rowState(phase: FileTransferPhase): TransferRowState {
  return phase === 'failed' ? 'error' : phase
}

// What each phase means in one sentence, for the operator who is looking at a row and not at the wire
// format. The same wording is used for a phase that is still running and for a row that stopped in it,
// so the Files tab and the Events line read the same words for the same phase.
export function phaseHint(phase: FileTransferPhase | TransferRowState): string {
  switch (phase) {
    case 'negotiating':
      return 'session not established yet'
    case 'awaiting-offer':
      return 'our request is out; the peer has not sent the offer yet'
    case 'offer-unacked':
      return 'the peer has not received the offer block'
    case 'awaiting-response':
      return 'the offer was acked; the peer has not answered it'
    case 'awaiting-block':
      return 'we answered "OK"; nothing has come back from the peer yet'
    default:
      return ''
  }
}

// The sentence for a transfer that stopped: the phase it stopped in, then what the wire did. The phase
// has to be in the line because the block number alone cannot say which fault it is — `block 0` is the
// offer on the send side and our own answer on the receive side, and a row that only says `error` reads
// as both. This is the one place that turns (phase, cause) into the sentence, so the row and the Events
// line cannot disagree about the same stall.
export function stallLine(phase: FileTransferPhase | undefined, cause: string): string {
  return phase ? `stalled in phase ${phase} — ${cause}` : cause
}

// The control channel names as an operator reads them. `type=8` is not a fact: it is the number for
// "we asked for a session", and the log has to say what happened, because the control channel is the
// only place a field test can read whether a negotiation worked — which is the first question asked
// when a transfer sits at 0%.
const CONTROL_TYPE_NAMES: Record<number, string> = {
  [CONTROL_TYPE_PING]: 'control ping',
  [CONTROL_TYPE_END]: 'end-of-session',
  [CONTROL_TYPE_ACK]: 'ack',
}

const SESSION_TYPE_NAMES: Record<number, string> = {
  1: 'general',
  4: 'socket',
  5: 'file transfer',
  6: 'form transfer',
  7: 'RPC',
}

export function controlTypeName(type: number): string {
  if (type >= CONTROL_TYPE_NEW_BASE) {
    const sessionType = type - CONTROL_TYPE_NEW_BASE
    const name = SESSION_TYPE_NAMES[sessionType]
    return `new-session request (${name ?? `session type ${sessionType}`})`
  }
  return CONTROL_TYPE_NAMES[type] ?? `control type ${type}`
}

// One line per control-channel frame, in both directions, and the line has to answer the question a
// field test is asking at that moment: did the peer reply? For an ack the content that matters is the
// pair it carries — the id the requester used and the id the answering side picked, which is what
// decides the session the data blocks travel on — so the pair is printed, not just the type number.
// A payload that cannot be read is reported as unreadable rather than printed as `undefined`, which is
// what a truncated control frame would otherwise show.
export function controlLine(
  frame: DDT2Frame,
  direction: 'incoming' | 'outgoing',
  portName?: string,
): string {
  const arrow = direction === 'incoming' ? '←' : '→'
  const peer = direction === 'incoming' ? frame.header.sourceStation : frame.header.destStation
  const via = direction === 'outgoing' && portName ? ` via ${portName}` : ''

  switch (frame.header.type) {
    case CONTROL_TYPE_ACK: {
      const pair = decodeSessionAck(frame.data)
      if (!pair) {
        return `[Control] ${arrow} ${peer}: ack with no pair to read (${frame.data.length} byte(s))${via}`
      }
      const answered = direction === 'incoming' ? 'the peer answered our request' : 'we answered their request'
      return `[Control] ${arrow} ${peer}: ack, ${pair.requesterId} → ${pair.peerId} — ${answered}${via}`
    }

    case CONTROL_TYPE_END: {
      const id = decodeSessionEnd(frame.data)
      const idPart = id === null ? 'an id that could not be read' : `session ${id}`
      return `[Control] ${arrow} ${peer}: end-of-session for ${idPart}${via}`
    }

    default: {
      if (frame.header.type >= CONTROL_TYPE_NEW_BASE) {
        const request = decodeNewSessionRequest(frame.data)
        if (!request) {
          return `[Control] ${arrow} ${peer}: ${controlTypeName(frame.header.type)} with no id to read${via}`
        }
        // The perspective is what makes the two directions read differently: one side is asking, the
        // other is waiting for an answer that may never come.
        const clause = direction === 'incoming' ? 'the peer asked us' : 'waiting for an answer'
        return `[Control] ${arrow} ${peer}: ${controlTypeName(frame.header.type)} as session ${request.localId} — ${clause}${via}`
      }
      return `[Control] ${arrow} ${peer}: ${controlTypeName(frame.header.type)}${via}`
    }
  }
}
