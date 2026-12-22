import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from '../test/router.jsx'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { OPEN_PALETTE_EVENT } from '../lib/shortcuts.js'
import More from './More.jsx'

const renderMore = () => render(<MemoryRouter><PrivacyProvider><More /></PrivacyProvider></MemoryRouter>)

describe('More', () => {
  it('lists the screens the bottom bar has no room for', () => {
    renderMore()
    expect(screen.getByRole('heading', { level: 1, name: 'More' })).toBeInTheDocument()
    expect(screen.getAllByRole('link').map(a => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Statements', '/statements'], ['People', '/people'], ['Settings', '/settings'],
    ])
  })

  it('carries Search, Hide amounts and Keyboard shortcuts', () => {
    const opened = vi.fn()
    window.addEventListener(OPEN_PALETTE_EVENT, opened)
    renderMore()
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    window.removeEventListener(OPEN_PALETTE_EVENT, opened)
    expect(opened).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Hide amounts' }))
    expect(screen.getByRole('button', { name: 'Show amounts' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Keyboard shortcuts' })).toBeInTheDocument()
  })
})
