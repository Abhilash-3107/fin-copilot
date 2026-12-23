import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { MemoryRouter } from '../test/router.jsx'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { OPEN_PALETTE_EVENT, OPEN_SHORTCUTS_EVENT } from '../lib/shortcuts.js'
import Sidebar from './Sidebar.jsx'

function renderAt(path = '/month') {
  return render(<MemoryRouter initialEntries={[path]}><PrivacyProvider><Sidebar /></PrivacyProvider></MemoryRouter>)
}

describe('Sidebar', () => {
  it('has the name on top and the screens as text only, in order', () => {
    renderAt()
    expect(screen.getByRole('link', { name: 'Finance Copilot' })).toHaveAttribute('href', '/month')
    const links = within(screen.getByRole('navigation', { name: 'Main' })).getAllByRole('link')
    expect(links.map(a => a.textContent)).toEqual(['This month', 'Transactions', 'Statements', 'Money Map', 'People', 'Settings'])
    for (const link of links) expect(link.querySelector('svg')).toBeNull()
  })

  it.each([['/month', 'This month'], ['/check', 'This month'], ['/settings/rules', 'Settings'], ['/people/groups', 'People']])(
    'at %s marks %s', (path, name) => {
      renderAt(path)
      const current = screen.getAllByRole('link').filter(a => a.hasAttribute('aria-current'))
      expect(current.map(a => a.textContent)).toEqual([name])
    })

  it('opens search and the shortcuts from its foot', () => {
    const search = vi.fn()
    const keys = vi.fn()
    window.addEventListener(OPEN_PALETTE_EVENT, search)
    window.addEventListener(OPEN_SHORTCUTS_EVENT, keys)
    renderAt()
    const button = screen.getByRole('button', { name: 'Search' })
    expect(button).toHaveTextContent(/⌘K|Ctrl K/)
    fireEvent.click(button)
    fireEvent.click(screen.getByRole('button', { name: 'Keyboard shortcuts' }))
    window.removeEventListener(OPEN_PALETTE_EVENT, search)
    window.removeEventListener(OPEN_SHORTCUTS_EVENT, keys)
    expect(search).toHaveBeenCalledTimes(1)
    expect(keys).toHaveBeenCalledTimes(1)
  })

  it('hides and shows amounts, saying which in words and in state', () => {
    renderAt()
    const button = screen.getByRole('button', { name: 'Hide amounts' })
    expect(button).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(button)
    expect(screen.getByRole('button', { name: 'Show amounts' })).toHaveAttribute('aria-pressed', 'true')
  })
})
