import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Routes, Route, useLocation, useNavigate } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'
import { InsightsRedirect, LEGACY_REDIRECTS, LegacyRedirects, SETTINGS_VIEWS, settingsViewFor } from './legacyRoutes.jsx'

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
        <Route path="insights" element={<InsightsRedirect />} />
        <Route path="*" element={<><Where /><Back /></>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('old routes', () => {
  it.each([
    ['/dashboard', '/month'],
    ['/review', '/check'],
    ['/sort', '/check'],
    ['/ledger', '/transactions'],
    ['/upload', '/statements'],
    ['/more', '/month'],
  ])('%s opens %s', (from, to) => {
    renderAt(from)
    expect(screen.getByTestId('where')).toHaveTextContent(`${to}`)
  })

  it('names exactly the screens that were renamed or folded', () => {
    expect(Object.keys(LEGACY_REDIRECTS).sort()).toEqual(['dashboard', 'groups', 'ledger', 'more', 'review', 'sort', 'upload'])
  })

  it('keeps the query string, so a deep link lands filtered', () => {
    renderAt('/ledger?category=Food&month=2026-10&txn=abc')
    expect(screen.getByTestId('where').textContent).toBe('/transactions?category=Food&month=2026-10&txn=abc')
  })

  it('keeps the hash', () => {
    renderAt('/review?x=1#top')
    expect(screen.getByTestId('where').textContent).toBe('/check?x=1#top')
  })

  it('replaces the history entry, so Back does not bounce', () => {
    renderAt('/upload')
    expect(screen.getByTestId('where').textContent).toBe('/statements')
    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    expect(screen.getByTestId('where').textContent).toBe('/start')
  })
})

describe('/insights', () => {
  it.each([
    ['/insights', '/money-map'],
    ['/insights?month=2026-10', '/money-map/2026-10'],
    ['/insights?month=2026-10&account_id=a1', '/money-map/2026-10'],
    ['/insights?month=bogus', '/money-map'],
  ])('%s opens %s', (from, to) => {
    renderAt(from)
    expect(screen.getByTestId('where').textContent).toBe(to)
  })
})

describe('settings views', () => {
  it.each([
    ['general', 'categorising'],
    ['ai', 'categorising'],
    ['teach', 'categorising'],
    ['insights', 'categorising'],
    ['categories', 'categories'],
    ['rules', 'rules'],
    ['data', 'data'],
    ['nope', 'categorising'],
    [null, 'categorising'],
  ])('the old ?tab=%s opens %s', (tab, view) => {
    expect(settingsViewFor(undefined, tab)).toBe(view)
  })

  it.each(['model', 'sorting', 'developer', 'nope'])('the old view %s is part of Categorising now', (view) => {
    expect(settingsViewFor(view, null)).toBe('categorising')
  })

  it('lists the views in order', () => {
    expect(SETTINGS_VIEWS.map(v => v.id)).toEqual(['categorising', 'categories', 'rules', 'assistant', 'changes', 'data', 'appearance'])
    expect(SETTINGS_VIEWS.map(v => v.label)).toEqual(['Categorising', 'Categories', 'Payees and rules', 'Assistant', 'Changes', 'Your data', 'Appearance'])
  })
})
