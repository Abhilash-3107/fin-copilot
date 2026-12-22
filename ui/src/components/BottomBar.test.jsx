import { describe, it, expect, vi } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import { Link, Routes, Route } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { OPEN_PALETTE_EVENT, OPEN_SHORTCUTS_EVENT } from '../lib/shortcuts.js'
import BottomBar from './BottomBar.jsx'

const renderAt = path => render(
  <MemoryRouter initialEntries={[path]}>
    <PrivacyProvider>
      <main id="main" tabIndex={-1}>
        <Routes><Route path="*" element={<Link to="/check">elsewhere</Link>} /></Routes>
      </main>
      <BottomBar />
    </PrivacyProvider>
  </MemoryRouter>,
)

const bar = () => screen.getByRole('navigation', { name: 'Main' })
const more = () => within(bar()).getByRole('button', { name: 'More' })
const openSheet = () => { fireEvent.click(more()); return screen.getByRole('dialog', { name: 'More' }) }

describe('BottomBar', () => {
  it('has This month, Transactions and Money Map as links, and More as a button', () => {
    renderAt('/month')
    expect(within(bar()).getAllByRole('link').map(a => [a.textContent, a.getAttribute('href')])).toEqual([
      ['This month', '/month'], ['Transactions', '/transactions'], ['Money Map', '/money-map'],
    ])
    expect(more()).toHaveAttribute('aria-haspopup', 'dialog')
    expect(more()).toHaveAttribute('aria-expanded', 'false')
  })

  it.each([['/check', 'This month'], ['/settings/model', 'More'], ['/transactions', 'Transactions']])('at %s marks %s', (path, name) => {
    renderAt(path)
    expect([...bar().querySelectorAll('[aria-current]')].map(a => a.textContent)).toEqual([name])
  })

  it('opens a sheet over the screen with the rest of the screens', () => {
    renderAt('/month')
    const sheet = openSheet()
    expect(within(sheet).getAllByRole('link').map(a => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Statements', '/statements'], ['People', '/people'], ['Settings', '/settings'],
    ])
    // The screen behind is still there.
    expect(screen.getByText('elsewhere')).toBeInTheDocument()
  })

  it('hides amounts in place, and gives focus back to More when closed', () => {
    renderAt('/month')
    const sheet = openSheet()
    fireEvent.click(within(sheet).getByRole('button', { name: 'Hide amounts' }))
    expect(within(sheet).getByRole('button', { name: 'Show amounts' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(more()).toHaveFocus()
  })

  it.each(['People', 'Statements'])('choosing %s closes the sheet and moves focus to the page', name => {
    renderAt('/people')
    fireEvent.click(within(openSheet()).getByRole('link', { name }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('main')).toHaveFocus()
  })

  it.each([['Search', OPEN_PALETTE_EVENT], ['Keyboard shortcuts', OPEN_SHORTCUTS_EVENT]])(
    '%s closes the sheet first, so what it opens sits over the screen', (name, event) => {
      const seen = vi.fn(() => [screen.queryByRole('dialog', { name: 'More' }), document.activeElement.textContent])
      window.addEventListener(event, seen)
      renderAt('/month')
      fireEvent.click(within(openSheet()).getByRole('button', { name }))
      window.removeEventListener(event, seen)
      expect(seen).toHaveReturnedWith([null, 'More'])
    })
})
