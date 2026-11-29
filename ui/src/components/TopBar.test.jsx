import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from '../test/router.jsx'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import TopBar from './TopBar.jsx'
import { OPEN_PALETTE_EVENT } from '../lib/shortcuts.js'

// The top bar carries a link home (below md, where the rail's brand is not there).
function renderBar(onMenu = () => {}) {
  return render(<MemoryRouter><PrivacyProvider><TopBar onMenu={onMenu} /></PrivacyProvider></MemoryRouter>)
}

describe('TopBar search', () => {
  it('is a visible search field that shows the shortcut and opens the palette', () => {
    const opened = vi.fn()
    window.addEventListener(OPEN_PALETTE_EVENT, opened)
    renderBar()
    const search = screen.getByRole('button', { name: /Search/ })
    expect(search).toHaveTextContent(/Search/)
    expect(search).toHaveTextContent(/⌘K|Ctrl K/)
    fireEvent.click(search)
    window.removeEventListener(OPEN_PALETTE_EVENT, opened)
    expect(opened).toHaveBeenCalledTimes(1)
  })
})

describe('TopBar shortcuts button', () => {
  it('opens the shortcut sheet', () => {
    const opened = vi.fn()
    window.addEventListener('fc:open-shortcuts', opened)
    renderBar()
    fireEvent.click(screen.getByRole('button', { name: 'Keyboard shortcuts' }))
    window.removeEventListener('fc:open-shortcuts', opened)
    expect(opened).toHaveBeenCalledTimes(1)
  })
})

describe('TopBar menu', () => {
  it('opens the menu from a labelled button and names the product', () => {
    const onMenu = vi.fn()
    renderBar(onMenu)
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }))
    expect(onMenu).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('link', { name: 'Finance Copilot' })).toHaveAttribute('href', '/dashboard')
  })

  it('says whether amounts are hidden, in words and in state', () => {
    renderBar()
    const button = screen.getByRole('button', { name: 'Hide amounts' })
    expect(button).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(button)
    expect(screen.getByRole('button', { name: 'Show amounts' })).toHaveAttribute('aria-pressed', 'true')
  })
})
