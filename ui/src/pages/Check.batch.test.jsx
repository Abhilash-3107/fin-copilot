import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, within, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('../contexts/ToastContext.jsx', () => ({ useToast: () => toast }))
vi.mock('../contexts/AnnotationJobContext.jsx', () => ({ useAnnotationJob: () => ({ job: null }) }))
vi.mock('../contexts/PrivacyContext.jsx', () => ({ usePrivacy: () => ({ hidden: false }) }))
vi.mock('../contexts/LedgerContext.jsx', () => ({ useLedger: () => ({ multiple: false }) }))

import ReviewQueue from './ReviewQueue.jsx'

let nextId = 0
const card = (payee, extra = {}) => {
  const id = `t${++nextId}`
  return {
    annotation_id: `a-${id}`, transaction_id: id, txn_date: '2026-10-03', amount: 100, debit_credit: 'debit',
    raw_description: `UPI/${payee}`, payee, category: 'Food', subcategory: null, tags: [], confidence: 0.7,
    group_key: `${payee}|debit`, payee_kind: 'business',
    suggestions: [{ category: 'Food', subcategory: null, reason: 'Matches one of the built-in payee patterns.' }], ...extra,
  }
}
// Six waiting, four payees: two fairly sure groups of two and one, a weak guess, a person, a bare one.
const sixAndMore = () => [
  card('BAKERY'), card('BAKERY', { amount: 40 }),
  card('FERRY', { category: 'Transport', suggestions: [] }),
  card('KIOSK', { confidence: 0.3 }),
  card('MOREAU', { payee_kind: 'person' }),
  card('MYSTERY', { annotation_id: null, category: null, confidence: null, suggestions: [] }),
]

let queue
let served
beforeEach(() => {
  vi.clearAllMocks()
  nextId = 0
  queue = sixAndMore()
  served = 0
  mockApi.get.mockImplementation(path => {
    const [where, month] = path.split('?month=')
    const listed = queue.filter(it => !month || it.txn_date.startsWith(month))
    if (where === '/annotations/review-queue') { served += 1; return Promise.resolve(listed) }
    if (where === '/annotations/review-queue/counts') {
      const months = {}
      for (const it of queue) months[it.txn_date.slice(0, 7)] = (months[it.txn_date.slice(0, 7)] ?? 0) + 1
      return Promise.resolve({ unsorted: 0, guesses: listed.length, set_aside: 0, months })
    }
    if (path === '/transactions?limit=1') return Promise.resolve([{ id: 't' }])
    if (path === '/categories') return Promise.resolve([{ id: 1, name: 'Food', parent_id: null }])
    if (path === '/config') return Promise.resolve({ ai_active: false })
    return Promise.resolve([])
  })
  mockApi.post.mockResolvedValue({ updated: 0, reevaluated: [], reevaluation_failed: false, change_id: 'u1' })
})

async function renderCheck(at = '/check') {
  render(<MemoryRouter initialEntries={[at]}><ReviewQueue /></MemoryRouter>)
  await screen.findByRole('heading', { level: 1, name: /to check/ })
  await act(async () => {})
}
const row = name => screen.getByRole('listitem', { name })

describe('Check with more than five waiting', () => {
  it.each([['SHOP', true], [null, false]])('promises to remember only after answering a payee it can (key %s)', async (key, promised) => {
    queue = sixAndMore().map(item => ({ ...item, counterparty_key: key }))
    await renderCheck()
    const promise = () => screen.queryByText(/Payees you answer here are remembered/)
    expect(promise()).toBeNull()
    queue = queue.slice(2)
    await act(async () => { fireEvent.click(within(row('BAKERY')).getByRole('button', { name: 'Yes' })) })
    expect(Boolean(promise())).toBe(promised)
    expect(screen.getByText(/You can stop at any time\./)).toBeInTheDocument()
  })

  it('groups by payee, with the number, the total and the reason', async () => {
    await renderCheck()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('6 transactions to check')
    expect(row('BAKERY')).toHaveTextContent('2 transactions, ₹140.00')
    expect(within(row('BAKERY')).getByText('Matches one of the built-in payee patterns.')).toBeInTheDocument()
    expect(row('BAKERY')).toHaveTextContent('Food?')
    expect(screen.queryByRole('group', { name: /Payment to/ })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Finish later' })).toHaveAttribute('href', '/month')
  })

  it('confirms every fairly sure one in one request, and leaves the rest', async () => {
    await renderCheck()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm 3' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(1))
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/confirm-guesses', {
      items: ['t1', 't2', 't3'].map((id, i) => ({ transaction_id: id, category: i < 2 ? 'Food' : 'Transport', subcategory: null })),
    })
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'BAKERY' })).not.toBeInTheDocument())
    expect(row('KIOSK')).toBeInTheDocument()
    expect(row('MOREAU')).toBeInTheDocument()
    expect(row('MYSTERY')).toBeInTheDocument()
    expect(toast.mock.calls.at(-1)[0]).toBe('Confirmed 3 transactions')
  })

  it('lists every payment the button confirms, and only holds back the ones that need a look', async () => {
    queue = [
      ...Array.from({ length: 12 }, (_, i) => card(`SURE${i}`)),
      ...Array.from({ length: 10 }, (_, i) => card(`WEAK${i}`, { confidence: 0.3 })),
    ]
    await renderCheck()
    expect(screen.getByRole('button', { name: 'Confirm 12' })).toBeInTheDocument()
    expect(screen.getAllByRole('listitem', { name: /^SURE/ })).toHaveLength(12)
    expect(screen.getAllByRole('listitem', { name: /^WEAK/ })).toHaveLength(8)
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 more' }))
    expect(screen.getAllByRole('listitem', { name: /^WEAK/ })).toHaveLength(10)
  })

  it('says the subcategory Yes would save', async () => {
    queue = [card('DINER', { subcategory: 'Restaurants' }), ...sixAndMore()]
    await renderCheck()
    expect(row('DINER')).toHaveTextContent('Food › Restaurants?')
  })

  it.each([
    ['another name', 'ETERNAL LIMITE', {}, true],
    ['the same name, longer', 'ZOMATO LTD', {}, false],
    ['a name the person chose', 'ETERNAL LIMITE', { payee_name: 'Zomato' }, false],
  ])("gives the bank's name for a payee: %s", async (_case, printed, extra, said) => {
    queue = [card('Zomato', { printed, ...extra }), ...sixAndMore()]
    await renderCheck()
    expect(Boolean(within(row('Zomato')).queryByText(`${printed} on your statement`))).toBe(said)
  })

  it('shows it is working while a large answer is saved', async () => {
    mockApi.post.mockReturnValue(new Promise(() => {}))
    await renderCheck()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm 3' }))
    expect(await screen.findByRole('button', { name: /Confirming 3/ })).toHaveAttribute('aria-busy', 'true')
  })

  it('says how many other transactions were decided again, and that one Undo takes it all back', async () => {
    mockApi.post.mockResolvedValue({
      updated: 2, reevaluated: [{ transaction_id: 't4', resolved: true }], reevaluation_failed: false, change_id: 'u1',
    })
    await renderCheck()
    fireEvent.click(within(row('BAKERY')).getByRole('button', { name: 'Yes' }))
    await waitFor(() => expect(toast).toHaveBeenCalled())
    expect(toast.mock.calls.at(-1)[0]).toBe('Confirmed 2 transactions. 1 other transaction was decided again.')
    mockApi.post.mockResolvedValue({})
    await act(async () => { toast.mock.calls.at(-1)[2].action.onClick() })
    expect(mockApi.post).toHaveBeenLastCalledWith('/changes/u1/undo')
  })

  it('says in the server\'s words why it will not undo', async () => {
    await renderCheck()
    fireEvent.click(within(row('BAKERY')).getByRole('button', { name: 'Yes' }))
    await waitFor(() => expect(toast).toHaveBeenCalled())
    const refusal = 'What this changed has been edited since, so there is nothing to undo.'
    mockApi.post.mockRejectedValue(Object.assign(new Error(refusal), { status: 409 }))
    await act(async () => { toast.mock.calls.at(-1)[2].action.onClick() })
    await waitFor(() => expect(toast.mock.calls.at(-1)).toEqual([refusal, 'error', { duration: 0 }]))
  })

  it('names what stayed when only some of an answer went back', async () => {
    await renderCheck()
    fireEvent.click(within(row('BAKERY')).getByRole('button', { name: 'Yes' }))
    await waitFor(() => expect(toast).toHaveBeenCalled())
    mockApi.post.mockResolvedValue({ restored: 1, left: [{ transaction_id: 't1', name: 'BAKERY', why: 'edited since' }] })
    await act(async () => { toast.mock.calls.at(-1)[2].action.onClick() })
    await waitFor(() => expect(toast.mock.calls.at(-1)).toEqual(
      ['Undone. Left as it is, edited since: BAKERY.', 'info', { duration: 0 }]))
  })

  it('reads the list again when a guess changed before it was confirmed', async () => {
    mockApi.post.mockRejectedValue(Object.assign(new Error('Some of these guesses have changed since they were shown. Nothing was confirmed.'), { status: 409 }))
    await renderCheck()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm 3' }))
    await waitFor(() => expect(served).toBe(2))
    expect(toast.mock.calls.at(-1)[0]).toMatch(/Nothing was confirmed/)
  })

  it('opens one payee as a card with Change, and comes back', async () => {
    await renderCheck()
    fireEvent.click(within(row('KIOSK')).getByRole('button', { name: 'Change' }))
    expect(screen.getByRole('group', { name: 'Payment to KIOSK' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Back to the list' }))
    expect(row('KIOSK')).toBeInTheDocument()
  })

  it('offers Choose, not Yes, where there is no guess to agree with', async () => {
    await renderCheck()
    expect(within(row('MYSTERY')).queryByRole('button', { name: 'Yes' })).not.toBeInTheDocument()
    expect(within(row('MYSTERY')).getByRole('button', { name: 'Choose' })).toBeInTheDocument()
  })

  it('never merges two categories of one payee into one answer', async () => {
    queue = [...sixAndMore(), card('BAKERY', { category: 'Transport', suggestions: [] })]
    await renderCheck()
    const rows = screen.getAllByRole('listitem', { name: 'BAKERY' })
    expect(rows.map(r => r.textContent)).toEqual([expect.stringContaining('Food?'), expect.stringContaining('Transport?')])
  })

  it('stays a list once opened, even when five or fewer are left', async () => {
    await renderCheck()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm 3' }))
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'BAKERY' })).not.toBeInTheDocument())
    expect(screen.getAllByRole('listitem', { name: /KIOSK|MOREAU|MYSTERY/ })).toHaveLength(3)
    expect(screen.queryByRole('group', { name: /Payment to/ })).not.toBeInTheDocument()
  })

  it.each([['shown', 0], ['beyond the first eight', 9]])('puts the keyboard on the payee an undo brought back, %s', async (_name, before) => {
    const earlier = Array.from({ length: before }, (_, i) => card(`SHOP${i}`, { category: null, suggestions: [] }))
    const back = card('ZEBRA', { category: null, suggestions: [] })
    queue = [...earlier, ...sixAndMore()]
    queue.splice(before, 0, back)
    const all = queue
    await renderCheck()
    queue = all.filter(it => it !== back)
    if (before) fireEvent.click(screen.getByRole('button', { name: /^Show \d+ more/ }))
    await act(async () => { fireEvent.keyDown(within(row('ZEBRA')).getByRole('button', { name: 'Choose' }), { key: 's' }) })
    queue = all
    await act(async () => { fireEvent.keyDown(window, { key: 'z' }) })
    await waitFor(() => expect(within(row('ZEBRA')).getByRole('button', { name: 'Choose' })).toHaveFocus())
  })

  it('leaves the answer keys alone while the list is showing', async () => {
    await renderCheck()
    fireEvent.keyDown(window, { key: 'Enter' })
    fireEvent.keyDown(window, { key: 's' })
    expect(mockApi.post).not.toHaveBeenCalled()
  })
})

describe('Check on one month', () => {
  const twoMonths = () => [
    ...sixAndMore(),
    ...Array.from({ length: 6 }, (_, i) => card(`JULY${i}`, { txn_date: '2026-07-04' })),
  ]
  const choice = () => screen.getByRole('combobox', { name: 'Month to check' })

  it('lists, counts and confirms that month alone', async () => {
    queue = twoMonths()
    await renderCheck('/check?month=2026-07')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('6 transactions to check')
    expect(choice()).toHaveValue('2026-07')
    expect(within(choice()).getAllByRole('option').map(o => o.textContent)).toEqual(['All months (12)', expect.stringMatching(/^October.* \(6\)$/), expect.stringMatching(/^July.* \(6\)$/)])
    expect(screen.queryByRole('listitem', { name: 'BAKERY' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm 6' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(1))
    expect(mockApi.post.mock.calls[0][1].items.map(it => it.transaction_id)).toEqual(queue.slice(6).map(it => it.transaction_id))
    expect(screen.getByRole('link', { name: 'Finish later' })).toHaveAttribute('href', '/month/2026-07')
  })

  it('goes from every month to one, and the keyboard stays on the choice', async () => {
    queue = twoMonths()
    await renderCheck()
    expect(choice()).toHaveValue('')
    await act(async () => { fireEvent.change(choice(), { target: { value: '2026-07' } }) })
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'BAKERY' })).not.toBeInTheDocument())
    expect(row('JULY0')).toBeInTheDocument()
    expect(choice()).toHaveFocus()
  })

  it('offers no choice when one month is all there is', async () => {
    await renderCheck()
    expect(screen.queryByRole('combobox', { name: 'Month to check' })).not.toBeInTheDocument()
  })

  it('says a month has nothing left, and leads to the others', async () => {
    queue = sixAndMore()
    render(<MemoryRouter initialEntries={['/check?month=2026-07']}><ReviewQueue /></MemoryRouter>)
    expect(await screen.findByRole('heading', { name: 'Nothing to check in July' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Check the other months' })).toHaveAttribute('href', '/check')
  })
})

describe('Check with five or fewer', () => {
  it('shows one at a time', async () => {
    queue = sixAndMore().slice(0, 5)
    await renderCheck()
    expect(screen.getByRole('group', { name: 'Payment to BAKERY' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Confirm \d/ })).not.toBeInTheDocument()
  })
})
