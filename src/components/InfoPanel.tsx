import type { ReactNode } from 'react'
import { version } from '../../package.json'

interface InfoRow {
  label: string
  value: ReactNode
}

interface Library {
  name: string
  url: string
  license: string
}

// Licenses and homepages as published in each package's package.json (#14)
const RUNTIME_LIBS: Library[] = [
  { name: 'react', url: 'https://react.dev/', license: 'MIT' },
  { name: 'react-dom', url: 'https://react.dev/', license: 'MIT' },
  { name: 'zustand', url: 'https://github.com/pmndrs/zustand', license: 'MIT' },
  { name: 'leaflet', url: 'https://leafletjs.com/', license: 'BSD-2-Clause' },
  { name: 'react-leaflet', url: 'https://react-leaflet.js.org', license: 'Hippocratic-2.1' },
  { name: 'react-markdown', url: 'https://github.com/remarkjs/react-markdown', license: 'MIT' },
  { name: 'remark-gfm', url: 'https://github.com/remarkjs/remark-gfm', license: 'MIT' },
  { name: 'rehype-slug', url: 'https://github.com/rehypejs/rehype-slug', license: 'MIT' },
  { name: 'fflate', url: 'https://101arrowz.github.io/fflate', license: 'MIT' },
  { name: 'uuid', url: 'https://github.com/uuidjs/uuid', license: 'MIT' },
]

const BUILD_LIBS: Library[] = [
  { name: 'vite', url: 'https://vite.dev', license: 'MIT' },
  { name: 'vite-plugin-pwa', url: 'https://github.com/vite-pwa/vite-plugin-pwa', license: 'MIT' },
  { name: 'workbox', url: 'https://developer.chrome.com/docs/workbox', license: 'MIT' },
]

function siteName(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\/$/, '')
}

export function InfoPanel() {
  const rows: InfoRow[] = [
    { label: 'Version', value: version },
    { label: 'Author', value: 'Maurizio Andreotti' },
    { label: 'License', value: 'GPL-3.0-only' },
    { label: 'Protocol lineage', value: <a href="https://github.com/ham-radio-software/D-Rats" target="_blank" rel="noopener noreferrer">D-RATS reference — Dan Smith (2008)</a> },
    { label: 'GitHub', value: <a href="https://github.com/maurizioandreotti/d-rats-web" target="_blank" rel="noopener noreferrer">github.com/maurizioandreotti/d-rats-web</a> },
    { label: 'Map data', value: <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap contributors</a> },
  ]
  const libs = [...RUNTIME_LIBS, ...BUILD_LIBS]

  return (
    <div className="info-panel">
      {rows.map((row) => (
        <div key={row.label} className="info-row">
          <span className="info-label">{row.label}</span>
          <span className="info-value">{row.value}</span>
        </div>
      ))}
      <div className="info-heading">Libraries</div>
      {libs.map((lib) => (
        <div key={lib.name} className="info-row">
          <span className="info-label">{lib.name}</span>
          <span className="info-value">
            <a href={lib.url} target="_blank" rel="noopener noreferrer">{siteName(lib.url)}</a> · {lib.license}
          </span>
        </div>
      ))}
    </div>
  )
}
