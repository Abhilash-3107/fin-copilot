import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { ToastProvider } from '../contexts/ToastContext.jsx'
import ReviewPolicies from './ReviewPolicies.jsx'

const POLICY = { id: 'p1', max_amount: 500, category: 'Transport', subcategory: null, enabled: true }
const POLICY_2 = { id: 'p2', max_amount: 200, category: 'Food & Dining', subcategory: null, enabled: true }

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  mockApi.get.mockImplementation(path => Promise.resolve(path === '/policies' ? [POLICY] : []))
  mockApi.patch.mockResolvedValue({ ...POLICY, max_amount: 700, resolved: 0 })
})

describe('policy limits and privacy mode', () => {
  // A limit is a rule setting, not a money figure: it stays readable with
  // amounts hidden, in the field and in the toast that confirms it.
  it('keeps the limit visible in the field and in its toast while amounts are hidden', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    render(<PrivacyProvider><ToastProvider><ReviewPolicies /></ToastProvider></PrivacyProvider>)

    const limit = await screen.findByLabelText('Amount limit for Transport')
    expect(limit).toHaveValue(500)
    fireEvent.change(limit, { target: { value: '700' } })
    fireEvent.blur(limit)

    expect(await screen.findByText('Limit set to ₹700.')).toBeInTheDocument()
  })
})

describe('policy rows', () => {
  function renderPolicies(list = [POLICY, POLICY_2]) {
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/policies' ? list : []))
    return render(<PrivacyProvider><ToastProvider><ReviewPolicies /></ToastProvider></PrivacyProvider>)
  }

  it('names every row control after its policy, so no two rows share a name', async () => {
    renderPolicies()
    expect(await screen.findByRole('switch', { name: 'Use the rule for small payments to people: Transport' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Use the rule for small payments to people: Food & Dining' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove the rule for small payments to people: Transport' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove the rule for small payments to people: Food & Dining' })).toBeInTheDocument()
    expect(screen.getByLabelText('Amount limit for Transport')).toHaveValue(500)
    expect(screen.getByLabelText('Amount limit for Food & Dining')).toHaveValue(200)
  })

  it('keeps focus on the switch while a pause is in flight, and moves it on after a removal', async () => {
    let finish
    mockApi.patch.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ ...POLICY, enabled: false }) }))
    mockApi.delete.mockResolvedValue({ returned_to_review: 0 })
    const user = userEvent.setup()
    renderPolicies()
    const toggle = await screen.findByRole('switch', { name: 'Use the rule for small payments to people: Transport' })
    toggle.focus()
    await user.keyboard(' ')
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledTimes(1))
    expect(toggle).toBeEnabled()
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAttribute('aria-busy', 'true')
    finish()
    await waitFor(() => expect(toggle).not.toBeChecked())

    screen.getByRole('button', { name: 'Remove the rule for small payments to people: Transport' }).focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('switch', { name: 'Use the rule for small payments to people: Food & Dining' })).toHaveFocus()
  })
})

describe('policy wording', () => {
  it('names no country\'s payment system', async () => {
    const { container } = render(<PrivacyProvider><ToastProvider><ReviewPolicies /></ToastProvider></PrivacyProvider>)
    await screen.findByRole('switch', { name: 'Use the rule for small payments to people: Transport' })
    expect(container).toHaveTextContent('Small payments to people')
    expect(container).not.toHaveTextContent(/UPI|autos/)
  })
})
