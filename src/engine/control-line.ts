import type { DDT2Frame } from '../types'
import { controlLine } from '../utils/format'

export type ControlDirection = 'incoming' | 'outgoing'

// The hook passes the event store as the writer, so the row a field test reads is produced by the same
// call the app makes. Keeping the writing here rather than inline in the hook is what lets the two
// directions be tested without a serial port: the engine reports the frame, this turns it into the line,
// the panel shows it.
export type ControlLineWriter = (frame: DDT2Frame, direction: ControlDirection, portName?: string) => void

export function makeControlLineWriter(write: (text: string) => void): ControlLineWriter {
  return (frame, direction, portName) => {
    write(controlLine(frame, direction, portName))
  }
}
