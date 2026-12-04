// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { WikiPanel, isInternalHref } from './WikiPanel'

const GITHUB_DOCS = 'https://github.com/maurizioandreotti/d-rats-web/blob/main/docs/'

// What the panel says about the developer pages, and the reason the test checks it: a field machine
// has no network and no GitHub session, so a developer link is a link out, not a page.
const NOTE =
  'Opens on GitHub (private repo): needs network and a logged-in session. The pages above work offline.'

describe('WikiPanel', () => {
  let openSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
  })

  afterEach(() => {
    cleanup()
    openSpy.mockRestore()
  })

  it('resolves the wiki links that have to keep working offline', () => {
    // The way the wiki markdown writes them
    expect(isInternalHref('features.md')).toBe('features')
    expect(isInternalHref('index.md')).toBe('index')
    // The repo way, still accepted
    expect(isInternalHref('./wiki/troubleshooting.md')).toBe('troubleshooting')
    // An anchor on a page still resolves to the page
    expect(isInternalHref('features.md#file-transfer')).toBe('features')
  })

  it('does not resolve anything that is not one of the bundled pages', () => {
    // The developer docs are no longer in the app, so there is nothing to disambiguate: `./architecture.md`
    // can only be the operator page now
    expect(isInternalHref('./architecture.md')).toBe('architecture')
    expect(isInternalHref(`${GITHUB_DOCS}architecture.md`)).toBeNull()
    expect(isInternalHref('../AGENTS.md')).toBeNull()
  })

  it('opens a developer page on GitHub instead of rendering it in-app', () => {
    render(<WikiPanel />)

    fireEvent.click(screen.getByRole('button', { name: 'Protocols ↗' }))
    expect(openSpy).toHaveBeenCalledWith(`${GITHUB_DOCS}protocols.md`, '_blank', 'noopener')
    // The panel itself stays on the page it was showing — a developer link never replaces it
    expect(screen.getByRole('button', { name: 'Help Home' })).toBeTruthy()
    expect(screen.queryByText('DDT2 wire formats')).toBeNull()
  })

  it('switches to a wiki page when a wiki link is clicked, without leaving the app', () => {
    render(<WikiPanel />)

    fireEvent.click(screen.getByRole('link', { name: 'Features' }))
    expect(openSpy).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Features' })).toBeTruthy()
    expect(document.querySelector('.wiki-content')!.textContent).toContain('File Transfer')
  })

  it('states that the developer pages are not available offline', () => {
    render(<WikiPanel />)
    expect(document.querySelector('.wiki-nav-note')!.textContent).toBe(NOTE)
    // And the same notice is on the controls that open them, so a field operator cannot click one
    // thinking it is a page of the app
    expect(screen.getByRole('button', { name: 'Architecture ↗' }).getAttribute('title')).toBe(NOTE)
  })

  it('keeps the operator pages readable offline: they come from the bundle, not from GitHub', () => {
    render(<WikiPanel />)
    const content = document.querySelector('.wiki-content')!
    expect(content.textContent).toContain('D-RATS Web Wiki')
    expect(content.textContent).toContain('no server')
    // Only the six operator pages are in-app, so the panel has no developer page buttons
    expect(document.querySelectorAll('.wiki-nav-btn.external')).toHaveLength(6)
    expect(document.querySelectorAll('.wiki-nav-btn:not(.external)')).toHaveLength(6)
  })
})
