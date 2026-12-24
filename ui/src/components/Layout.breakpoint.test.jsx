import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Routes, Route } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

vi.mock('../contexts/LedgerContext.jsx', () => ({ useLedger: () => ({ error: null }) }))
vi.mock('../contexts/AnnotationJobContext.jsx', () => ({ useAnnotationJob: () => ({ job: null }) }))
vi.mock('./Sidebar.jsx', () => ({ default: () => <p>side menu</p> }))
vi.mock('./BottomBar.jsx', () => ({ default: () => <p>bottom bar</p> }))
vi.mock('./ApprovalCard.jsx', () => ({ default: () => null }))
vi.mock('./CommandPalette.jsx', () => ({ default: () => null }))
vi.mock('./ShortcutSheet.jsx', () => ({ default: () => null }))
vi.mock('./DemoBanner.jsx', () => ({ default: () => null }))

import Layout from './Layout.jsx'

afterEach(() => {
  vi.unstubAllGlobals()
  document.documentElement.style.removeProperty('--breakpoint-nav')
})

describe('Layout and the breakpoint', () => {
  it.each([[true, 'side menu'], [false, 'bottom bar']])('asks for the width index.css names (%s: %s)', (matches, menu) => {
    document.documentElement.style.setProperty('--breakpoint-nav', '37rem')
    const matchMedia = vi.fn(query => ({ matches: matches && query === '(min-width: 37rem)', addEventListener() {}, removeEventListener() {} }))
    vi.stubGlobal('matchMedia', matchMedia)
    render(<MemoryRouter><Routes><Route path="/" element={<Layout />} /></Routes></MemoryRouter>)
    expect(matchMedia).toHaveBeenCalledWith('(min-width: 37rem)')
    expect(screen.getByText(menu)).toBeInTheDocument()
  })
})
