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
