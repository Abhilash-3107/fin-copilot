import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, within, waitFor, act } from '@testing-library/react'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class ApiError extends Error {} }))

import { useLayoutEffect } from 'react'
import { LedgerProvider } from '../contexts/LedgerContext.jsx'
import { PeriodProvider, usePeriod } from '../contexts/PeriodContext.jsx'
import { MonthStatesProvider } from '../contexts/MonthStatesContext.jsx'
import PeriodPicker from './PeriodPicker.jsx'

// Statements say Nov is the latest statement month, but the server's ledger
// has payments in Sep and Oct only (a statement whose month differs from its data).
const STATEMENTS = [
  { id: 's2', bank_name: 'kotak', statement_month: '2026-11', uploaded_at: '2026-11-20' },
  { id: 's1', bank_name: 'kotak', statement_month: '2026-09', uploaded_at: '2026-10-01' },
]

function renderPicker() {
  render(
    <LedgerProvider>
      <PeriodProvider>
        <PeriodPicker />
      </PeriodProvider>
    </LedgerProvider>
  )
}

beforeEach(() => {
  localStorage.clear()
  mockApi.get.mockImplementation(path => Promise.resolve(
    path === '/statements' ? STATEMENTS : path === '/transactions/months' ? { months: ['2026-09', '2026-10'] } : [],
  ))
})

describe('PeriodPicker', () => {
  it('offers the months that have payments, newest first, not the statements months', async () => {
    renderPicker()
    const picker = await screen.findByRole('combobox', { name: 'Period' })
    await waitFor(() => expect(within(picker).getAllByRole('option').map(o => o.value)).toEqual([
      'all', '2026-10', '2026-09',
    ]))
  })

  it('offers a month a statement runs into, though no statement starts in it', async () => {
    // One statement starting 5 Oct and ending 15 Nov: its own month says only October.
    mockApi.get.mockImplementation(path => Promise.resolve(
      path === '/statements'
        ? [{ id: 's1', bank_name: 'generic', statement_month: '2026-10', uploaded_at: '2026-11-16' }]
        : path === '/transactions/months' ? { months: ['2026-10', '2026-11'] } : [],
    ))
    renderPicker()
    const picker = await screen.findByRole('combobox', { name: 'Period' })
    await waitFor(() => expect(within(picker).getAllByRole('option').map(o => o.value)).toContain('2026-11'))
  })
})

describe('PeriodPicker with closed months', () => {
  it('marks a closed month in the list', async () => {
    mockApi.get.mockImplementation(path => Promise.resolve(
      path === '/months' ? { current: '2026-10', months: [{ month: '2026-09', state: 'closed' }, { month: '2026-10', state: 'open' }] }
        : path === '/transactions/months' ? { months: ['2026-09', '2026-10'] } : [],
    ))
    render(
      <LedgerProvider><PeriodProvider><MonthStatesProvider>
        <PeriodPicker />
      </MonthStatesProvider></PeriodProvider></LedgerProvider>,
    )
    const picker = await screen.findByRole('combobox', { name: 'Period' })
    await waitFor(() => expect(within(picker).getAllByRole('option').map(o => o.textContent)).toEqual(['All time', 'Oct 2026', 'Sep 2026 (closed)']))
  })

  it('keeps a choice made as the months arrive, before the default is set', async () => {
    // A layout effect chooses between the months reaching the screen and the default being
    // applied, which is where a quick click lands.
    function Chooses() {
      const { months, setMonth } = usePeriod()
      useLayoutEffect(() => { if (months.length) setMonth('all') }, [months.length, setMonth])
      return null
    }
    render(
      <LedgerProvider><PeriodProvider><PeriodPicker /><Chooses /></PeriodProvider></LedgerProvider>
    )
    const picker = await screen.findByRole('combobox', { name: 'Period' })
    await waitFor(() => expect(within(picker).getAllByRole('option')).toHaveLength(3))
    await act(async () => {})
    expect(picker).toHaveValue('all')
  })
})
