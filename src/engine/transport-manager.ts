import { RadioSerial } from './serial'
import { Transport } from './transport'
import { RatflectorConnection } from './ratflector'
import { parseIcomGps, parseRawNmeaGps } from './gps'
import { SESSION_CHAT } from './ddt2'
import { describeDecodeFailure } from './decode-failure'
import type { DecodeFailure } from './decode-failure'
import { clampForceDelay, clampWarmupIdleSeconds, clampWarmupLength, warmupFrame, type TransmitGateOptions } from './transmit-gate'
import type { DDT2Frame, PortConfig } from '../types'
import { usePortStore } from '../store/port-store'
import { useStationStore } from '../store/station-store'
import { useEventStore } from '../store/event-store'
import { useConfigStore } from '../store/config-store'

export type FrameHandler = (frame: DDT2Frame, portName: string) => void
// A decode failure is logged per span, but a transfer needs the count: that is what tells
// "the peer stopped answering" apart from "the peer keeps answering and its blocks never
// decode", and the two have different fixes.
export type DecodeFailureHandler = (failure: DecodeFailure, portName: string) => void

export class TransportManager {
  // Applied at connect and again whenever the config panel changes, so the wait before a burst
  // and the idle warm-up follow the values the operator set without a reconnect.
  applyTransmitGateOptions(): void {
    const options = this.transmitGateOptions()
    for (const { transport } of this.serialTransports.values()) {
      transport.setTransmitGateOptions(options)
    }
  }

  private transmitGateOptions(): TransmitGateOptions {
    const config = useConfigStore.getState().config
    return {
      forceDelaySeconds: clampForceDelay(config.forceDelaySeconds),
      warmupIdleSeconds: clampWarmupIdleSeconds(config.warmupIdleSeconds),
      warmupLengthBytes: clampWarmupLength(config.warmupLengthBytes),
    }
  }

  private serialTransports = new Map<string, { serial: RadioSerial; transport: Transport }>()
  private ratflectorTransports = new Map<string, RatflectorConnection>()
  private onFrame: FrameHandler | null = null
  private onDecodeFailure: DecodeFailureHandler | null = null

  setOnFrame(handler: FrameHandler): void {
    this.onFrame = handler
  }

  setOnDecodeFailure(handler: DecodeFailureHandler): void {
    this.onDecodeFailure = handler
  }

  private noteDecodeFailure(failure: DecodeFailure, portName: string): void {
    this.onDecodeFailure?.(failure, portName)
  }

  private handleRawGps(text: string, portName: string): void {
    const parsed = parseIcomGps(text) ?? parseRawNmeaGps(text)
    if (!parsed) return

    useStationStore.getState().updateStation(parsed.callsign, {
      lastHeard: Date.now(),
    })

    if (parsed.position) {
      useStationStore.getState().setStationPosition(parsed.callsign, parsed.position)
    }

    // The GPS-A wrapper radios use for position beacons is also used to
    // carry plain text messages — when there's no position, what's left is
    // a chat message, not telemetry, so route it into the chat pipeline
    // instead of only logging it as a GPS event no one ever sees again.
    if (parsed.message) {
      this.forwardChatText(parsed.callsign, parsed.message, portName)
      return
    }

    useEventStore.getState().addEvent({
      time: Date.now(),
      text: `[GPS] ${text.substring(0, 120)}`,
      type: 'gps',
    })
  }

  private forwardChatText(callsign: string, text: string, portName: string): void {
    const frame: DDT2Frame = {
      header: {
        magic: 0x22,
        seq: 0,
        sessionId: SESSION_CHAT,
        type: 0,
        checksum: 0,
        length: text.length,
        sourceStation: callsign,
        destStation: 'CQCQCQ',
      },
      data: new TextEncoder().encode(text),
    }
    this.onFrame?.(frame, portName)
  }

  private handleRawText(text: string, portName: string): void {
    useEventStore.getState().addEvent({
      time: Date.now(),
      text: `[RAW] ${text.substring(0, 120)}`,
      type: 'raw',
    })

    const callMatch = text.match(/([A-Za-z]{1,2}\d[A-Za-z]{1,3})([-/][A-Za-z0-9]{1,3})?/)
    if (!callMatch) return

    const callsign = (callMatch[1]! + (callMatch[2] ?? '')).toUpperCase()
    useStationStore.getState().updateStation(callsign, {
      lastHeard: Date.now(),
    })

    if (this.onFrame) {
      const frame: DDT2Frame = {
        header: {
          magic: 0x22,
          seq: 0,
          sessionId: 1,
          type: 0,
          checksum: 0,
          length: text.length,
          sourceStation: callsign,
          destStation: 'CQCQCQ',
        },
        data: new TextEncoder().encode(text),
      }
      this.onFrame(frame, portName)
    }
  }

  get connectedPorts(): string[] {
    return [...this.serialTransports.keys(), ...this.ratflectorTransports.keys()]
  }

  isConnected(name: string): boolean {
    return this.serialTransports.has(name) || this.ratflectorTransports.has(name)
  }

  getConnection(name: string): RadioSerial | RatflectorConnection | undefined {
    const st = this.serialTransports.get(name)
    if (st) return st.serial
    return this.ratflectorTransports.get(name)
  }

  async connectSerial(name: string, config: PortConfig): Promise<void> {
    const status = usePortStore.getState().statuses[name]
    if (status === 'connecting' || status === 'connected') return

    const setStatus = usePortStore.getState().setStatus
    setStatus(name, 'connecting', `Opening ${name}...`)

    try {
      const port = await RadioSerial.requestPort()
      const serial = new RadioSerial()
      const transport = new Transport(serial)
      // The two radio-side rules the reference has and this port did not: a wait before each
      // transmit burst, and a warm-up frame before the first frame after an idle gap. Both exist
      // because the transmitter needs time from key-up before its data channel carries the first
      // bytes, which is exactly the shape of the 2026-11-29 failure (block tails intact, block
      // heads lost on every attempt) — so this is the part of the reference a field test can act
      // on rather than only compare against. A ratflector port is not gated: a TCP bridge has no
      // key-up, and this method only runs for serial ports.
      transport.setTransmitGateOptions(this.transmitGateOptions())

      transport.setOnFrame((frame) => this.onFrame?.(frame, name))
      transport.setOnGpsString((text) => this.handleRawGps(text, name))
      transport.setOnRawText((text) => this.handleRawText(text, name))
      transport.setOnDecodeError((rawFrame, failure) => {
        useEventStore.getState().addEvent({
          time: Date.now(),
          text: describeDecodeFailure(name, rawFrame, failure),
          type: 'raw',
        })
        this.noteDecodeFailure(failure, name)
      })

      const baudRate = config.serial?.baudRate ?? 9600
      await serial.connect(port, {
        baudRate,
        dataBits: config.serial?.dataBits ?? 8,
        stopBits: config.serial?.stopBits ?? 1,
        parity: config.serial?.parity ?? 'none',
      })

      // Warm-up at connect, which is also the first frame after an idle gap, so it goes through
      // the gate: the configured wait happens first, then the frame itself.
      await transport.sendFrame(warmupFrame(this.transmitGateOptions().warmupLengthBytes), false)
      console.log('[TransportManager] Warmup frame sent')

      this.serialTransports.set(name, { serial, transport })
      setStatus(name, 'connected', `Connected at ${baudRate} baud`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Connection failed'
      setStatus(name, 'error', msg)
      throw err
    }
  }

  async connectRatflector(name: string, config: PortConfig): Promise<void> {
    const status = usePortStore.getState().statuses[name]
    if (status === 'connecting' || status === 'connected') return

    const setStatus = usePortStore.getState().setStatus
    const rf = config.ratflector
    if (!rf) throw new Error('Missing ratflector config')

    setStatus(name, 'connecting', `Connecting to ${rf.host}:${rf.port}...`)

    try {
      const conn = new RatflectorConnection()
      conn.setOnFrame((frame) => this.onFrame?.(frame, name))
      conn.setOnStatus((status, msg) => setStatus(name, status, msg))
      conn.setOnDecodeError((rawFrame, failure) => {
        useEventStore.getState().addEvent({
          time: Date.now(),
          text: describeDecodeFailure(name, rawFrame, failure),
          type: 'raw',
        })
        this.noteDecodeFailure(failure, name)
      })

      await conn.connect(rf.host, rf.port, rf.callsign, rf.password, rf.bridgeUrl)
      this.ratflectorTransports.set(name, conn)
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Connection failed'
      setStatus(name, 'error', msg)
      throw err
    }
  }

  async disconnect(name: string): Promise<void> {
    const st = this.serialTransports.get(name)
    if (st) {
      await st.serial.disconnect()
      this.serialTransports.delete(name)
    }

    const rf = this.ratflectorTransports.get(name)
    if (rf) {
      rf.disconnect()
      this.ratflectorTransports.delete(name)
    }

    usePortStore.getState().setStatus(name, 'disconnected', 'Disconnected')
  }

  disconnectAll(): void {
    for (const name of this.serialTransports.keys()) {
      this.serialTransports.get(name)?.serial.disconnect()
    }
    for (const name of this.ratflectorTransports.keys()) {
      this.ratflectorTransports.get(name)?.disconnect()
    }
    this.serialTransports.clear()
    this.ratflectorTransports.clear()
  }

  isPortConnected(portName: string): boolean {
    return this.serialTransports.has(portName) || this.ratflectorTransports.has(portName)
  }

  async sendFrame(frame: DDT2Frame, portName?: string): Promise<void> {
    if (portName) {
      const st = this.serialTransports.get(portName)
      if (st) {
        await st.transport.sendFrame(frame)
        return
      }
      const rf = this.ratflectorTransports.get(portName)
      if (rf) {
        await rf.sendFrame(frame)
        return
      }
      throw new Error(`Port "${portName}" not connected`)
    }

    // Fallback: first available connected port
    for (const st of this.serialTransports.values()) {
      await st.transport.sendFrame(frame)
      return
    }
    for (const rf of this.ratflectorTransports.values()) {
      await rf.sendFrame(frame)
      return
    }
    throw new Error('No connected port')
  }
}
