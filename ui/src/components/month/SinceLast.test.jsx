import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import { Route, Routes, useLocation } from 'react-router-dom'
import { MemoryRouter } from '../../test/router.jsx'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn() } }))
vi.mock('../../lib/api.js', () => ({ api: mockApi }))

import { announceUndone } from '../../lib/undone.js'
import { PrivacyProvider } from '../../contexts/PrivacyContext.jsx'
import SinceLast, { sinceTitle } from './SinceLast.jsx'

const PRICE = { type: 'price', name: 'Netflix', keys: ['NFLX'], before: 649, after: 799, difference: 150, date: '2026-11-05' }
const NEW = { type: 'new', name: 'Cult.fit', keys: ['CULT'], amount: 1500, first_month: '2026-09', date: '2026-11-04' }
const NOT_PAID = { type: 'not_paid', name: 'Spotify', keys: ['SPOT'], amount: 119, last_date: '2026-10-01' }
const TWICE = {
  name: 'BigBasket', keys: ['BB'], amount: 1840, extra: 1, total: 1840,
  payments: [{ id: 't1', date: '2026-11-12', ref: '501200000001' }, { id: 't2', date: '2026-11-12', ref: '501300000002' }],
}
const FEES = {
  total: 590, items: [
    { id: 'f1', date: '2026-11-03', amount: 472, description: 'MIN BAL CHARGES OCT' },
    { id: 'f2', date: '2026-11-09', amount: 118, description: 'SMS CHARGES FOR QTR SEP 26' },
  ],
}
const NONE = { available: true, since: { month: '2026-10', closed: true }, commitments: [], paid_twice: [], fees: { total: 0, items: [] } }
const ALL = { ...NONE, commitments: [PRICE, NEW, NOT_PAID], paid_twice: [TWICE], fees: FEES }

let answer
beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  answer = ALL
  mockApi.get.mockImplementation(() => (answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)))
})

const ui = (month = '2026-11', stamp = 1) => (
  <PrivacyProvider><MemoryRouter><SinceLast month={month} stamp={stamp} /></MemoryRouter></PrivacyProvider>
)
const show = (month) => render(ui(month))
const block = () => screen.findByRole('region')
const lines = region => within(region).getAllByRole('listitem').map(li => li.textContent)

describe('SinceLast', () => {
  it('is titled by the month compared with, and says each finding in one line, in order', async () => {
    show()
    const region = await block()
    expect(mockApi.get).toHaveBeenCalledWith('/months/2026-11/changes')
    expect(region).toHaveAccessibleName('Since October')
    expect(lines(region)).toEqual([
      expect.stringContaining('Possibly paid twice: BigBasket, ₹1,840 on 12\u00a0November'),
      expect.stringContaining('Netflix charged ₹799, was ₹649'),
      expect.stringContaining('Cult.fit now repeats every month, ₹1,500'),
      expect.stringContaining('Spotify was not paid in November, usually ₹119'),
      expect.stringContaining('Bank fees: ₹590 in 2 charges'),
    ])
    expect(region).toHaveTextContent('UPI references 501200000001, 501300000002. If only one went through, your bank can trace the other with these.')
    expect(screen.queryByRole('button', { name: 'Show all' })).toBeNull()
  })

  it('links each line to its transactions', async () => {
    show()
    const region = await block()
    const href = name => within(region).getByRole('link', { name }).getAttribute('href')
    expect(href(/Possibly paid twice/)).toBe('/transactions?payee_key=BB&month=2026-11')
    expect(href(/Netflix/)).toBe('/transactions?payee_key=NFLX&month=all')
    expect(href(/Cult\.fit/)).toBe('/transactions?payee_key=CULT&month=2026-11')
    expect(href(/Spotify/)).toBe('/transactions?payee_key=SPOT&month=all')
  })

  it('looks at all time for a new charge from an earlier month, and says no reference it has not got', async () => {
    answer = {
      ...NONE,
      commitments: [{ ...NEW, date: '2026-10-04' }],
      paid_twice: [{ ...TWICE, payments: TWICE.payments.map(p => ({ ...p, ref: null })) }],
    }
    show()
    const region = await block()
    expect(region).not.toHaveTextContent('UPI reference')
    expect(within(region).getByRole('link', { name: /Cult\.fit/ }).getAttribute('href')).toContain('month=all')
  })

  it('says one reference, and more than two payments', async () => {
    const day = (id, ref = null) => ({ id, date: '2026-11-11', ref })
    answer = {
      ...NONE, paid_twice: [
        { ...TWICE, payments: [day('a', '501200000001'), day('b')] },
        { ...TWICE, name: 'Zepto', keys: ['Z'], extra: 2, payments: [day('c', '1'), day('d', '2'), day('e', '3')] },
      ],
    }
    show()
    const region = await block()
    expect(region).toHaveAccessibleName('Worth a look')
    expect(region).toHaveTextContent('Possibly paid twice: BigBasket, ₹1,840 on 11 November')
    expect(region).toHaveTextContent('UPI reference 501200000001. If only one went through, your bank can trace the other with it.')
    expect(region).toHaveTextContent('Possibly paid 3 times: Zepto, ₹1,840 on 11 November')
    expect(region).toHaveTextContent('UPI references 1, 2, 3. If only one went through, your bank can trace the others with these.')
  })

  it('names no reference when a payment came back, since nothing says which', async () => {
    const day = (id, ref) => ({ id, date: '2026-11-11', ref })
    answer = { ...NONE, paid_twice: [{ ...TWICE, extra: 1, payments: [day('a', '1'), day('b', '2'), day('c', '3')] }] }
    show()
    const region = await block()
    expect(region).toHaveTextContent('Possibly paid twice: BigBasket')
    expect(region).not.toHaveTextContent('UPI reference')
  })

  it('carries the payee\'s name to Transactions', async () => {
    answer = { ...NONE, commitments: [PRICE] }
    function Name() {
      return <p>opened {useLocation().state?.payeeName}</p>
    }
    render(
      <PrivacyProvider><MemoryRouter>
        <Routes>
          <Route path="/" element={<SinceLast month="2026-11" stamp={1} />} />
          <Route path="/transactions" element={<Name />} />
        </Routes>
      </MemoryRouter></PrivacyProvider>,
    )
    fireEvent.click(await screen.findByRole('link', { name: /Netflix/ }))
    expect(screen.getByText('opened Netflix')).toBeInTheDocument()
  })

  it('opens the fees to their lines, each a way to the transaction', async () => {
    answer = { ...NONE, fees: FEES }
    show()
    const region = await block()
    expect(region).toHaveAccessibleName('Worth a look')
    const button = within(region).getByRole('button', { name: /Bank fees/ })
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(within(region).queryByText('MIN BAL CHARGES OCT')).toBeNull()
    fireEvent.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(within(region).getByRole('link', { name: /MIN BAL CHARGES OCT/ })).toHaveAttribute('href', '/transactions?txn=f1')
    expect(within(region).getByRole('link', { name: /SMS CHARGES FOR QTR/ })).toHaveTextContent('₹118')
  })

  it('keeps paise on every fee line once one has them', async () => {
    answer = { ...NONE, fees: { total: 489.7, items: [{ ...FEES.items[0] }, { id: 'f3', date: '2026-11-09', amount: 17.7, description: 'SMS CHRG' }] } }
    show()
    const region = await block()
    fireEvent.click(within(region).getByRole('button', { name: /Bank fees/ }))
    expect(within(region).getByRole('link', { name: /MIN BAL/ })).toHaveTextContent('₹472.00')
  })

  it('says one charge in the singular, with paise kept', async () => {
    answer = { ...NONE, fees: { total: 17.7, items: [{ id: 'f1', date: '2026-11-03', amount: 17.7, description: 'SMS CHRG' }] } }
    show()
    expect(await block()).toHaveTextContent('Bank fees: ₹17.70 in 1 charge')
  })

  it('shows five lines and the rest behind Show all, in place', async () => {
    answer = { ...ALL, commitments: [PRICE, NEW, NOT_PAID, { ...NOT_PAID, name: 'Gym', keys: ['GYM'] }] }
    show()
    const region = await block()
    expect(lines(region)).toHaveLength(5)
    expect(region).not.toHaveTextContent('Bank fees')
    fireEvent.click(within(region).getByRole('button', { name: 'Show all' }))
    expect(lines(region)).toHaveLength(6)
    expect(region).toHaveTextContent('Bank fees')
    fireEvent.click(within(region).getByRole('button', { name: 'Show fewer' }))
    expect(lines(region)).toHaveLength(5)
  })

  it('names the year of another year', () => {
    expect(sinceTitle({ ...ALL, since: { month: '2025-12' } }, '2026-01')).toBe('Since December 2025')
  })

  it('masks amounts and references when amounts are hidden', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    show()
    const region = await block()
    for (const figure of ['₹1,840', '₹799', '₹649', '₹1,500', '₹119', '₹590', '501200000001', '501300000002']) {
      for (const node of within(region).getAllByText(figure)) expect(node).toHaveAttribute('data-privacy-mask')
    }
  })

  it('shows nothing when there is nothing to say, or the month closed without it', async () => {
    for (const nothing of [NONE, { ...NONE, available: false, since: null }, { ...ALL, available: false }]) {
      answer = nothing
      const { container, unmount } = show()
      await waitFor(() => expect(mockApi.get).toHaveBeenCalled())
      await Promise.resolve()
      expect(container).toBeEmptyDOMElement()
      unmount()
      mockApi.get.mockClear()
    }
  })

  it('says a failed load in one line, with Retry', async () => {
    answer = new Error('down')
    show()
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn\'t load what changed.')
    answer = ALL
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await block()).toHaveAccessibleName('Since October')
  })

  it('keeps a failure on screen, once, while it asks again', async () => {
    answer = new Error('down')
    const { rerender } = show()
    const alert = await screen.findByRole('alert')
    let reject
    mockApi.get.mockImplementation(() => new Promise((_, r) => { reject = r }))
    rerender(ui('2026-11', 2))
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('alert')).toBe(alert)
    reject(new Error('down'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled())
    expect(screen.getByRole('alert')).toBe(alert)
    // Another month's failure is not this month's.
    mockApi.get.mockImplementation(() => new Promise(() => {}))
    rerender(ui('2026-10', 3))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('asks again when the page reads again, and never shows one month under another', async () => {
    const { rerender } = show()
    await block()
    answer = { ...NONE, fees: FEES }
    rerender(ui('2026-11', 2))
    await waitFor(() => expect(screen.getByRole('region')).toHaveAccessibleName('Worth a look'))
    let resolve
    mockApi.get.mockImplementation(() => new Promise(r => { resolve = r }))
    rerender(ui('2026-10', 3))
    expect(screen.queryByRole('region')).toBeNull()
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith('/months/2026-10/changes'))
    resolve(ALL)
    await block()
  })

  it('reads again when a change is undone, from wherever', async () => {
    show()
    expect(await block()).toHaveAccessibleName('Since October')
    answer = { ...NONE, fees: FEES }
    act(() => announceUndone({ ids: ['c1'], transactions: [] }))
    await waitFor(() => expect(screen.getByRole('region')).toHaveAccessibleName('Worth a look'))
  })
})
