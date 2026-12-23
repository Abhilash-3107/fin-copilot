import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
const toast = vi.fn()
vi.mock('../contexts/ToastContext.jsx', () => ({
  ToastProvider: ({ children }) => children,
  useToast: () => toast,
}))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import UserRules from './UserRules.jsx'

const TREE = [
  { id: 'food', name: 'Food & Dining', parent_id: null },
  { id: 'groc', name: 'Groceries', parent_id: 'food' },
]
const RULE = {
  id: 'r1', pattern: 'zepto', category: 'Food & Dining', subcategory: 'Groceries', merchant: null, enabled: true,
}
const PREVIEW = {
  matches: 3, relabel: 1, unlabeled: 1, unchanged: 0, protected: 1,
  sample: [{ id: 't1', txn_date: '2026-10-01', amount: 420, debit_credit: 'debit', raw_description: 'UPI/ZEPTO/1', category: 'Shopping' }],
}

function renderRules() {
  return render(<PrivacyProvider><UserRules /></PrivacyProvider>)
}

async function fillDraft() {
  fireEvent.change(screen.getByLabelText(/When the transaction mentions/), { target: { value: 'zepto' } })
  // CategoryPicker loads the taxonomy asynchronously; pick once it's there.
  await screen.findByRole('option', { name: 'Food & Dining' })
  fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'Food & Dining' } })
}

describe('UserRules', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    let added = 0
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : []))
    mockApi.post.mockImplementation(path => {
      if (path === '/rules/preview') return Promise.resolve(PREVIEW)
      if (path === '/rules') return Promise.resolve({ ...RULE, id: `r${++added}` })
      return Promise.resolve({ relabeled: 1, labeled: 1, protected: 1, unchanged: 0 })
    })
  })

  it('previews what a rule would change before saving', async () => {
    renderRules()
    await fillDraft()
    await waitFor(() => expect(screen.getByText(/Matches 3 transactions/)).toBeInTheDocument())
    expect(screen.getByText(/1 you categorised yourself \(kept\)/)).toBeInTheDocument()
    expect(screen.getByText('UPI/ZEPTO/1')).toBeInTheDocument()
    expect(mockApi.post).not.toHaveBeenCalledWith('/rules', expect.anything())
  })

  it('adds the rule, and applies it to existing matches only when asked', async () => {
    renderRules()
    await fillDraft()
    await waitFor(() => expect(screen.getByText(/Also categorise the 2 existing matches now/)).toBeInTheDocument())
    fireEvent.click(screen.getByText('Add rule'))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/rules', expect.objectContaining({ pattern: 'zepto' })))
    expect(mockApi.post).not.toHaveBeenCalledWith('/rules/r1/apply')
    expect(await screen.findByText('"zepto"')).toBeInTheDocument()

    // The server gives the second rule an id of its own (a repeated id is a React key clash).
    mockApi.post.mockImplementation(path => (
      path === '/rules' ? Promise.resolve({ ...RULE, id: 'r2' })
        : path === '/rules/preview' ? Promise.resolve(PREVIEW)
          : Promise.resolve({ relabeled: 1, labeled: 1, protected: 1, unchanged: 0 })
    ))
    await fillDraft()
    await screen.findByRole('checkbox')
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByText('Add rule'))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/rules/r2/apply'))
  })

  it('pauses and removes a rule', async () => {
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : [RULE]))
    mockApi.patch.mockResolvedValue({ ...RULE, enabled: false })
    mockApi.delete.mockResolvedValue(null)
    renderRules()
    fireEvent.click(await screen.findByRole('switch', { name: 'Use rule "zepto"' }))
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/rules/r1', { enabled: false }))
    fireEvent.click(screen.getByLabelText('Remove rule "zepto"'))
    await waitFor(() => expect(screen.queryByText('"zepto"')).not.toBeInTheDocument())
  })

  it('names a rule\'s switch once, and says the state with the switch and a Paused pill, never by renaming it', async () => {
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : [{ ...RULE, enabled: false }]))
    renderRules()
    const toggle = await screen.findByRole('switch', { name: 'Use rule "zepto"' })
    expect(toggle).not.toBeChecked()
    expect(screen.getByText('Paused')).toBeInTheDocument()
    // The apply button names the rule too, since the list has one per row.
    expect(screen.getByRole('button', { name: 'Apply rule "zepto" to existing transactions' })).toBeDisabled()
  })

  it('keeps focus on the switch while a pause is in flight, and ignores a second press', async () => {
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : [RULE]))
    let finish
    mockApi.patch.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ ...RULE, enabled: false }) }))
    const user = userEvent.setup()
    renderRules()
    const toggle = await screen.findByRole('switch', { name: 'Use rule "zepto"' })
    toggle.focus()
    await user.keyboard(' ')
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledTimes(1))
    // In flight: still enabled, still focused, and saying it is busy.
    expect(toggle).toBeEnabled()
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAttribute('aria-busy', 'true')
    await user.keyboard(' ')
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
    finish()
    await waitFor(() => expect(toggle).not.toBeChecked())
    expect(toggle).toHaveFocus()
    expect(toggle).not.toHaveAttribute('aria-busy')
  })

  it('keeps the apply and remove buttons focusable while they work', async () => {
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : [RULE]))
    let finish
    mockApi.post.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ relabeled: 1, labeled: 0 }) }))
    const user = userEvent.setup()
    renderRules()
    const apply = await screen.findByRole('button', { name: 'Apply rule "zepto" to existing transactions' })
    apply.focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(1))
    expect(apply).toBeEnabled()
    expect(apply).toHaveFocus()
    expect(apply).toHaveAttribute('aria-busy', 'true')
    await user.keyboard('{Enter}')
    expect(mockApi.post).toHaveBeenCalledTimes(1)
    finish()
    await waitFor(() => expect(apply).not.toHaveAttribute('aria-busy'))
  })

  it('moves focus to the next rule after removing one, and to the form after removing the last', async () => {
    const two = [RULE, { ...RULE, id: 'r2', pattern: 'swiggy' }]
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : two))
    mockApi.delete.mockResolvedValue(null)
    const user = userEvent.setup()
    renderRules()
    const first = await screen.findByRole('button', { name: 'Remove rule "zepto"' })
    first.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('switch', { name: 'Use rule "swiggy"' })).toHaveFocus()
    expect(screen.queryByRole('switch', { name: 'Use rule "zepto"' })).not.toBeInTheDocument()

    screen.getByRole('button', { name: 'Remove rule "swiggy"' }).focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'Use rule "swiggy"' })).not.toBeInTheDocument())
    expect(screen.getByLabelText(/When the transaction mentions/)).toHaveFocus()
  })
})

describe('UserRules examples', () => {
  it('names no shop of one country', async () => {
    mockApi.get.mockResolvedValue([])
    renderRules()
    expect(await screen.findByLabelText(/When the transaction mentions/)).toHaveAttribute('placeholder', 'e.g. gym, landlord, pharmacy')
  })
})
