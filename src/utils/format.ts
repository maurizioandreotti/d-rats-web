import type { FileTransferPhase, TransferRowState } from '../types'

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
