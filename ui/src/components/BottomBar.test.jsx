import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { MemoryRouter } from '../test/router.jsx'
import BottomBar from './BottomBar.jsx'

const renderAt = path => render(<MemoryRouter initialEntries={[path]}><BottomBar /></MemoryRouter>)

describe('BottomBar', () => {
  it('has This month, Transactions, Money Map and More', () => {
    renderAt('/month')
    const links = within(screen.getByRole('navigation', { name: 'Main' })).getAllByRole('link')
    expect(links.map(a => [a.textContent, a.getAttribute('href')])).toEqual([
      ['This month', '/month'], ['Transactions', '/transactions'], ['Money Map', '/money-map'], ['More', '/more'],
    ])
  })

  it.each([['/check', 'This month'], ['/settings/model', 'More'], ['/transactions', 'Transactions']])('at %s marks %s', (path, name) => {
    renderAt(path)
    expect(screen.getAllByRole('link').filter(a => a.hasAttribute('aria-current')).map(a => a.textContent)).toEqual([name])
  })
})
