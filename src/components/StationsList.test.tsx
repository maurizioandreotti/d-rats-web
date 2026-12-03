// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { StationsList } from './StationsList'
import { useConfigStore } from '../store/config-store'
import { usePortStore } from '../store/port-store'
import { usePingStore } from '../store/ping-store'
import { useStationStore } from '../store/station-store'
import { useEventStore } from '../store/event-store'
import type { ChatEngine } from '../engine/chat'
import type { SessionManager } from '../engine/session-mgr'
import type { DDT2Frame } from '../types'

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
})

// Only the two methods the toolbar calls are needed; the engines themselves are
// not constructed, so no serial port or transport is involved.
const sendPing = vi.fn(async (_dest: string, _data?: string, _portName?: string) => {})
const outgoing = vi.fn(async (_frame: DDT2Frame, _portName?: string) => {})
const getStation = () => 'IZ2LXI'

const chatRef = { current: { sendPing } as unknown as ChatEngine }
const sessionMgrRef = { current: { outgoing, getStation } as unknown as SessionManager }

function renderPanel() {
  render(<StationsList chatRef={chatRef} sessionMgrRef={sessionMgrRef} />)
}

function setPorts(names: string[]) {
  const config = useConfigStore.getState().config
  useConfigStore.setState({
    config: {
      ...config,
      ports: names.map((name) => ({
        ...config.ports[0]!,
        name,
        type: 'serial',
        settings: '9600',
        serial: undefined,
        ratflector: undefined,
      })),
    },
  })
}

describe('StationsList toolbar', () => {
  beforeEach(() => {
    sendPing.mockClear()
    outgoing.mockClear()
    useStationStore.getState().clearStations()
    usePingStore.getState().clearPings()
    useEventStore.getState().clearEvents()
    usePortStore.setState({ statuses: {} })
  })

  afterEach(() => {
    cleanup()
  })

  it('sends a CQCQCQ ping on each connected port', async () => {
    setPorts(['Radio'])
    usePortStore.setState({ statuses: { Radio: 'connected' } })
    renderPanel()

    fireEvent.click(screen.getByText('Ping All'))
    await waitFor(() => expect(sendPing).toHaveBeenCalledTimes(1))
    expect(sendPing.mock.calls[0]![0]).toBe('CQCQCQ')
    expect(sendPing.mock.calls[0]![2]).toBe('Radio')
    expect(usePingStore.getState().pings.some((p) => p.type === 'request')).toBe(true)
  })

  it('sends a position request on each connected port', async () => {
    setPorts(['Radio'])
    usePortStore.setState({ statuses: { Radio: 'connected' } })
    renderPanel()

    fireEvent.click(screen.getByText('Request All Pos'))
    await waitFor(() => expect(outgoing).toHaveBeenCalledTimes(1))

    const frame = outgoing.mock.calls[0]![0]!
    expect(new TextDecoder().decode(frame.data)).toBe('position?')
    expect(frame.header.destStation).toBe('CQCQCQ')
    expect(usePingStore.getState().pings.some((p) => p.type === 'position_request')).toBe(true)
  })

  it('does not send anything when no port is connected', async () => {
    setPorts(['Radio', 'RAT'])
    usePortStore.setState({ statuses: { RAT: 'disconnected' } })
    renderPanel()

    fireEvent.click(screen.getByText('Ping All'))
    fireEvent.click(screen.getByText('Request All Pos'))
    // Give the handlers a chance to run before concluding nothing was sent.
    await new Promise((r) => setTimeout(r, 700))
    expect(sendPing).not.toHaveBeenCalled()
    expect(outgoing).not.toHaveBeenCalled()
  })

  it('says in the event log why a request sent nothing', async () => {
    setPorts(['Radio', 'RAT'])
    usePortStore.setState({ statuses: { RAT: 'disconnected' } })
    const { container } = render(<StationsList chatRef={chatRef} sessionMgrRef={sessionMgrRef} />)

    fireEvent.click(screen.getByText('Ping All'))
    fireEvent.click(screen.getByText('Request All Pos'))
    await waitFor(() => expect(useEventStore.getState().events).toHaveLength(2))

    const texts = useEventStore.getState().events.map((e) => e.text)
    expect(texts.some((t) => t === 'Ping All: no connected ports, nothing was written')).toBe(true)
    expect(texts.some((t) => t === 'Request All Pos: no connected ports, nothing was written')).toBe(true)
    // The operator can see why without opening the console
    const portsLine = container.querySelector('.station-list-ports')!
    expect(portsLine.textContent).toBe('0 of 2 port(s) connected')
    expect(portsLine.getAttribute('title')).toBe('Requests are only written to connected ports')
  })

  it('reports a send failure to the event log', async () => {
    setPorts(['Radio'])
    usePortStore.setState({ statuses: { Radio: 'connected' } })
    outgoing.mockRejectedValueOnce(new Error('serial writer is closed'))
    renderPanel()

    fireEvent.click(screen.getByText('Request All Pos'))
    await waitFor(() => expect(useEventStore.getState().events).toHaveLength(1))

    const evt = useEventStore.getState().events[0]!
    expect(evt.type).toBe('error')
    expect(evt.text).toBe('Request All Pos on Radio failed: serial writer is closed')
  })

  it('reports a send failure for an individual ping', async () => {
    setPorts(['Radio'])
    usePortStore.setState({ statuses: { Radio: 'connected' } })
    sendPing.mockRejectedValueOnce(new Error('port closed'))
    useStationStore.getState().updateStation('IW2HJT', { lastHeard: 1000 })
    const { container } = render(<StationsList chatRef={chatRef} sessionMgrRef={sessionMgrRef} />)

    fireEvent.contextMenu(container.querySelector('.station-item')!)
    fireEvent.click(screen.getByText('Ping IW2HJT'))
    await waitFor(() => expect(useEventStore.getState().events).toHaveLength(1))
    expect(useEventStore.getState().events[0]!.type).toBe('error')
    expect(useEventStore.getState().events[0]!.text).toBe('Ping IW2HJT failed: port closed')
  })

  it('sends on every connected port, not just the first', async () => {
    setPorts(['Radio', 'RAT'])
    usePortStore.setState({ statuses: { Radio: 'connected', RAT: 'connected' } })
    renderPanel()

    fireEvent.click(screen.getByText('Ping All'))
    await waitFor(() => expect(sendPing).toHaveBeenCalledTimes(2))
    expect(sendPing.mock.calls.map((c) => c[2])).toEqual(['Radio', 'RAT'])
  })

  it('pins own callsign at the top, marked as (me)', () => {
    const config = useConfigStore.getState().config
    useConfigStore.setState({ config: { ...config, myCallsign: 'IZ2LXI' } })
    // The other station is the most recently heard one, yet own stays on top
    useStationStore.getState().updateStation('IW2HJT', { lastHeard: 1000 })
    useStationStore.getState().updateStation('IZ2LXI', { lastHeard: 500 })
    const { container } = render(<StationsList chatRef={chatRef} sessionMgrRef={sessionMgrRef} />)

    const items = Array.from(container.querySelectorAll('.station-item'))
    expect(items).toHaveLength(2)
    expect(items[0]!.classList.contains('own')).toBe(true)
    expect(items[0]!.textContent).toContain('IZ2LXI')
    expect(items[0]!.textContent).toContain('(me)')
    expect(items[1]!.textContent).toContain('IW2HJT')
    expect(items[1]!.classList.contains('own')).toBe(false)
  })
})
