import { useState, useCallback, useEffect, useRef } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeSlug from 'rehype-slug'
import wikiIndex from '../../docs/wiki/index.md?raw'
import wikiFeatures from '../../docs/wiki/features.md?raw'
import wikiRadioSetup from '../../docs/wiki/radio-setup.md?raw'
import wikiTechnical from '../../docs/wiki/technical.md?raw'
import wikiArchitecture from '../../docs/wiki/architecture.md?raw'
import wikiTroubleshooting from '../../docs/wiki/troubleshooting.md?raw'
import devArchitecture from '../../docs/architecture.md?raw'
import devProtocols from '../../docs/protocols.md?raw'
import devApiReference from '../../docs/api-reference.md?raw'
import devDevelopment from '../../docs/development.md?raw'
import devDeployment from '../../docs/deployment.md?raw'
import devTesting from '../../docs/testing.md?raw'

const PAGES: Record<string, { title: string; content: string }> = {
  index: { title: 'Help Home', content: wikiIndex },
  features: { title: 'Features', content: wikiFeatures },
  'radio-setup': { title: 'Radio Setup', content: wikiRadioSetup },
  technical: { title: 'Technical Aspects', content: wikiTechnical },
  architecture: { title: 'Webapp Architecture', content: wikiArchitecture },
  troubleshooting: { title: 'Troubleshooting', content: wikiTroubleshooting },
  // The developer docs are bundled too: the GitHub repo is private, so a
  // link out to it 404s for anyone not logged into the maintainer's account
  // — and a field machine is exactly that. In-app they work anywhere, offline.
  'dev-architecture': { title: 'Architecture', content: devArchitecture },
  'dev-protocols': { title: 'Protocols', content: devProtocols },
  'dev-api-reference': { title: 'API Reference', content: devApiReference },
  'dev-development': { title: 'Development', content: devDevelopment },
  'dev-deployment': { title: 'Deployment', content: devDeployment },
  'dev-testing': { title: 'Testing', content: devTesting },
}

const NAV_GROUPS: Array<{ label: string | null; keys: string[] }> = [
  {
    label: null,
    keys: ['index', 'features', 'radio-setup', 'technical', 'architecture', 'troubleshooting'],
  },
  {
    label: 'Developer',
    keys: [
      'dev-architecture',
      'dev-protocols',
      'dev-api-reference',
      'dev-development',
      'dev-deployment',
      'dev-testing',
    ],
  },
]

// The user wiki links to sibling pages by bare name (`features.md`); the
// developer docs link to siblings as `./name.md` and to the user wiki as
// `./wiki/name.md` (that is how the repo is laid out on GitHub). The prefix
// is what disambiguates: `./architecture.md` from a dev doc is the dev
// architecture page, bare `architecture.md` from a wiki page is the wiki one.
export function isInternalHref(href: string): string | null {
  const stripped = href.replace(/^https?:\/\/[^/]+\//, '')
  const pagePart = stripped.replace(/#.*$/, '')
  const wikiTarget = pagePart.match(/^(?:\.\/)?wiki\/(.+)\.md$/)
  const wikiKey = wikiTarget?.[1]
  if (wikiKey && PAGES[wikiKey]) return wikiKey
  if (pagePart.startsWith('./')) {
    const base = pagePart.slice(2).replace(/\.md$/, '')
    if (PAGES[`dev-${base}`]) return `dev-${base}`
    if (PAGES[base]) return base
    return null
  }
  for (const key of Object.keys(PAGES)) {
    if (pagePart === `${key}.md`) return key
  }
  return null
}

function getAnchor(href: string): string | null {
  const m = href.match(/#(.+)$/)
  return m ? m[1]!.toLowerCase() : null
}

// Links with no in-app page point at their source in the GitHub repo (private
// — opens only in a session logged into the maintainer's GitHub account).
const EXTERNAL_REWRITES: Record<string, string> = {
  '../AGENTS.md': 'https://github.com/maurizioandreotti/d-rats-web/blob/main/AGENTS.md',
}

export function WikiPanel() {
  const [page, setPage] = useState('index')
  const [anchor, setAnchor] = useState<string | null>(null)
  const current = PAGES[page]
  const contentRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!anchor) return
    setTimeout(() => {
      const el = contentRef.current?.querySelector(`#${CSS.escape(anchor)}`)
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setAnchor(null)
    }, 50)
  }, [page, anchor])

  const handleLinkClick = useCallback((e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a')
    if (!a) return
    const href = a.getAttribute('href')
    if (!href) return
    const pageKey = isInternalHref(href)
    if (pageKey) {
      e.preventDefault()
      setPage(pageKey)
      setAnchor(getAnchor(href))
      return
    }
    if (href.startsWith('#')) {
      e.preventDefault()
      setAnchor(href.slice(1))
      return
    }
    const bare = href.replace(/#.*$/, '')
    const rewritten = EXTERNAL_REWRITES[bare]
    if (rewritten) {
      e.preventDefault()
      const anchor = getAnchor(href)
      window.open(anchor ? `${rewritten}#${anchor}` : rewritten, '_blank', 'noopener')
      return
    }
    // Everything left — external URLs and any relative link that has no
    // in-app page — opens in a new tab, so the app (and the live serial
    // connections it holds) is never discarded by a navigation
    e.preventDefault()
    window.open(href, '_blank', 'noopener')
  }, [])

  if (!current) {
    return <div className="wiki-panel">Page not found</div>
  }

  return (
    <div className="wiki-panel">
      <nav className="wiki-nav">
        {NAV_GROUPS.map((group) => (
          <div className="wiki-nav-group" key={group.label ?? 'user'}>
            {group.label ? <span className="wiki-nav-label">{group.label}</span> : null}
            {group.keys.map((key) => (
              <button
                key={key}
                className={`wiki-nav-btn ${key === page ? 'active' : ''}`}
                onClick={() => setPage(key)}
              >
                {PAGES[key]!.title}
              </button>
            ))}
          </div>
        ))}
      </nav>

      <div className="wiki-content" ref={contentRef} onClick={handleLinkClick}>
        <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSlug]}>
          {current.content}
        </ReactMarkdown>
      </div>
    </div>
  )
}
