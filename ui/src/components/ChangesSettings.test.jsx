import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, within, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi, toast } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn() }, toast: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
vi.mock('../contexts/ToastContext.jsx', () => ({ ToastProvider: ({ children }) => children, useToast: () => toast }))

import ChangesSettings from './ChangesSettings.jsx'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { announceUndone } from '../lib/undone.js'

const pad = n => String(n).padStart(2, '0')
// A stored time is UTC; today and yesterday are the reader's own days.
const stored = (daysAgo, hour = 12) => {
  const d = new Date()
  d.setDate(d.getDate() - daysAgo)
  d.setHours(hour, 0, 0, 0)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00`
}
const change = (id, extra = {}) => ({
  id, summary: `Change ${id}`, created_at: stored(0), status: 'applied', transactions: 1, can_undo: true,
  undo_until: '2027-12-24 00:00:00', ...extra,
})
const detail = (id, extra = {}) => ({
  ...change(id),
  rows: [{
    transaction_id: 't1', date: '2026-10-05', name: 'Swiggy', amount: 250, direction: 'debit', again: false,
    facts: [
      { fact: 'Category', kind: 'text', before: 'Food', after: 'Travel' },
      { fact: 'Up to', kind: 'money', before: null, after: 500 },
    ],
  }],
  more: 0,
  ...extra,
})

let list
beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  list = [change('b'), change('a', { created_at: stored(1), status: 'reverted', can_undo: false })]
  mockApi.get.mockImplementation(path => {
    if (path.startsWith('/changes?')) return Promise.resolve(path.includes('before=') ? [change('older')] : list)
    return Promise.resolve(detail(path.split('/')[2]))
  })
})

const show = () => render(<MemoryRouter><PrivacyProvider><ChangesSettings /></PrivacyProvider></MemoryRouter>)
const item = summary => screen.getByText(summary).closest('li')

describe('the list of changes', () => {
  it('is grouped by day, and an undone one says so', async () => {
    show()
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Yesterday' })).toBeInTheDocument()
    expect(within(item('Change a')).getByText('Undone')).toBeInTheDocument()
    expect(within(item('Change a')).queryByRole('button', { name: /^Undo/ })).toBeNull()
    expect(within(item('Change b')).getByRole('button', { name: 'Undo: Change b, 12:00' })).toHaveTextContent('Undo')
  })

  it('says what goes here when there is nothing', async () => {
    list = []
    show()
    expect(await screen.findByText('Edits you make show up here, and you can undo them for 12 months.')).toBeInTheDocument()
  })

  it('a failed load says so and offers Retry', async () => {
    mockApi.get.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }))
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Change b')).toBeInTheDocument()
  })

  it('loads more when there are 50', async () => {
    list = Array.from({ length: 50 }, (_, i) => change(`c${i}`))
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Change older')).toBeInTheDocument()
    expect(mockApi.get).toHaveBeenLastCalledWith('/changes?limit=50&before=c49')
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })

  it('opens in place to before and after, with a link to the transaction', async () => {
    show()
    const row = await screen.findByRole('button', { name: /^Change b/ })
    expect(row).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(row)
    expect(row).toHaveAttribute('aria-expanded', 'true')
    expect(await screen.findByRole('link', { name: 'Swiggy' })).toHaveAttribute('href', '/transactions?txn=t1')
    expect(item('Change b')).toHaveTextContent('Category: Food → changed to Travel')
    expect(item('Change b')).toHaveTextContent('₹500')
  })

  it('amounts follow Hide amounts', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    list = [change('b', { summary: 'Put ₹900 aside' })]
    show()
    await userEvent.click(await screen.findByRole('button', { name: /^Put/ }))
    await screen.findByRole('link', { name: 'Swiggy' })
    expect(screen.queryByText(/Put ₹900/)).toBeNull()
    for (const figure of screen.queryAllByText(/₹/)) expect(figure).toHaveAttribute('data-privacy-mask')
  })

  it('says where a deleted statement is, which has no rows to show', async () => {
    list = [change('d', { summary: 'Deleted Kotak (Oct 2026)', transactions: 40, undo_until: '2027-01-23 10:00:00' })]
    mockApi.get.mockImplementation(path => (path.startsWith('/changes?')
      ? Promise.resolve(list) : Promise.resolve({ ...list[0], rows: [], more: 0 })))
    show()
    await userEvent.click(await screen.findByRole('button', { name: /^Deleted Kotak/ }))
    expect(await screen.findByText('Undo puts the statement and its transactions back. You can do that until 23 January 2027.')).toBeInTheDocument()
  })

  it('a change to something else opens to what became of it', async () => {
    list = [change('r', { summary: 'Added a rule', transactions: 0 })]
    mockApi.get.mockImplementation(path => (path.startsWith('/changes?') ? Promise.resolve(list) : Promise.resolve({
      ...list[0], more: 0, rows: [{ transaction_id: null, date: null, name: 'Rule for swiggy', amount: null, direction: null,
        again: false, facts: [{ fact: 'Pattern', kind: 'text', before: null, after: 'swiggy' }] }],
    })))
    show()
    await userEvent.click(await screen.findByRole('button', { name: /^Added a rule/ }))
    expect(await screen.findByText('Rule for swiggy')).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('undo marks it undone and keeps the keyboard on it', async () => {
    mockApi.post.mockResolvedValue({ restored: 1, transactions: ['t1'], left: [] })
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Undo: Change b, 12:00' }))
    expect(mockApi.post).toHaveBeenCalledWith('/changes/b/undo')
    await waitFor(() => expect(within(item('Change b')).getByText('Undone')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /^Change b/ })).toHaveFocus()
    expect(toast).toHaveBeenCalledWith('Undone', 'info', { duration: undefined })
  })

  it('names what was left, in a message that stays', async () => {
    mockApi.post.mockResolvedValue({ restored: 1, left: [{ transaction_id: 't2', name: 'Uber', why: 'edited since' }] })
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Undo: Change b, 12:00' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'Undone. Left as it is, edited since: Uber.', 'info', { duration: 0 }))
  })

  it('a refused undo stays in the list with the reason, and its Undo stays', async () => {
    const reason = 'October 2026 is closed. Reopen it to undo this.'
    mockApi.post.mockRejectedValue(Object.assign(new Error(reason), { status: 409 }))
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Undo: Change b, 12:00' }))
    expect(await within(item('Change b')).findByRole('alert')).toHaveTextContent(reason)
    expect(within(item('Change b')).getByRole('button', { name: 'Undo: Change b, 12:00' })).toBeEnabled()
  })

  it('an undo asked for from a message marks its row too', async () => {
    show()
    await screen.findByText('Change b')
    act(() => announceUndone({ ids: ['b'], transactions: [] }))
    expect(within(item('Change b')).getByText('Undone')).toBeInTheDocument()
  })

  it('says so when it is too late to undo', async () => {
    list = [change('old', { can_undo: false })]
    show()
    expect(await screen.findByText(/can no longer be undone/)).toBeInTheDocument()
  })
})
