import { describe, it, expect, beforeEach } from 'vitest'
import { useSnifferStore } from './sniffer-store'
import { useConfigStore } from './config-store'
import { XOFF } from '../engine/serial'

// The Sniff flag is per port, so a packet has to carry the port it came from; otherwise an empty
// Sniffer panel cannot be read — it is either no traffic or a port whose box is off, and those are
// two different things to fix.
beforeEach(() => {
  useConfigStore.getState().resetConfig()
  useSnifferStore.getState().clearPackets()
})

function portNames(): Array<string> {
  return useConfigStore.getState().config.ports.map((p) => p.name)
}

describe('sniffer capture gate', () => {
  it('does not capture a port whose Sniff box is off', () => {
    const name = portNames()[0]!
    useSnifferStore.getState().addPacket('rx', new Uint8Array([0x41]), name)
    expect(useSnifferStore.getState().packets).toEqual([])
  })

  it('captures a port whose Sniff box is on', () => {
    const name = portNames()[0]!
    useConfigStore.getState().updatePort(0, { sniff: true })
    useSnifferStore.getState().addPacket('rx', new Uint8Array([0x41]), name)
    const packet = useSnifferStore.getState().packets[0]
    expect(packet?.port).toBe(name)
    expect(packet?.direction).toBe('rx')
  })

  it('starts capturing when the box is ticked on a port that is already running', () => {
    const name = portNames()[0]!
    useSnifferStore.getState().addPacket('rx', new Uint8Array([0x41]), name)
    expect(useSnifferStore.getState().packets).toHaveLength(0)

    useConfigStore.getState().updatePort(0, { sniff: true })
    useSnifferStore.getState().addPacket('tx', new Uint8Array([XOFF]), name)
    expect(useSnifferStore.getState().packets).toHaveLength(1)
    expect(useSnifferStore.getState().packets[0]!.direction).toBe('tx')
  })

  it('keeps a packet it cannot attribute to a config row', () => {
    // The flag can only be false for a port the app knows about; dropping bytes because of a missing
    // name is the worse failure.
    useSnifferStore.getState().addPacket('rx', new Uint8Array([0x41]), '')
    expect(useSnifferStore.getState().packets).toHaveLength(1)
  })
})
