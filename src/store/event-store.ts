import { create } from 'zustand'

export interface EventLogEntry {
  time: number
  text: string
  type: 'chat-in' | 'chat-out' | 'file' | 'gps' | 'raw' | 'frame' | 'ping' | 'info' | 'error'
}

const MAX_EVENTS = 1000

interface EventState {
  events: EventLogEntry[]
  addEvent: (entry: EventLogEntry) => void
  clearEvents: () => void
}

export const useEventStore = create<EventState>()((set) => ({
  events: [],
  addEvent: (entry) =>
    set((state) => {
      const events = [...state.events, entry]
      if (events.length > MAX_EVENTS) {
        events.splice(0, events.length - MAX_EVENTS)
      }
      return { events }
    }),
  clearEvents: () => set({ events: [] }),
}))

// For the code paths that decide not to do something: a click that sent nothing has
// to be visible somewhere, otherwise an app-side no-op looks like a radio that never
// keyed up (#8).
export function logEvent(text: string, type: EventLogEntry['type'] = 'error'): void {
  useEventStore.getState().addEvent({ time: Date.now(), text, type })
}
