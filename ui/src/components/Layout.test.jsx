import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Routes, Route } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

const { statementCtx } = vi.hoisted(() => ({ statementCtx: { error: null, reload: vi.fn() } }))
vi.mock('../contexts/LedgerContext.jsx', () => ({ useLedger: () => statementCtx }))
vi.mock('../contexts/AnnotationJobContext.jsx', () => ({ useAnnotationJob: () => ({ job: null }) }))
vi.mock('./Sidebar.jsx', () => ({ default: () => <nav /> }))
vi.mock('./BottomBar.jsx', () => ({ default: () => <nav /> }))
vi.mock('./AnnotationProgress.jsx', () => ({ default: () => null }))
vi.mock('./ApprovalCard.jsx', () => ({ default: () => null }))
vi.mock('./CommandPalette.jsx', () => ({ default: () => null }))
vi.mock('./ShortcutSheet.jsx', () => ({ default: () => null }))
vi.mock('./DemoBanner.jsx', () => ({ default: () => null }))

import Layout from './Layout.jsx'

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/" element={<Layout />}>
          <Route path="month" element={<p>This month page</p>} />
          <Route path="upload" element={<p>Upload page</p>} />
          <Route path="statements" element={<p>Statements page</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

describe('Layout and the statement list', () => {
  it('says the accounts could not load, above the page, with Retry', () => {
    statementCtx.error = new TypeError('Failed to fetch')
    renderAt('/month')
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load your accounts.")
    expect(screen.getByText('This month page')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(statementCtx.reload).toHaveBeenCalledTimes(1)
  })

  it('leaves Statements to show its own', () => {
    statementCtx.error = new TypeError('Failed to fetch')
    renderAt('/statements')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows nothing when the list loaded', () => {
    statementCtx.error = null
    renderAt('/month')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('Layout skip link', () => {
  it('is the first stop in the page and moves focus to the main region', () => {
    statementCtx.error = null
    renderAt('/month')
    const skip = screen.getByRole('link', { name: 'Skip to main content' })
    const stops = [...document.querySelectorAll('a[href], button, [tabindex="0"]')]
    expect(stops[0]).toBe(skip)
    fireEvent.click(skip)
    expect(screen.getByRole('main')).toHaveFocus()
    // It does not change the route: this app routes on the hash.
    expect(skip.getAttribute('href')).toBe('#main')
  })

  it('names the main region so the link has somewhere to go', () => {
    statementCtx.error = null
    renderAt('/month')
    expect(screen.getByRole('main')).toHaveAttribute('id', 'main')
  })
})

describe('Layout grounds', () => {
  it('sits the shell and the page region on the ground token, so light theme shows no dark shell', () => {
    statementCtx.error = null
    const { container } = renderAt('/month')
    expect(container.firstChild).toHaveClass('bg-ground', 'text-ink')
    expect(screen.getByRole('main')).toHaveClass('bg-ground')
    // No raw colour anywhere in the shell: tokens only.
    expect(container.innerHTML).not.toMatch(/#[0-9a-f]{3,8}\b|bg-\[|text-\[#|\b(slate|gray|zinc|neutral)-\d/i)
  })
})

describe('Layout and the approval card', () => {
  it('leaves room under the page for the card in the corner', () => {
    // A window wide enough for the side menu, which is where the card floats.
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    renderAt('/month')
    expect(screen.getByRole('main').getAttribute('style')).toContain('--approval-space')
    vi.unstubAllGlobals()
  })
})
