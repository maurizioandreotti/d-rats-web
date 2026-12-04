import { describe, it, expect, beforeEach } from 'vitest'
import { portFlags, currentPortFlags } from './port-flags'
import { Transport } from './transport'
import { applyFlowControl, XON, XOFF } from './serial'
import { TransportManager } from './transport-manager'
import { DEFAULT_TX_CHUNK_BYTES, DEFAULT_TX_CHUNK_PAUSE_MS, DEFAULT_TX_AIR_BITS_PER_SEC, txPacingFromConfig } from './tx-pacing'
import { useConfigStore } from '../store/config-store'
import type { AppConfig, FlowControlMode, PortConfig } from '../types'
import type { RadioSerial } from './serial'
import type { TxPacingOptions } from './tx-pacing'

// What each per-port flag has to decide. A flag that decides nothing is the failure this issue is
// about: the panel looks like a setting, so an operator believes a change is in force.
function serialPort(over: Partial<PortConfig> = {}): PortConfig {
  const base: PortConfig = {
    enabled: true,
    type: 'serial',
    settings: '9600',
    sniff: false,
    raw: false,
    name: 'Radio',
    serial: {
      baudRate: 9600,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      flowControl: 'xon/xoff',
      chunkBytes: DEFAULT_TX_CHUNK_BYTES,
      chunkPauseMs: DEFAULT_TX_CHUNK_PAUSE_MS,
      airBitsPerSec: DEFAULT_TX_AIR_BITS_PER_SEC,
      ixany: true,
    },
  }
  return { ...base, ...over }
}

function configWith(ports: PortConfig[]): AppConfig {
  return { ...useConfigStore.getState().config, ports }
}

// Raw bytes pushed exactly as a read loop would deliver them. The extra members are the ones
// TransportManager uses to apply the port's flags.
function makeFakeSerial(name: string) {
  let handler: ((data: Uint8Array) => void) | null = null
  let portName = name
  let mode: FlowControlMode = 'xon/xoff'
  let ixany = true
  let pacing: TxPacingOptions = {
    chunkBytes: DEFAULT_TX_CHUNK_BYTES,
    pauseMs: DEFAULT_TX_CHUNK_PAUSE_MS,
    airBitsPerSec: DEFAULT_TX_AIR_BITS_PER_SEC,
    drainMs: 0,
    airMs: 0,
    totalMs: DEFAULT_TX_CHUNK_PAUSE_MS,
  }
  const fake = {
    addDataCallback: (cb: (data: Uint8Array) => void) => {
      handler = cb
    },
    setPortName: (n: string) => {
      portName = n
    },
    setFlowControlMode: (m: FlowControlMode) => {
      mode = m
    },
    setIxany: (on: boolean) => {
      ixany = on
    },
    setTxPacing: (p: TxPacingOptions) => {
      // The fake has no framing of its own, so it reports back what the manager resolved for it — which
      // is the same shape the real port reports, and the same number the panels show.
      pacing = { ...p }
    },
    get name() {
      return portName
    },
    get flowControlMode() {
      return mode
    },
    get ixanyEnabled() {
      return ixany
    },
    get txPacing() {
      return pacing
    },
  } as unknown as RadioSerial

  return {
    fake,
    push: (chunk: Uint8Array) => handler?.(chunk),
  }
}

beforeEach(() => {
  useConfigStore.getState().resetConfig()
})

describe('portFlags', () => {
  it('reads the three flags from the config row for the port', () => {
    const config = configWith([
      serialPort({
        sniff: true,
        raw: true,
        serial: { ...serialPort().serial!, flowControl: 'none' },
      }),
    ])
    expect(portFlags(config, 'Radio')).toEqual({
      sniff: true,
      raw: true,
      flowControl: 'none',
      ixany: true,
      // 8 bytes is 8 ms of serial drain and 53 ms of air time at the assumed data-channel rate, and the
      // object reported is the wait the loop sleeps — the slower of the two — so the number on screen and
      // the number on the wire are the same number.
      pacing: { chunkBytes: 8, pauseMs: 10, airBitsPerSec: 1200, drainMs: 8, airMs: 53, totalMs: 63 },
    })
  })

  it('treats a packet it cannot attribute as "capture it", not as "drop it"', () => {
    const config = configWith([serialPort({ name: 'Other', sniff: false })])
    // A listener that receives '' has no config row to consult. Dropping data because of a missing
    // name is worse than capturing something the operator did not ask for.
    const flags = portFlags(config, '')
    expect(flags.sniff).toBe(true)
    // raw is the opposite case: an unknown port is not assumed to be a text port.
    expect(flags.raw).toBe(false)
  })

  it('defaults a row without a serial block to XON/XOFF', () => {
    const ratflector: PortConfig = {
      enabled: true,
      type: 'ratflector',
      settings: '',
      sniff: false,
      raw: false,
      name: 'RAT',
      ratflector: { host: 'x', port: 9000, callsign: '', password: '' },
    }
    const flags = portFlags(configWith([ratflector]), 'RAT')
    expect(flags.flowControl).toBe('xon/xoff')
    // No framing to compute a drain from, so only the configured pause is left. A TCP bridge delivers
    // what the server sends; the app cannot make it faster or slower.
    expect(txPacingFromConfig(undefined).totalMs).toBe(DEFAULT_TX_CHUNK_PAUSE_MS)
  })

  it('resolves at the moment of use, so a change reaches a port that is already connected', () => {
    const name = useConfigStore.getState().config.ports[0]!.name
    expect(currentPortFlags(name).raw).toBe(false)

    // This is what a field test does: tick the box while the port is running.
    useConfigStore.getState().updatePort(0, { raw: true, sniff: true })
    expect(currentPortFlags(name)).toMatchObject({ raw: true, sniff: true })
  })
})

describe('applyFlowControl', () => {
  const bytes = (...values: number[]) => new Uint8Array(values)

  it('consumes 0x11/0x13 as control bytes when the port is configured for XON/XOFF', () => {
    const gate = applyFlowControl(bytes(XOFF, 0x41, XON, 0x42), true, 'xon/xoff')
    expect(Array.from(gate.data)).toEqual([0x41, 0x42])
    expect(gate.xonState).toBe(true)
  })

  it('passes them through as data when the port is configured with no flow control', () => {
    // The mode is the only thing that decides this: the same bytes, a different configured value.
    const gate = applyFlowControl(bytes(XOFF, 0x41), true, 'none')
    expect(Array.from(gate.data)).toEqual([XOFF, 0x41])
    expect(gate.xonState).toBe(true)
  })

  it('keeps the XOFF state across chunks', () => {
    const first = applyFlowControl(bytes(XOFF), true, 'xon/xoff')
    expect(first.xonState).toBe(false)
    const second = applyFlowControl(bytes(0x41), first.xonState, 'xon/xoff')
    expect(first.data.length).toBe(0)
    expect(Array.from(second.data)).toEqual([0x41])
  })

  it('IXANY: the character that releases the XOFF state is still data', () => {
    // A peer that says XOFF once and then keeps sending does not send the XON that would release us.
    // With IXANY the first character after the XOFF releases the state, and it has to reach the
    // transport as well: the two halves of the behaviour are the point of the flag, so a version that
    // consumed the byte as a control byte would lose data on every such peer.
    const gate = applyFlowControl(bytes(XOFF, 0x41, 0x42), true, 'xon/xoff', true)
    expect(Array.from(gate.data)).toEqual([0x41, 0x42])
    expect(gate.xonState).toBe(true)
  })

  it('without IXANY the XOFF state holds until a real XON or the write-side budget runs out', () => {
    // The data is delivered either way — the flag is about the state, not about dropping bytes. What
    // changes is that the state stays XOFF, so the write side keeps waiting instead of resuming on the
    // first character.
    const gate = applyFlowControl(bytes(XOFF, 0x41, 0x42), true, 'xon/xoff', false)
    expect(gate.xonState).toBe(false)
    expect(Array.from(gate.data)).toEqual([0x41, 0x42])
  })
})

describe('flags reach a port that is already connected', () => {
  it('a config change decides the text path on the next chunk, without a reconnect', () => {
    const name = useConfigStore.getState().config.ports[0]!.name
    const mgr = new TransportManager()
    const { fake, push } = makeFakeSerial(name)
    const transport = new Transport(fake)
    // The same registration the connect path uses, so this is the production wiring.
    mgr.registerSerialTransport(name, fake, transport)

    const seen: string[] = []
    transport.setOnRawText((text) => seen.push(text))

    // Off by default: a peer that sends plain text is not chat, the bytes stay in the buffer as
    // possible frame data in progress.
    push(new TextEncoder().encode('IQ2LC4>API510,DSTAR*:prova\r'))
    expect(seen).toEqual([])

    useConfigStore.getState().updatePort(0, { raw: true })
    mgr.applyPortFlags()

    push(new TextEncoder().encode('IQ2LC4>API510,DSTAR*:second\r'))
    // The flag decides how the buffer is read from the moment it is in force, and every complete line
    // in it is delivered on that pass — so the line that was waiting is delivered as well. Nothing is
    // held back until the next chunk arrives, which is what an operator ticking the box expects.
    expect(seen).toEqual(['IQ2LC4>API510,DSTAR*:prova', 'IQ2LC4>API510,DSTAR*:second'])
  })

  it('a config change decides the flow-control interpretation on the next chunk', () => {
    const name = useConfigStore.getState().config.ports[0]!.name
    const mgr = new TransportManager()
    const { fake } = makeFakeSerial(name)
    const transport = new Transport(fake)
    mgr.registerSerialTransport(name, fake, transport)

    const modeOf = () => (fake as unknown as { flowControlMode: FlowControlMode }).flowControlMode
    expect(modeOf()).toBe('xon/xoff')

    useConfigStore.getState().updatePort(0, {
      serial: { ...serialPort().serial!, flowControl: 'none' },
    })
    mgr.applyPortFlags()
    expect(modeOf()).toBe('none')

    // The read loop uses the mode the port is configured with, so the same byte is now data: an
    // XOFF from a peer that does not use flow control reaches the transport instead of being eaten.
    const gate = applyFlowControl(new Uint8Array([XOFF]), true, modeOf())
    expect(Array.from(gate.data)).toEqual([XOFF])
  })

  it('a config change decides the write pacing and IXANY on the next frame, without a reconnect', () => {
    const name = useConfigStore.getState().config.ports[0]!.name
    const mgr = new TransportManager()
    const { fake } = makeFakeSerial(name)
    const transport = new Transport(fake)
    mgr.registerSerialTransport(name, fake, transport)

    type Readable = { ixanyEnabled: boolean; txPacing: TxPacingOptions }
    const read = () => fake as unknown as Readable
    expect(read().ixanyEnabled).toBe(true)
    // The object the manager pushes is the resolved one: the pacing numbers come from the config row,
    // and the two physical parts are computed from that row's framing, so the reported total is the wait
    // the loop sleeps rather than the sum of the two numbers typed. At the default framing the air part
    // (53 ms for 8 bytes at 1200 bit/s) is what decides it, not the 8 ms serial drain.
    expect(read().txPacing).toEqual({
      chunkBytes: 8,
      pauseMs: 10,
      airBitsPerSec: 1200,
      drainMs: 8,
      airMs: 53,
      totalMs: 63,
    })

    useConfigStore.getState().updatePort(0, {
      serial: { ...serialPort().serial!, chunkBytes: 4, chunkPauseMs: 30, ixany: false },
    })
    mgr.applyPortFlags()

    // The values pushed are the ones the panel holds, clamped the way the engine clamps them.
    expect(read().ixanyEnabled).toBe(false)
    expect(read().txPacing).toEqual({
      chunkBytes: 4,
      pauseMs: 30,
      airBitsPerSec: 1200,
      drainMs: 4,
      airMs: 27,
      totalMs: 57,
    })
  })
})
