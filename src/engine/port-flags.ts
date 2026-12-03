import { useConfigStore } from '../store/config-store'
import type { AppConfig } from '../types'

export type PortFlag = 'sniff' | 'raw'
export type FlowControlMode = 'xon/xoff' | 'none'

export interface PortFlags {
  sniff: boolean
  raw: boolean
  flowControl: FlowControlMode
}

// The three per-port settings have to decide something the engine actually does, otherwise the panel
// is a row that changes nothing. They were stored by the config layer and read by nobody, and there
// was no UI for them at all, so an operator could not even set them:
//
//   sniff       — this port's traffic is copied to the Sniffer panel;
//   raw         — this port is a text port: bytes that do not form a decodable DDT2 span are handled
//                 as text instead of being reported as a broken frame;
//   flowControl — whether 0x11/0x13 in the incoming stream are flow bytes or data.
//
// Reading them through the store (not through a config object captured at connect) is what makes a
// change take effect on a port that is already connected.
export function portFlags(config: AppConfig, portName: string): PortFlags {
  const port = config.ports.find((p) => p.name === portName)
  return {
    // A packet that cannot be traced to a config row is still recorded: the flag can only be false for
    // a port the app knows about, and losing data because of an unknown name is a worse failure than
    // capturing something the operator did not ask for.
    sniff: port ? port.sniff : true,
    raw: port ? port.raw : false,
    flowControl: port?.serial?.flowControl ?? 'xon/xoff',
  }
}

// Resolved at the moment of use, so a change in the panel reaches a port that is already connected.
export function currentPortFlags(portName: string): PortFlags {
  return portFlags(useConfigStore.getState().config, portName)
}
