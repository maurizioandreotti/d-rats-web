import { useEffect } from 'react'
import { Layout } from './components/Layout'
import { RadioSerial } from './engine/serial'
import { useSnifferStore } from './store/sniffer-store'
import './App.css'

function App() {
  useEffect(() => {
    const cb = (direction: 'rx' | 'tx', data: Uint8Array, portName: string) => {
      // The store owns the per-port Sniff flag, so the panel's checkbox decides this at the moment the
      // packet arrives rather than at the moment the listener was registered.
      useSnifferStore.getState().addPacket(direction, data, portName)
    }
    RadioSerial.addSniffListener(cb)
    return () => {
      RadioSerial.removeSniffListener(cb)
    }
  }, [])

  return <Layout />
}

export default App
