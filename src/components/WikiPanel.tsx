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

// Only the operator pages are in the app. They are the pages a field machine needs when there is
// no network, and they are small (~26 KB). The developer docs are the repo's own files: they are
// linked, not copied. Embedding them was a second copy of the same content — docs/architecture.md
// and docs/wiki/architecture.md described the same architecture at two levels — and the service
// worker precached ~116 KB of markdown that nobody reads on a field machine.
const PAGES: Record<string, { title: string; content: string }> = {
  index: { title: 'Help Home', content: wikiIndex },
  features: { title: 'Features', content: wikiFeatures },
  'radio-setup': { title: 'Radio Setup', content: wikiRadioSetup },
  technical: { title: 'Technical Aspects', content: wikiTechnical },
  architecture: { title: 'Webapp Architecture', content: wikiArchitecture },
  troubleshooting: { title: 'Troubleshooting', content: wikiTroubleshooting },
}

const REPO_DOCS_URL = 'https://github.com/maurizioandreotti/d-rats-web/blob/main/docs/'

const DEVELOPER_DOCS = [
  { file: 'architecture.md', title: 'Architecture' },
  { file: 'protocols.md', title: 'Protocols' },
  { file: 'api-reference.md', title: 'API Reference' },
  { file: 'development.md', title: 'Development' },
  { file: 'deployment.md', title: 'Deployment' },
  { file: 'testing.md', title: 'Testing' },
]

// What the panel has to say about those links, because a field machine cannot use them: they need
// network, and the repo is private, so they only open in a GitHub session logged into the
// maintainer's account. The user pages above are the ones that work offline.
const DEVELOPER_DOCS_NOTE =
  'Opens on GitHub (private repo): needs network and a logged-in session. The pages above work offline.'

const USER_PAGE_KEYS = ['index', 'features', 'radio-setup', 'technical', 'architecture', 'troubleshooting']

// Links inside the wiki are bare names (`features.md`), which is also how GitHub renders them from
// docs/wiki/. `./wiki/features.md` is accepted as well, so a link written the repo way still
// resolves here. With only the user pages in the app there is nothing left to disambiguate: a link
// that names one of them opens in-app, anything else is a link out.
export function isInternalHref(href: string): string | null {
  const pagePart = href.replace(/#.*$/, '')
  const key = pagePart.replace(/^\.?\/?(?:wiki\/)?/, '').replace(/\.md$/, '')
  return PAGES[key] ? key : null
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
    // Everything left — external URLs and any relative link that has no in-app page — opens in a
    // new tab, so the app (and the live serial connections it holds) is never discarded by a
    // navigation
    e.preventDefault()
    window.open(href, '_blank', 'noopener')
  }, [])

  const openDeveloperDoc = useCallback((file: string) => {
    window.open(REPO_DOCS_URL + file, '_blank', 'noopener')
  }, [])

  if (!current) {
    return <div className="wiki-panel">Page not found</div>
  }

  return (
    <div className="wiki-panel">
      <nav className="wiki-nav">
        <div className="wiki-nav-group">
          {USER_PAGE_KEYS.map((key) => (
            <button
              key={key}
              className={`wiki-nav-btn ${key === page ? 'active' : ''}`}
              onClick={() => setPage(key)}
            >
              {PAGES[key]!.title}
            </button>
          ))}
        </div>
        <div className="wiki-nav-group">
          <span className="wiki-nav-label" title={DEVELOPER_DOCS_NOTE}>
            Developer docs
          </span>
          {DEVELOPER_DOCS.map((doc) => (
            <button
              key={doc.file}
              className="wiki-nav-btn external"
              title={DEVELOPER_DOCS_NOTE}
              onClick={() => openDeveloperDoc(doc.file)}
            >
              {doc.title} ↗
            </button>
          ))}
        </div>
        <div className="wiki-nav-note">{DEVELOPER_DOCS_NOTE}</div>
      </nav>

      <div className="wiki-content" ref={contentRef} onClick={handleLinkClick}>
        <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSlug]}>
          {current.content}
        </ReactMarkdown>
      </div>
    </div>
  )
}
