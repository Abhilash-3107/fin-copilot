import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Routes, Route, useLocation, useNavigate } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'
import { LEGACY_REDIRECTS, LegacyRedirects, SETTINGS_VIEWS, SettingsRedirect } from './legacyRoutes.jsx'

function Where() {
  const { pathname, search, hash } = useLocation()
  return <p data-testid="where">{pathname + search + hash}</p>
}

function Back() {
  const navigate = useNavigate()
  return <button type="button" onClick={() => navigate(-1)}>back</button>
}

function renderAt(entry) {
  return render(
    <MemoryRouter initialEntries={['/start', entry]} initialIndex={1}>
      <Routes>
        {LegacyRedirects()}
        <Route path="settings" element={<SettingsRedirect />} />
        <Route path="*" element={<><Where /><Back /></>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('old routes', () => {
  it.each([
    ['/dashboard', '/month'],
    ['/review', '/sort'],
    ['/transactions', '/ledger'],
    ['/upload', '/statements'],
  ])('%s opens %s', (from, to) => {
    renderAt(from)
    expect(screen.getByTestId('where')).toHaveTextContent(`${to}`)
  })

  it('names exactly the four screens that were renamed', () => {
    expect(Object.keys(LEGACY_REDIRECTS).sort()).toEqual(['dashboard', 'review', 'transactions', 'upload'])
  })

  it('keeps the query string, so a deep link lands filtered', () => {
    renderAt('/transactions?category=Food&month=2026-10&txn=abc')
    expect(screen.getByTestId('where').textContent).toBe('/ledger?category=Food&month=2026-10&txn=abc')
  })

  it('keeps the hash', () => {
    renderAt('/review?x=1#top')
    expect(screen.getByTestId('where').textContent).toBe('/sort?x=1#top')
  })

  it('replaces the history entry, so Back does not bounce', () => {
    renderAt('/upload')
    expect(screen.getByTestId('where').textContent).toBe('/statements')
    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    expect(screen.getByTestId('where').textContent).toBe('/start')
  })
})

describe('/settings', () => {
  it('opens the model view', () => {
    renderAt('/settings')
    expect(screen.getByTestId('where').textContent).toBe('/settings/model')
  })

  it.each([
    ['general', 'developer'],
    ['ai', 'model'],
    ['teach', 'sorting'],
    ['insights', 'sorting'],
    ['categories', 'categories'],
    ['rules', 'rules'],
    ['data', 'data'],
  ])('sends ?tab=%s to %s', (tab, view) => {
    renderAt(`/settings?tab=${tab}`)
    expect(screen.getByTestId('where').textContent).toBe(`/settings/${view}`)
  })

  it('sends an unknown tab to the model view', () => {
    renderAt('/settings?tab=nope')
    expect(screen.getByTestId('where').textContent).toBe('/settings/model')
  })

  it('lists the views in order', () => {
    expect(SETTINGS_VIEWS.map(v => v.id)).toEqual(['model', 'sorting', 'categories', 'rules', 'data', 'developer'])
    expect(SETTINGS_VIEWS.map(v => v.label)).toEqual(['Model', 'Sorting', 'Categories', 'Rules', 'Data', 'Developer'])
  })
})
