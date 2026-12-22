import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { Routes, Route, useNavigate } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'
import Sidebar from './Sidebar.jsx'

function GoSettings() {
  const navigate = useNavigate()
  return <button type="button" onClick={() => navigate('/settings')}>go</button>
}

function renderSidebar({ open = false, onClose = () => {}, path = '/dashboard' } = {}) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="*" element={<><Sidebar open={open} onClose={onClose} /><GoSettings /></>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('Sidebar', () => {
  it('names its navigation and brand, and marks the page you are on', () => {
    renderSidebar()
    const nav = screen.getByRole('navigation', { name: 'Main' })
    expect(within(nav).getByRole('link', { name: 'Dashboard' })).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('link', { name: 'Money Map' })).not.toHaveAttribute('aria-current')
    expect(screen.getByRole('link', { name: 'Finance Copilot' })).toHaveAttribute('href', '/dashboard')
    expect(screen.getByRole('link', { name: 'Settings' })).toBeInTheDocument()
  })

  it('keeps no second copy of the menu in the page while the drawer is closed', () => {
    renderSidebar()
    expect(screen.getAllByRole('navigation')).toHaveLength(1)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('is a drawer when opened: a dialog named Menu that closes with its button and Escape', () => {
    const onClose = vi.fn()
    renderSidebar({ open: true, onClose })
    const drawer = screen.getByRole('dialog', { name: 'Menu' })
    expect(within(drawer).getByRole('navigation', { name: 'Main' })).toBeInTheDocument()
    expect(within(drawer).getByRole('link', { name: 'Teach Me' })).toBeInTheDocument()
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(drawer, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('closes when the route changes, so one tap navigates and dismisses', () => {
    const onClose = vi.fn()
    renderSidebar({ open: true, onClose })
    onClose.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'go' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('is a rail from lg (1024px) up and a drawer below it, so a tablet gets the full width', () => {
    const { container } = renderSidebar()
    const rail = container.querySelector('aside')
    expect(rail).toHaveClass('hidden', 'lg:flex')
    expect(rail.className).not.toMatch(/\bmd:/)
  })

  describe('growing the window while the drawer is open', () => {
    const original = window.matchMedia
    afterEach(() => { window.matchMedia = original })

    it('closes it once the window reaches rail width, and not before', () => {
      let listener
      const asked = []
      window.matchMedia = query => {
        asked.push(query)
        return {
          matches: false,
          addEventListener: (_, fn) => { listener = fn },
          removeEventListener: () => {},
        }
      }
      const onClose = vi.fn()
      renderSidebar({ open: true, onClose })
      expect(asked).toEqual(['(min-width: 1024px)'])
      listener({ matches: false })
      expect(onClose).not.toHaveBeenCalled()
      listener({ matches: true })
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })
})
