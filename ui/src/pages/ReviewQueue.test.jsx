import { useLayoutEffect } from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, act, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from '../test/router.jsx'
import { Routes, Route, useLocation } from 'react-router-dom'

// Mock the API layer so the queue is hermetic (no backend, no fetch).
const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {},
}))

// The real provider schedules a setTimeout to auto-dismiss, which fires after
// the test ends and trips React's act() warning, so toasts are a spy here. The
// provider itself (one slot, an action) is tested in ToastContext.test.jsx.
const { toastSpy } = vi.hoisted(() => ({ toastSpy: vi.fn() }))
vi.mock('../contexts/ToastContext.jsx', () => ({
  ToastProvider: ({ children }) => children,
  useToast: () => toastSpy,
}))

// The page reads the single job slot for the "haven't been sorted yet" line.
const { jobCtx } = vi.hoisted(() => ({ jobCtx: { job: null, startAnnotation: null } }))
vi.mock('../contexts/AnnotationJobContext.jsx', () => ({
  useAnnotationJob: () => jobCtx,
}))

// SortCard is the real one, plus a hook for the one moment a test cannot reach
// from outside: the commit that shows a new card, before the page's effects run.
const { cardCommit } = vi.hoisted(() => ({ cardCommit: { run: null } }))
vi.mock('../components/SortCard.jsx', async () => {
  const { default: Real } = await vi.importActual('../components/SortCard.jsx')
  return {
    default: function ProbedSortCard(props) {
      const { item } = props
      useLayoutEffect(() => { cardCommit.run?.(item) }, [item?.transaction_id]) // eslint-disable-line react-hooks/exhaustive-deps
      return <Real {...props} />
    },
  }
})

import { ToastProvider } from '../contexts/ToastContext.jsx'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import ReviewQueue from './ReviewQueue.jsx'
import ShortcutSheet from '../components/ShortcutSheet.jsx'
import { TEACH_ME_KEYS } from '../lib/shortcuts.js'

const CATEGORIES = [
  { id: 1, name: 'Food', parent_id: null },
  { id: 2, name: 'Transport', parent_id: null },
  { id: 3, name: 'Groceries', parent_id: 1 },
  { id: 4, name: 'Uncategorized', parent_id: null },
]

const undoOf = id => [`/changes/${id}/undo`]

function makeCard(overrides = {}) {
  return {
    annotation_id: 10,
    transaction_id: 100,
    txn_date: '2026-01-01',
    amount: 250,
    debit_credit: 'debit',
    raw_description: 'SWIGGY ORDER 8842',
    category: 'Food',
    subcategory: '',
    merchant: 'Swiggy',
    tags: [],
    confidence: 0.5,
    source: 'llm',
    group_key: `P${overrides.transaction_id ?? 100}|debit`,
    group_size: 1,
    payee: 'SWIGGY',
    payee_kind: 'business',
    note: null,
    suggestions: [{ category: 'Food', subcategory: null, reason: 'Best match for this kind of transaction' }],
    ...overrides,
  }
}

const uber = (extra = {}) => makeCard({
  annotation_id: 11, transaction_id: 101, raw_description: 'UBER TRIP', payee: 'UBER', ...extra,
})

const bare = (id, payee, extra = {}) => makeCard({
  annotation_id: null, transaction_id: id, raw_description: `${payee} TRIP`, payee, category: null, subcategory: null,
  merchant: null, confidence: 0, source: null, suggestions: [], ...extra,
})

// Route api.get by path; the queue fetches review-queue, categories and config on mount.
// `queue` may be a function of the fetch number to script each response.
let snoozed = 0
let snoozedUnsorted = null // null: every set-aside payment has no real category
let waiting = null // null: derive from the served list
let aiActive = true
let anyTransactions = true
let learnedRules = () => []
// By default the server serves `queue` once, then an empty list: whatever the
// test answers has left it by the time the page asks again.
function stubGet(queue) {
  let served = 0
  let ruleFetches = 0
  mockApi.get.mockImplementation(path => {
    if (path === '/annotations/review-queue') {
      if (typeof queue === 'function') return Promise.resolve(queue(served++))
      return Promise.resolve(served++ === 0 ? queue : [])
    }
    if (path === '/annotations/review-queue/counts') {
      return Promise.resolve({
        unsorted: waiting ?? 0, guesses: 0, set_aside: snoozed, set_aside_unsorted: snoozedUnsorted ?? snoozed,
      })
    }
    if (path === '/transactions?limit=1') return Promise.resolve(anyTransactions ? [{ id: 't' }] : [])
    if (path === '/categories') return Promise.resolve(CATEGORIES)
    if (path === '/config') return Promise.resolve({ dev_mode: false, confidence_threshold: 0.85, ai_active: aiActive })
    if (path.endsWith('/similar')) return Promise.resolve([]) // no propagation candidates
    if (path === '/policies') return Promise.resolve([])
    if (path === '/annotations/learned-rules') return Promise.resolve(learnedRules(ruleFetches++))
    return Promise.resolve(null)
  })
}

// Render and wait until the mount fetches have settled, so no stray setState
// lands during teardown.
async function renderQueue(first = 'SWIGGY') {
  renderPage()
  await screen.findByRole('heading', { name: first })
  await act(async () => {}) // flush the remaining categories/config promises
}

// This month, as far as Check is concerned: where the last answer leads, and what it is told.
function MonthProbe() {
  return <p data-testid="month">{JSON.stringify(useLocation().state?.checked ?? null)}</p>
}
const backOnTheMonth = async () => JSON.parse((await screen.findByTestId('month')).textContent)
// The other suggestions, every category and the tags, behind Change.
const openChoices = () => {
  const change = screen.queryByRole('button', { name: 'Change' })
  if (change) fireEvent.click(change)
}

function renderPage() {
  render(
    <MemoryRouter>
      <PrivacyProvider>
        <ToastProvider>
          <Routes>
            <Route path="/month" element={<MonthProbe />} />
            <Route path="*" element={<ReviewQueue />} />
          </Routes>
          <ShortcutSheet />
        </ToastProvider>
      </PrivacyProvider>
    </MemoryRouter>
  )
}

const expectProgress = (done, of) => {
  const bar = screen.getByRole('progressbar', { name: 'Check progress' })
  expect(bar).toHaveAttribute('aria-valuenow', String(done))
  expect(bar).toHaveAttribute('aria-valuemax', String(of))
}
const heading = name => screen.findByRole('heading', { name })
const key = (k, options = {}) => fireEvent.keyDown(window, { key: k, ...options })
const lastToast = () => toastSpy.mock.calls.at(-1)

beforeEach(() => {
  vi.clearAllMocks()
  snoozed = 0
  snoozedUnsorted = null
  waiting = null
  aiActive = true
  anyTransactions = true
  learnedRules = () => []
  cardCommit.run = null
  jobCtx.job = null
  jobCtx.startAnnotation = vi.fn()
  mockApi.post.mockResolvedValue({ reevaluated: [] })
  mockApi.patch.mockResolvedValue({ reevaluated: [] })
})

describe('the sort card', () => {
  it('shows one progress indicator: a thin bar on the card, and the title says how many', async () => {
    stubGet([makeCard(), uber()])
    await renderQueue()
    expect(screen.queryByText('Progress')).not.toBeInTheDocument()
    expect(screen.queryByText(/confirmed/)).not.toBeInTheDocument()
    expect(screen.getAllByRole('progressbar')).toHaveLength(1)
    const bar = screen.getByRole('progressbar', { name: 'Check progress' })
    expect(bar).toHaveAttribute('aria-valuemax', '2')
    expect(screen.getByRole('group', { name: /Payment to SWIGGY/ })).toContainElement(bar)
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('2 transactions to check')
    expect(screen.getByRole('list', { name: 'Steps' })).toHaveTextContent('2 left')
    expect(screen.getByText('1 of 2')).toBeInTheDocument()
  })

  it('offers yes, change and later, and Undo only once there is something to take back', async () => {
    mockApi.post.mockResolvedValue({ reevaluated: [], change_id: 'tok' })
    stubGet(() => [makeCard(), uber()])
    await renderQueue()
    expect(screen.getByRole('button', { name: 'Yes, Food' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Change' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Later' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
    key('Enter')
    await heading('UBER')
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument()
  })



  it('leads with the payee and the note the user typed, with the printed line under them', async () => {
    stubGet([makeCard({ note: 'Dinner with Asha' })])
    await renderQueue()
    expect(screen.getByRole('heading', { name: 'SWIGGY' })).toBeInTheDocument()
    expect(screen.getByText('Dinner with Asha')).toBeInTheDocument()
    expect(screen.getByText(/Your note:/)).toBeInTheDocument()
    expect(screen.getByText('On your statement: SWIGGY ORDER 8842')).toBeInTheDocument()
  })

  it('leads with the printed line when no payee could be read from it', async () => {
    stubGet([makeCard({ payee: null, raw_description: 'NEFT-IN/PAYROLL/ACME', note: null })])
    await renderQueue('NEFT-IN/PAYROLL/ACME')
    expect(screen.queryByText(/On your statement/)).not.toBeInTheDocument()
  })

  it('shows no note line when the payment has none', async () => {
    stubGet([makeCard()])
    await renderQueue()
    expect(screen.queryByText(/Your note:/)).not.toBeInTheDocument()
  })

  it('shows our suggestion with its reason, and every suggestion with its number behind Change', async () => {
    stubGet([makeCard({ suggestions: [
      { category: 'Transport', subcategory: null, reason: 'You chose this 8 times for SWIGGY' },
      { category: 'Food', subcategory: null, reason: 'Best match for this kind of transaction' },
    ] })])
    await renderQueue()
    expect(screen.getByText('Is this right?')).toBeInTheDocument()
    expect(screen.getByText('Our suggestion').parentElement).toHaveTextContent('FoodBest match for this kind of transaction')
    expect(screen.queryByRole('button', { name: /You chose this 8 times/ })).not.toBeInTheDocument()
    openChoices()
    const first = screen.getByRole('button', { name: /You chose this 8 times for SWIGGY/ })
    expect(first).toHaveTextContent('1')
    expect(first).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: /Best match for this kind of transaction/ })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByText('Our suggestion')).toBeInTheDocument()
  })

  it('shows the why of a suggestion in plain words with dev mode off, and no trace panel', async () => {
    stubGet([makeCard({ suggestions: [
      { category: 'Food', subcategory: null, reason: 'Best match for this kind of transaction', why: 'A food delivery order.' },
    ] })])
    await renderQueue()
    expect(screen.getByText('Our suggestion').parentElement).toHaveTextContent('Why: A food delivery order.')
    expect(screen.queryByText(/Reasoning trace|Why this label/i)).not.toBeInTheDocument()
  })

  it('has no confidence bar, no category chips and no "Uncategorized" choice', async () => {
    stubGet([makeCard()])
    await renderQueue()
    expect(screen.queryByText('Confidence')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Transport' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Uncategorized' })).not.toBeInTheDocument()
  })

  it('says there is no suggestion when the backend has none', async () => {
    stubGet([bare(100, 'CHAI WALA')])
    await renderQueue('CHAI WALA')
    expect(screen.getByText('Which category is it?')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Choose a category' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /category/ })).toBeNull()
    expect(screen.queryByText('pending')).not.toBeInTheDocument()
  })
})

describe('ReviewQueue keyboard shortcuts', () => {
  it('confirms a clean card on Enter (no edits) via the confirm endpoint', async () => {
    stubGet([makeCard()])
    await renderQueue()

    expect(screen.getByRole('button', { name: /^Yes, / })).toBeInTheDocument()
    key('Enter')

    await backOnTheMonth()
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/10/confirm', { category: 'Food' })
    expect(mockApi.patch).not.toHaveBeenCalled()
  })

  it('no longer confirms on "c", and a letter does not open the category filter', async () => {
    stubGet([makeCard()])
    await renderQueue()
    key('c')
    await act(async () => {})
    expect(mockApi.post).not.toHaveBeenCalled()
    expect(screen.queryByRole('combobox', { name: 'Another category' })).not.toBeInTheDocument()
  })

  it('1, 2 and 3 choose a suggestion, and Enter then saves that one', async () => {
    stubGet([makeCard({ suggestions: [
      { category: 'Food', subcategory: null, reason: 'Best match for this kind of transaction' },
      { category: 'Transport', subcategory: null, reason: 'You chose this once for SWIGGY' },
      { category: 'Food', subcategory: 'Groceries', reason: 'Similar to BIGBASKET, which you sorted this way' },
    ] })])
    await renderQueue()

    key('2')
    expect(screen.getByRole('button', { name: /You chose this once/ })).toHaveAttribute('aria-pressed', 'true')
    expect(mockApi.post).not.toHaveBeenCalled() // choosing is not answering

    key('Enter')
    await backOnTheMonth()
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/bulk-label', {
      transaction_ids: [100],
      label: { category: 'Transport', subcategory: null, tags: [] },
    })
    // A correction is not a confirm: the stale confirm endpoint is never used.
    expect(mockApi.post).not.toHaveBeenCalledWith('/annotations/10/confirm', expect.anything())
  })

  it('choosing the guess again and pressing Enter is still a confirm', async () => {
    stubGet([makeCard({ suggestions: [
      { category: 'Transport', subcategory: null, reason: 'You chose this once for SWIGGY' },
      { category: 'Food', subcategory: null, reason: 'Best match for this kind of transaction' },
    ] })])
    await renderQueue()
    key('1')
    key('2')
    key('Enter')
    await backOnTheMonth()
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/10/confirm', { category: 'Food' })
  })

  it('ignores a number with no suggestion behind it', async () => {
    stubGet([makeCard()])
    await renderQueue()
    key('3')
    openChoices()
    expect(screen.getByRole('button', { name: /Best match for this kind of transaction/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('"/" moves the keyboard to the category filter without typing a slash', async () => {
    stubGet([makeCard()])
    await renderQueue()
    key('/')
    const box = screen.getByRole('combobox', { name: 'Another category' })
    expect(box).toHaveFocus()
    expect(box).toHaveValue('')
  })

  it('after "/" every letter is text: a name starting with S, Z or A skips, undoes and unticks nothing', async () => {
    const user = userEvent.setup()
    const member = (id, extra = {}) => makeCard({
      annotation_id: id, transaction_id: 100 + id, group_key: 'OBEROI|debit', group_size: 2, payee: 'OBEROI', ...extra,
    })
    stubGet([member(10), member(11)])
    await renderQueue('OBEROI')
    await user.keyboard('/saz')
    expect(screen.getByRole('combobox', { name: 'Another category' })).toHaveValue('saz')
    expect(screen.getByRole('checkbox')).toBeChecked() // "a" did not untick the group
    expect(mockApi.post).not.toHaveBeenCalled() // "s" did not skip, "z" did not undo
    expect(screen.getByRole('heading', { name: 'OBEROI' })).toBeInTheDocument()
  })

  it('shortcuts do not fire with Shift held', async () => {
    const member = (id, extra = {}) => makeCard({
      annotation_id: id, transaction_id: 100 + id, group_key: 'OBEROI|debit', group_size: 2, payee: 'OBEROI', ...extra,
    })
    mockApi.post.mockResolvedValue({ reevaluated: [], change_id: 'tok-1' })
    stubGet([member(10), member(11), uber()])
    await renderQueue('OBEROI')
    key('S', { shiftKey: true })
    key('Z', { shiftKey: true })
    key('A', { shiftKey: true })
    key('1', { shiftKey: true })
    await act(async () => {})
    expect(mockApi.post).not.toHaveBeenCalled()
    expect(screen.getByRole('checkbox')).toBeChecked()
  })

  it('"/" still opens the filter on a layout where it needs Shift', async () => {
    stubGet([makeCard()])
    await renderQueue()
    key('/', { shiftKey: true })
    expect(screen.getByRole('combobox', { name: 'Another category' })).toHaveFocus()
  })

  it('finds any category by typing, picks it with arrows and Enter, then Enter answers', async () => {
    const user = userEvent.setup()
    stubGet([makeCard()])
    await renderQueue()

    await user.keyboard('/gro')
    expect(screen.getByRole('option', { name: 'Food > Groceries' })).toBeInTheDocument()
    await user.keyboard('{Enter}')
    // The pick is chosen, not yet answered, and the card has the keyboard again.
    expect(mockApi.post).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Your pick')).toHaveTextContent('Food > Groceries')
    expect(screen.getByRole('group', { name: 'Payment to SWIGGY' })).toHaveFocus()

    await user.keyboard('{Enter}')
    await backOnTheMonth()
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/bulk-label', {
      transaction_ids: [100],
      label: { category: 'Food', subcategory: 'Groceries', tags: [] },
    })
  })

  it('Escape closes the filter and gives the keyboard back to the card', async () => {
    const user = userEvent.setup()
    stubGet([makeCard()])
    await renderQueue()
    await user.keyboard('/gro{Escape}')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Payment to SWIGGY' })).toHaveFocus()
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('skips persistently via the snooze endpoint without saving anything', async () => {
    stubGet([makeCard(), uber()])
    await renderQueue()

    key('s')

    await heading('UBER')
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/review-queue/skip', { transaction_id: 100 })
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(mockApi.post).not.toHaveBeenCalledWith('/annotations/10/confirm', { category: 'Food' })
  })

  it('does not count a skipped payment as done', async () => {
    stubGet([makeCard(), uber()])
    await renderQueue()

    key('s')

    await heading('UBER')
    expect(screen.getByText('2 of 2')).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Steps' })).toHaveTextContent('1 left')
  })


  it('ignores a held key, so one press cannot skip a whole queue', async () => {
    stubGet([makeCard(), uber()])
    await renderQueue()
    key('s', { repeat: true })
    await act(async () => {})
    expect(screen.getByRole('heading', { name: 'SWIGGY' })).toBeInTheDocument()
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('ignores repeat keys while a confirm is in flight', async () => {
    stubGet([makeCard(), uber()])
    let finish
    mockApi.post.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    await renderQueue()

    // A quick double press, then skip and undo, all before the save returns.
    key('Enter')
    key('Enter')
    key('s')
    key('z')
    await act(async () => {}) // the answer is sent once the skip writes before it have settled
    await act(async () => finish({ reevaluated: [] }))

    // One request, and the queue moved exactly one card: nothing skipped unseen.
    await heading('UBER')
    expect(mockApi.post.mock.calls).toEqual([['/annotations/10/confirm', { category: 'Food' }]])
  })

  it('does not react to shortcuts while typing in an input', async () => {
    const user = userEvent.setup()
    stubGet([makeCard()])
    await renderQueue()
    openChoices()

    // Open the tags field and type into it; "s" and "z" here are text, not shortcuts.
    await user.click(screen.getByText(/Edit tags/))
    const tags = screen.getByPlaceholderText(/type and press enter/i)
    await user.click(tags)
    await user.keyboard('sz1')

    expect(mockApi.post).not.toHaveBeenCalled()
    expect(tags).toHaveValue('sz1')
  })

  it('has no merchant field: naming a payee is Rename, in the Transactions', async () => {
    const user = userEvent.setup()
    stubGet([makeCard()])
    await renderQueue()
    openChoices()
    expect(screen.queryByText(/merchant/i)).not.toBeInTheDocument()
    await user.click(screen.getByText(/Edit tags/))
    expect(screen.queryByLabelText('Merchant')).not.toBeInTheDocument()
  })

  it('a tags edit alone makes the card a save, not a confirm, and sends no merchant', async () => {
    const user = userEvent.setup()
    stubGet([makeCard()])
    await renderQueue()
    openChoices()
    await user.click(screen.getByText(/Edit tags/))
    await user.type(screen.getByPlaceholderText(/type and press enter/i), 'lunch{Enter}')
    await user.click(screen.getByRole('group', { name: 'Payment to SWIGGY' }))
    key('Enter')
    await backOnTheMonth()
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/bulk-label', {
      transaction_ids: [100],
      label: { category: 'Food', subcategory: null, tags: ['lunch'] },
    })
  })
})

describe('answering and undoing', () => {
  it('says what was sorted, in plain words, with an Undo that takes it back', async () => {
    mockApi.post.mockResolvedValue({ reevaluated: [], change_id: 'tok-1' })
    stubGet(n => (n === 0 ? [makeCard()] : n === 1 ? [] : [makeCard()]))
    await renderQueue()

    key('Enter')
    await backOnTheMonth()
    const [message, type, options] = lastToast()
    expect(message).toBe('Categorised as Food')
    expect(type).toBe('success')
    expect(options.action.label).toBe('Undo')

    mockApi.post.mockResolvedValue({ restored: [100] })
    await act(async () => options.action.onClick())
    expect(mockApi.post).toHaveBeenLastCalledWith(...undoOf('tok-1'))
  })

  it('Z undoes the last answer and the card comes back', async () => {
    mockApi.post.mockResolvedValue({ reevaluated: [], change_id: 'tok-1' })
    // The first load, then the reload after the undo.
    stubGet(() => [makeCard(), uber()])
    await renderQueue()

    key('Enter')
    await heading('UBER')
    mockApi.post.mockResolvedValue({ restored: [100] })
    key('z')

    expect(await heading('SWIGGY')).toBeInTheDocument()
    expect(mockApi.post).toHaveBeenLastCalledWith(...undoOf('tok-1'))
    // The progress forgets the undone answer.
    expectProgress(0, 2)
  })

  it('undoes a whole payee group in one go', async () => {
    const member = (id, extra = {}) => makeCard({
      annotation_id: id, transaction_id: 100 + id, group_key: 'OBEROI|debit', group_size: 2, payee: 'OBEROI', ...extra,
    })
    mockApi.post.mockResolvedValue({ updated: 2, reevaluated: [], change_id: 'tok-g' })
    stubGet(n => (n === 0 ? [member(10), member(11)] : n === 1 ? [] : [member(10), member(11)]))
    await renderQueue('OBEROI')

    key('Enter')
    await backOnTheMonth()
    expect(lastToast()[0]).toBe('Categorised as Food, and 1 more from OBEROI')
    mockApi.post.mockResolvedValue({ restored: [110, 111] })
    await act(async () => lastToast()[2].action.onClick())
    expect(mockApi.post).toHaveBeenLastCalledWith(...undoOf('tok-g'))
  })

  it('undoes a skip, and the card returns to the front', async () => {
    mockApi.post.mockResolvedValue({ snoozed: true, change_id: 'tok-s' })
    stubGet(n => (n === 0 ? [makeCard(), uber()] : [makeCard(), uber()]))
    await renderQueue()

    key('s')
    await heading('UBER')
    await act(async () => {})
    expect(lastToast()[0]).toBe('Set SWIGGY aside for later')
    expect(lastToast()[2].action.label).toBe('Undo')

    mockApi.post.mockResolvedValue({ restored: [100] })
    key('z')
    expect(await heading('SWIGGY')).toBeInTheDocument()
    expect(mockApi.post).toHaveBeenLastCalledWith(...undoOf('tok-s'))
  })

  it('Z straight after a skip waits for the skip to be written, then undoes it', async () => {
    let finishSkip
    mockApi.post.mockImplementation(path => (
      path === '/annotations/review-queue/skip'
        ? new Promise(resolve => { finishSkip = () => resolve({ snoozed: true, change_id: 'tok-s' }) })
        : Promise.resolve({ restored: [100] })
    ))
    stubGet(() => [makeCard(), uber()])
    await renderQueue()

    key('s')
    await heading('UBER')
    key('z')
    await act(async () => {})
    expect(mockApi.post).not.toHaveBeenCalledWith(...undoOf('tok-s')) // the skip is not written yet
    await act(async () => finishSkip())
    expect(mockApi.post).toHaveBeenCalledWith(...undoOf('tok-s'))
  })

  it('says so and does not bring the card back when the server refuses the undo', async () => {
    const { ApiError } = await import('../lib/api.js')
    mockApi.post.mockResolvedValue({ reevaluated: [], change_id: 'tok-1' })
    stubGet(n => (n === 0 ? [makeCard(), uber()] : [uber()]))
    await renderQueue()
    key('Enter')
    await heading('UBER')

    mockApi.post.mockRejectedValue(Object.assign(new ApiError('That answer can no longer be undone.'), { status: 409 }))
    key('z')
    await act(async () => {})
    expect(lastToast().slice(0, 2)).toEqual(['That answer can no longer be undone.', 'error'])
    expect(screen.getByRole('heading', { name: 'UBER' })).toBeInTheDocument()

    // The answer is final now: a second Z has nothing to undo.
    mockApi.post.mockClear()
    key('z')
    await act(async () => {})
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('an answer straight after a skip waits for the skip to be written', async () => {
    let finishSkip
    mockApi.post.mockImplementation(path => (
      path === '/annotations/review-queue/skip'
        ? new Promise(resolve => { finishSkip = () => resolve({ snoozed: true, change_id: 'tok-s' }) })
        : Promise.resolve({ reevaluated: [], change_id: 'tok-a' })
    ))
    stubGet(() => [makeCard(), uber(), makeCard({ transaction_id: 102, annotation_id: 12, payee: 'LAST' })])
    await renderQueue()

    key('s')
    await heading('UBER')
    key('Enter')
    await act(async () => {})
    expect(mockApi.post).not.toHaveBeenCalledWith('/annotations/11/confirm', expect.anything()) // the skip is not written yet
    await act(async () => finishSkip())
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/annotations/11/confirm', { category: 'Food' }))
  })

  it('does not say Undone when the list could not be reloaded afterwards', async () => {
    mockApi.post.mockResolvedValue({ reevaluated: [], change_id: 'tok-1' })
    let loads = 0
    stubGet(() => { loads += 1; return [makeCard(), uber()] })
    await renderQueue()
    key('Enter')
    await heading('UBER')

    mockApi.post.mockResolvedValue({ restored: [100] })
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/annotations/review-queue' ? Promise.reject(new Error('offline')) : base(path)
    ))
    key('z')
    await waitFor(() => expect(mockApi.post).toHaveBeenLastCalledWith(...undoOf('tok-1')))
    await act(async () => {})
    expect(loads).toBeGreaterThan(0)
    expect(toastSpy).not.toHaveBeenCalledWith('Undone', expect.anything())
    expect(lastToast()[0]).toBe("Undone. Couldn't reload the list. Finance Copilot isn't answering.")
    expect(lastToast()[1]).toBe('error')
  })

  it('Z with nothing to undo does nothing', async () => {
    stubGet([makeCard()])
    await renderQueue()
    key('z')
    await act(async () => {})
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('hands This month what was answered and how to take the last of it back', async () => {
    mockApi.post.mockResolvedValue({ reevaluated: [], change_id: 'tok-1' })
    stubGet(n => (n === 0 ? [makeCard()] : []))
    await renderQueue()
    key('Enter')
    expect(await backOnTheMonth()).toEqual({ count: 1, tokens: ['tok-1'], newRules: 0, remembered: false })
  })

  it('adds how many other payments the server sorted as a result', async () => {
    mockApi.post.mockResolvedValue({ change_id: 'tok-1', reevaluated: [
      { transaction_id: 101, category: 'Food', subcategory: null, merchant: null, confidence: 0.95, source: 'learned_rule', resolved: true },
      { transaction_id: 102, category: 'Food', subcategory: null, merchant: null, confidence: 0.95, source: 'learned_rule', resolved: true },
    ] })
    stubGet([makeCard(), uber(), uber({ annotation_id: 12, transaction_id: 102, payee: 'ZOMATO', raw_description: 'ZOMATO' }), makeCard({ transaction_id: 103, annotation_id: 13, payee: 'LAST' })])
    await renderQueue()
    key('Enter')
    await heading('LAST')
    expect(lastToast()[0]).toBe('Categorised as Food. 2 similar transactions were categorised too.')
  })
})

describe('undoing a correction and the similar payments it fixed', () => {
  async function correctAndApply() {
    const user = userEvent.setup()
    stubGet(() => [makeCard(), uber()])
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/annotations/10/similar'
        ? Promise.resolve([{
          transaction_id: 200, payee: 'SWIGGY BLR', txn_date: '2026-01-02', amount: 90, debit_credit: 'debit',
          category: 'Food', differs: true, similarity: 0.9,
        }])
        : base(path)
    ))
    mockApi.post.mockImplementation(path => Promise.resolve(
      path.endsWith('/apply-to-similar') ? { applied: 1, skipped: 0, change_id: 'tok-sim' }
        : path === '/annotations/bulk-label' ? { updated: 1, reevaluated: [], change_id: 'tok-ans' }
          : { restored: [] }
    ))
    await renderQueue()
    key('1')
    await user.keyboard('/trans')
    await user.keyboard('{Enter}')
    key('Enter')
    fireEvent.click(await screen.findByRole('button', { name: /Apply to 1 transaction/ }))
    await heading('UBER')
    await act(async () => {})
  }

  it('lists a similar payment without a similarity figure, which is for developer mode', async () => {
    const user = userEvent.setup()
    stubGet(() => [makeCard(), uber()])
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/annotations/10/similar'
        ? Promise.resolve([{
          transaction_id: 200, payee: 'SWIGGY BLR', txn_date: '2026-01-02', amount: 90, debit_credit: 'debit',
          category: 'Food', differs: true, similarity: 0.9,
        }])
        : base(path)
    ))
    mockApi.post.mockResolvedValue({ updated: 1, reevaluated: [], change_id: 'tok-ans' })
    await renderQueue()
    key('1')
    await user.keyboard('/trans')
    await user.keyboard('{Enter}')
    key('Enter')
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('currently Food')
    expect(dialog).not.toHaveTextContent('% similar')
    await act(async () => {})
  })

  it('Z takes back the similar payments first, then the answer, as one step', async () => {
    await correctAndApply()
    expect(lastToast()[2].action.label).toBe('Undo')
    mockApi.post.mockClear()
    key('z')
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(2))
    expect(mockApi.post.mock.calls).toEqual([undoOf('tok-sim'), undoOf('tok-ans')])
    await waitFor(() => expect(lastToast().slice(0, 2)).toEqual(['Undone', 'info']))
    // One step: a second Z has nothing left.
    mockApi.post.mockClear()
    key('z')
    await act(async () => {})
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('says plainly when only part of it could be undone', async () => {
    const { ApiError } = await import('../lib/api.js')
    await correctAndApply()
    mockApi.post.mockClear()
    mockApi.post.mockImplementation(path => (
      path === '/changes/tok-ans/undo'
        ? Promise.reject(Object.assign(new ApiError("Those payments have changed since, so this answer can't be undone."), { status: 409 }))
        : Promise.resolve({ restored: [100] })
    ))
    key('z')
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(2))
    await act(async () => {})
    const [message, type] = lastToast()
    expect(type).toBe('error')
    expect(message).toMatch(/Only part of that was undone/)
    expect(message).toMatch(/changed since/)
    expect(toastSpy).not.toHaveBeenCalledWith('Undone', expect.anything())
  })

  it('counts a refused answer as still answered', async () => {
    await correctAndApply()
    const done = () => screen.getByRole('progressbar', { name: 'Check progress' }).getAttribute('aria-valuenow')
    expect(done()).toBe('1')
    mockApi.post.mockImplementation(path => (
      path === '/changes/tok-ans/undo'
        ? Promise.reject(Object.assign(new Error('That was edited since.'), { status: 409 }))
        : Promise.resolve({ restored: 1, transactions: [], left: [] })
    ))
    stubGet([uber()])
    key('z')
    await waitFor(() => expect(lastToast()[1]).toBe('error'))
    await act(async () => {})
    expect(done()).toBe('1')
    expect(screen.queryByRole('heading', { name: 'SWIGGY' })).not.toBeInTheDocument()
  })
})

describe('the Undo on a message of Check', () => {
  const answers = () => {
    let n = 0
    mockApi.post.mockImplementation(path => Promise.resolve(path.startsWith('/changes/')
      ? { restored: 1 } : { reevaluated: [], change_id: `tok-${++n}` }))
  }

  it('undoes its own change, not the last one', async () => {
    answers()
    stubGet(() => [makeCard(), uber(), bare(102, 'METRO')])
    await renderQueue()
    key('Enter')
    await heading('UBER')
    const first = lastToast()[2].action
    key('Enter')
    await heading('METRO')
    mockApi.post.mockClear()
    await act(async () => first.onClick())
    expect(mockApi.post.mock.calls).toEqual([undoOf('tok-1')])
    // Z still takes back the last answer.
    mockApi.post.mockClear()
    key('z')
    await waitFor(() => expect(mockApi.post.mock.calls).toEqual([undoOf('tok-2')]))
  })

  it('goes, and the list is read again, when the undo is refused', async () => {
    toastSpy.clear = vi.fn()
    answers()
    stubGet(() => [makeCard(), uber()])
    await renderQueue()
    key('Enter')
    await heading('UBER')
    mockApi.post.mockRejectedValue(Object.assign(new Error('That change was already undone.'), { status: 409 }))
    mockApi.get.mockClear()
    key('z')
    await waitFor(() => expect(toastSpy.clear).toHaveBeenCalledWith('check'))
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith('/annotations/review-queue'))
    expect(lastToast().slice(0, 2)).toEqual(['That change was already undone.', 'error'])
    delete toastSpy.clear
  })

  it('never takes the person anywhere', async () => {
    answers()
    stubGet(n => (n === 0 ? [makeCard()] : []))
    await renderQueue()
    key('Enter')
    await backOnTheMonth()
    await act(async () => lastToast()[2].action.onClick())
    await act(async () => {})
    expect(screen.getByTestId('month')).toBeInTheDocument()
    expect(mockApi.post).toHaveBeenLastCalledWith(...undoOf('tok-1'))
  })
})

describe('ReviewQueue teaching propagation', () => {
  it('drops siblings the server resolved when a card is confirmed', async () => {
    stubGet([
      makeCard(),
      makeCard({ annotation_id: 11, transaction_id: 101, raw_description: 'SWIGGY ORDER 9911', payee: 'SIBLING' }),
      makeCard({ annotation_id: 12, transaction_id: 102, raw_description: 'UBER TRIP 77', payee: 'UBER' }),
    ])
    mockApi.post.mockResolvedValue({ reevaluated: [
      { transaction_id: 101, category: 'Food', subcategory: null, merchant: null, confidence: 0.95,
        source: 'learned_rule', resolved: true },
      { transaction_id: 102, category: 'Transport', subcategory: 'Cab & Auto', merchant: null, confidence: 0.6,
        source: 'rag_direct', resolved: false },
    ] })
    await renderQueue()

    key('Enter')

    // The resolved sibling is skipped over; the changed one shows its new label.
    expect(await heading('UBER')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'SIBLING' })).not.toBeInTheDocument()
    // Enter now vouches for the label the server stored.
    mockApi.post.mockClear()
    key('Enter')
    await act(async () => {})
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/12/confirm', { category: 'Transport' })
  })

  it('never saves the last card\'s label onto the next card when Enter lands as it appears', async () => {
    stubGet([
      // No annotation yet, so the answer has no follow-up lookup and the save is over before the next card renders.
      makeCard({ annotation_id: null, suggestions: [
        { category: 'Food', subcategory: null, reason: 'Best match for this kind of transaction' },
        { category: 'Transport', subcategory: null, reason: 'Seen before' },
      ] }),
      uber({ category: 'Food' }),
    ])
    await renderQueue()
    key('2') // SWIGGY is being corrected to Transport
    await act(async () => {})

    // Enter arrives in the very commit that shows UBER, before any effect runs.
    cardCommit.run = item => {
      if (item?.transaction_id !== 101) return
      cardCommit.run = null
      // A raw event: this runs inside React's commit, where fireEvent's act() cannot.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    }
    mockApi.post.mockClear()
    key('Enter')
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(2))
    await act(async () => {})

    expect(mockApi.post.mock.calls.map(([path]) => path)).toEqual(['/annotations/bulk-label', '/annotations/11/confirm'])
    expect(mockApi.post).toHaveBeenLastCalledWith('/annotations/11/confirm', { category: 'Food' })
  })

  it('reloads instead of confirming a label that changed under the card', async () => {
    const { ApiError } = await import('../lib/api.js')
    stubGet([makeCard()])
    mockApi.post.mockRejectedValue(Object.assign(new ApiError('now Transport'), { status: 409 }))
    await renderQueue()
    const fetches = mockApi.get.mock.calls.filter(([p]) => p === '/annotations/review-queue').length

    key('Enter')
    await act(async () => {})

    expect(mockApi.get.mock.calls.filter(([p]) => p === '/annotations/review-queue').length).toBe(fetches + 1)
  })
})

describe('ReviewQueue payee groups', () => {
  const group = (id, desc, extra = {}) => makeCard({
    annotation_id: id, transaction_id: 100 + id, raw_description: desc,
    group_key: 'OBEROIFC TUCKSH|debit', group_size: 2, payee: 'OBEROIFC tucksh', ...extra,
  })

  it('confirms every queued payment to the payee in one decision', async () => {
    stubGet([
      group(10, 'SWIGGY ORDER 8842'),
      group(11, 'OBEROIFC SECOND 1'),
      makeCard({ annotation_id: 12, transaction_id: 112, raw_description: 'UBER TRIP 77', payee: 'UBER', group_key: 'UBER|debit', group_size: 1 }),
    ])
    mockApi.post.mockResolvedValue({ updated: 2, reevaluated: [] })
    await renderQueue('OBEROIFC tucksh')
    expect(screen.getByLabelText(/Do the same for all 2 transactions to/)).toBeChecked()

    key('Enter')

    expect(await heading('UBER')).toBeInTheDocument()
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/bulk-label', {
      transaction_ids: [110, 111], label: { category: 'Food', subcategory: null },
    })
  })

  it('is ticked for a business and unticked for a person', async () => {
    stubGet([group(10, 'A', { payee_kind: 'person' }), group(11, 'B', { payee_kind: 'person' })])
    await renderQueue('OBEROIFC tucksh')
    expect(screen.getByRole('checkbox')).not.toBeChecked()
  })

  it('a payee that could be either is ticked, as it was before', async () => {
    stubGet([group(10, 'A', { payee_kind: 'unknown' }), group(11, 'B', { payee_kind: 'unknown' })])
    await renderQueue('OBEROIFC tucksh')
    expect(screen.getByRole('checkbox')).toBeChecked()
  })

  it('answers one payment to a person by itself unless the box is ticked', async () => {
    stubGet([group(10, 'A', { payee_kind: 'person' }), group(11, 'B', { payee_kind: 'person' })])
    await renderQueue('OBEROIFC tucksh')
    key('Enter')
    await act(async () => {})
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/10/confirm', { category: 'Food' })
  })

  it('names the payee, not this payment\'s own name, when a group is confirmed', async () => {
    stubGet([
      group(10, 'SWIGGY ORDER 8842', { payee: 'March rent', payee_all: 'Rent' }),
      group(11, 'OBEROIFC SECOND 1', { payee: 'Rent', payee_all: 'Rent' }),
    ])
    mockApi.post.mockResolvedValue({ updated: 2, reevaluated: [] })
    await renderQueue('March rent')

    key('Enter')

    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.stringContaining('and 1 more from Rent'), 'success', { key: 'check' }))
  })

  it('"a" turns the group off so only this card is confirmed', async () => {
    stubGet([group(10, 'SWIGGY ORDER 8842'), group(11, 'OBEROIFC SECOND 1')])
    await renderQueue('OBEROIFC tucksh')

    key('a')
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    key('Enter')

    await act(async () => {})
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/10/confirm', { category: 'Food' })
  })

  it('keeps the keyboard after the group checkbox is clicked', async () => {
    stubGet([group(10, 'SWIGGY ORDER 8842'), group(11, 'OBEROIFC SECOND 1')])
    await renderQueue('OBEROIFC tucksh')

    const box = screen.getByRole('checkbox')
    fireEvent.click(box)
    fireEvent.keyDown(box, { key: 'Enter' })

    await act(async () => {})
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/10/confirm', { category: 'Food' })
  })

  it('offers a policy after three small payments to people get the same label', async () => {
    await offerPolicy()
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, always' }))
    await act(async () => {})
    expect(mockApi.post).toHaveBeenCalledWith('/policies', {
      max_amount: 500, category: 'Transport', subcategory: 'Cab & Auto',
    })
  })

  it('does not claim the policy sorted anything when the list could not be reloaded', async () => {
    await offerPolicy()
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/annotations/review-queue' ? Promise.reject(new Error('offline')) : base(path)
    ))
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, always' }))
    await act(async () => {})
    await act(async () => {})
    expect(lastToast()[1]).toBe('error')
    expect(lastToast()[0]).toBe("Added the rule for small payments to people. Couldn't reload the list. Finance Copilot isn't answering.")
  })

  it('keeps the suggested limit readable while amounts are hidden', async () => {
    // A policy limit is a rule setting, not a money figure.
    localStorage.setItem('fc_privacy_hidden', '1')
    await offerPolicy()
    expect(await screen.findByText(/Categorise small payments \(up to ₹500\)/)).toBeInTheDocument()
  })

  async function offerPolicy() {
    const person = (id, payee) => makeCard({
      annotation_id: id, transaction_id: 100 + id, raw_description: payee, payee, amount: 40,
      category: 'Transport', subcategory: 'Cab & Auto', payee_kind: 'person',
      group_key: `P${id}|debit`, group_size: 1,
    })
    stubGet([person(10, 'ONE'), person(11, 'TWO'), person(12, 'THREE'), person(13, 'FOUR')])
    mockApi.post.mockImplementation(path => Promise.resolve(
      path === '/policies' ? { resolved: 1 } : path === '/policies/preview' ? { matches: 2 } : { reevaluated: [] }
    ))
    await renderQueue('ONE')

    for (const next of ['TWO', 'THREE', 'FOUR']) {
      key('Enter')
      await heading(next)
    }
  }
})

describe('ReviewQueue custom categories', () => {
  it('creates a new category from the filter, chooses it, and answers the card with it', async () => {
    const user = userEvent.setup()
    stubGet([makeCard()])
    mockApi.post.mockImplementation(path => {
      if (path === '/categories') return Promise.resolve({ id: 99, name: 'Pet Care', parent_id: null })
      return Promise.resolve({ reevaluated: [] })
    })
    await renderQueue()

    await user.keyboard('/Pet Care')
    await user.click(screen.getByRole('option', { name: 'Create category "Pet Care"' }))

    expect(mockApi.post).toHaveBeenCalledWith('/categories', { name: 'Pet Care' })
    expect(await screen.findByLabelText('Your pick')).toHaveTextContent('Pet Care')

    key('Enter')
    await backOnTheMonth()
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/bulk-label', {
      transaction_ids: [100],
      label: { category: 'Pet Care', subcategory: null, tags: [] },
    })
  })

  it('creates a subcategory under the chosen category', async () => {
    const user = userEvent.setup()
    stubGet([makeCard()])
    mockApi.post.mockImplementation((path, body) => {
      if (path === '/categories/subcategories') {
        return Promise.resolve({ id: 100, name: body.name, parent_id: body.parent_id })
      }
      return Promise.resolve({ reevaluated: [] })
    })
    await renderQueue()

    await user.keyboard('/Street Food')
    await user.click(screen.getByRole('option', { name: 'Create "Street Food" in Food' }))

    expect(mockApi.post).toHaveBeenCalledWith('/categories/subcategories', { parent_id: 1, name: 'Street Food' })
    expect(await screen.findByLabelText('Your pick')).toHaveTextContent('Food > Street Food')
  })

  it('keeps the typed name when the server rejects it', async () => {
    const user = userEvent.setup()
    stubGet([makeCard()])
    mockApi.post.mockRejectedValue(Object.assign(new Error("'Pets' already exists"), { status: 422 }))
    await renderQueue()

    await user.keyboard('/Pets{Enter}')

    expect(await screen.findByRole('combobox', { name: 'Another category' })).toHaveValue('Pets')
    expect(lastToast().slice(0, 2)).toEqual(['Couldn\'t add "Pets". \'Pets\' already exists', 'error'])
  })
})

describe('ReviewQueue unsorted payments', () => {
  it('says "Nothing to check yet" on a fresh install, never "all done"', async () => {
    anyTransactions = false
    stubGet([])
    renderPage()
    expect(await screen.findByText('Nothing to check yet')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Add a statement' })).toHaveAttribute('href', '/add')
    expect(screen.queryByText(/all done/)).not.toBeInTheDocument()
  })

  it('says how many payments are set aside instead of "all done"', async () => {
    snoozed = 3
    stubGet([])
    renderPage()
    expect(await screen.findByText('3 transactions are set aside for later')).toBeInTheDocument()
    expect(screen.queryByText(/all done/)).not.toBeInTheDocument()
    mockApi.post.mockResolvedValue({ restored: 3 })
    stubGet(() => [makeCard()])
    snoozed = 0
    fireEvent.click(screen.getByRole('button', { name: 'Check them now' }))
    expect(await heading('SWIGGY')).toBeInTheDocument()
  })

  it('says the work is done only when the server agrees', async () => {
    // The last local card is answered, but the server has one more waiting.
    stubGet(n => (n === 0 ? [makeCard()] : n === 1 ? [uber()] : []))
    await renderQueue()
    key('Enter')
    expect(await heading('UBER')).toBeInTheDocument()
    expect(screen.queryByTestId('month')).not.toBeInTheDocument()
  })

  it('shows a line about payments that have not been through automatic sorting, and starts it', async () => {
    stubGet([bare(100, 'SWIGGY'), bare(101, 'UBER')])
    jobCtx.startAnnotation.mockResolvedValue({ ai_active: false, rule_matched: 0, low_confidence: 2 })
    await renderQueue()
    expect(screen.getByText(
      'Categorising has not run on 2 transactions yet. Choose their categories, or categorise them now.'
    )).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Categorise' }))
    await act(async () => {})
    expect(jobCtx.startAnnotation).toHaveBeenCalledWith({})
  })

  it('says sorting is running while a job holds the slot', async () => {
    jobCtx.job = { status: 'running', kind: 'annotate' }
    stubGet([bare(100, 'SWIGGY')])
    await renderQueue()
    expect(screen.getByText(/Categorising is running/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Categorise' })).not.toBeInTheDocument()
  })

  it('shows no line when every queued payment has a guess', async () => {
    stubGet([makeCard()])
    await renderQueue()
    expect(screen.queryByText(/no guess yet/)).not.toBeInTheDocument()
  })

  it('uses the singular for one payment', async () => {
    stubGet([bare(100, 'SWIGGY')])
    await renderQueue()
    expect(screen.getByText(
      'Categorising has not run on 1 transaction yet. Choose a category, or categorise it now.'
    )).toBeInTheDocument()
  })

  it('offers no run when no model is configured', async () => {
    aiActive = false
    stubGet([bare(100, 'SWIGGY'), bare(101, 'UBER')])
    await renderQueue()
    expect(screen.getByText('Categorising has not run on 2 transactions yet. Choose their categories.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Categorise' })).not.toBeInTheDocument()
  })

  it('stops offering the run once a run has left the payments bare', async () => {
    jobCtx.startAnnotation.mockResolvedValue({ ai_active: true, llm_failed: 2 })
    stubGet(() => [bare(100, 'SWIGGY'), bare(101, 'UBER')])
    await renderQueue()
    fireEvent.click(screen.getByRole('button', { name: 'Categorise' }))
    await act(async () => {})
    expect(await screen.findByText('Categorising has not run on 2 transactions yet. Choose their categories.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Categorise' })).not.toBeInTheDocument()
  })

  it('does not offer Confirm on a payment with no guess; Enter does nothing until a category is chosen', async () => {
    const user = userEvent.setup()
    stubGet([bare(100, 'SWIGGY', { suggestions: [{ category: 'Transport', subcategory: null, reason: 'You chose this once for SWIGGY' }] })])
    await renderQueue()
    expect(screen.queryByRole('button', { name: /^Yes, / })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pick a category' })).toBeNull()

    key('Enter')
    await act(async () => {})
    expect(mockApi.post).not.toHaveBeenCalled()
    expect(mockApi.patch).not.toHaveBeenCalled()

    // Choosing a suggestion, then Enter, answers it by hand as a plain manual annotation.
    await user.keyboard('1')
    expect(screen.getByRole('button', { name: 'Save as Transport' })).toBeInTheDocument()
    await user.keyboard('{Enter}')
    await backOnTheMonth()
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/bulk-label', {
      transaction_ids: [100],
      label: { category: 'Transport', subcategory: null, tags: [] },
    })
    // No similar lookup for a payment with no annotation.
    expect(mockApi.get.mock.calls.some(([p]) => p.endsWith('/similar'))).toBe(false)
  })

  it('does not offer Confirm on an Uncategorized guess either', async () => {
    stubGet([makeCard({ category: 'Uncategorized', confidence: 0.97, suggestions: [] })])
    await renderQueue()
    expect(screen.queryByRole('button', { name: /^Yes, / })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Save as/ })).toBeNull()
    key('Enter')
    await act(async () => {})
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('answers a payee group that mixes guessed and unannotated payments by transaction', async () => {
    const user = userEvent.setup()
    const g = { group_key: 'OBEROI|debit', group_size: 2, payee: 'OBEROI' }
    stubGet([bare(100, 'OBEROI', g), makeCard({ annotation_id: 11, transaction_id: 101, raw_description: 'OBEROI TWO', category: 'Uncategorized', suggestions: [], ...g })])
    await renderQueue('OBEROI')
    await user.keyboard('/trans{Enter}{Enter}')
    await backOnTheMonth()
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/bulk-label', {
      transaction_ids: [100, 101],
      label: { category: 'Transport', subcategory: null, tags: [] },
    })
  })

  it('skips an unannotated payment by transaction', async () => {
    stubGet([bare(100, 'SWIGGY'), bare(101, 'UBER')])
    await renderQueue()
    key('s')
    await heading('UBER')
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/review-queue/skip', { transaction_id: 100 })
  })

  it('leaves no phantom set-aside item after skip, undo, confirm', async () => {
    // AUDIT B2: the count comes from the server, which forgets the snooze once the card is answered.
    mockApi.post.mockImplementation(path => {
      if (path === '/annotations/review-queue/skip') { snoozed = 1; return Promise.resolve({ change_id: 't1' }) }
      if (path.endsWith('/undo')) { snoozed = 0; return Promise.resolve({ restored: [100] }) }
      snoozed = 0
      return Promise.resolve({ reevaluated: [] })
    })
    // Loads: the first, the reload after the undo, then the check once the cards run out.
    stubGet(n => (n >= 2 ? [] : [makeCard(), uber()]))
    await renderQueue()

    key('s')
    await heading('UBER')
    key('z')
    await heading('SWIGGY')
    key('Enter')
    await heading('UBER')
    key('Enter')

    expect((await backOnTheMonth()).count).toBe(2)
  })
})

describe('ReviewQueue finish', () => {
  const rules = keys => keys.map(k => ({ counterparty_key: k, direction: 'debit' }))

  it('goes back to This month with how many payees now categorise themselves', async () => {
    learnedRules = n => (n === 0 ? rules(['UBER']) : rules(['UBER', 'SWIGGY']))
    stubGet([makeCard()])
    await renderQueue()
    key('Enter')
    expect(await backOnTheMonth()).toMatchObject({ count: 1, newRules: 1 })
  })

  it('counts only the rules this session created', async () => {
    learnedRules = n => (n === 0 ? [] : rules(['A', 'B', 'C']))
    stubGet([makeCard(), uber()])
    await renderQueue()
    key('Enter')
    await heading('UBER')
    key('Enter')
    expect(await backOnTheMonth()).toMatchObject({ count: 2, newRules: 3 })
  })

  it('counts no new payees when the rules cannot be read', async () => {
    stubGet([makeCard()])
    const original = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path === '/annotations/learned-rules' ? Promise.reject(new Error('down')) : original(path)))
    await renderQueue()
    key('Enter')
    expect(await backOnTheMonth()).toMatchObject({ count: 1, newRules: 0 })
  })

  it.each([[null, false], ['SWIGGY', true]])('tells the month whether an answered payee can be remembered (key %s)', async (key_, remembered) => {
    stubGet([makeCard({ counterparty_key: key_ })])
    await renderQueue()
    key('Enter')
    expect((await backOnTheMonth()).remembered).toBe(remembered)
  })

  it('stays when something was set aside, says so, and keeps Undo', async () => {
    mockApi.post.mockImplementation(path => {
      if (path === '/annotations/review-queue/skip') { snoozed = 1; return Promise.resolve({ change_id: 's' }) }
      return Promise.resolve({ reevaluated: [], change_id: 't' })
    })
    stubGet(n => (n === 0 ? [makeCard(), uber()] : []))
    await renderQueue()
    key('Enter')
    await heading('UBER')
    key('s')
    expect(await screen.findByText('1 transaction is set aside for later')).toBeInTheDocument()
    expect(screen.getByText('1 confirmed · 0 corrected · 1 set aside')).toBeInTheDocument()
    expect(screen.queryByTestId('month')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to This month' })).toHaveAttribute('href', '/month')
  })
})

describe('ReviewQueue load failure', () => {
  it('shows an error with Retry, never "all done", when the queue cannot be loaded', async () => {
    let failing = true
    stubGet([makeCard()])
    const routed = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      failing && path === '/annotations/review-queue' ? Promise.reject(new Error('Network down')) : routed(path)
    ))
    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your transactions to check.")
    expect(screen.queryByText(/all done/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Everything is sorted/)).not.toBeInTheDocument()

    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await heading('SWIGGY')).toBeInTheDocument()
  })

  it('does not keep asking the server while it is failing', async () => {
    stubGet([makeCard()])
    const routed = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/annotations/review-queue' ? Promise.reject(new Error('Network down')) : routed(path)
    ))
    renderPage()
    await screen.findByRole('alert')
    await act(async () => {})
    expect(mockApi.get.mock.calls.filter(([p]) => p === '/annotations/review-queue')).toHaveLength(1)
  })
})

describe('ReviewQueue side loads and dialogs', () => {
  it('says so, with Retry, when the categories or settings could not load, and keeps the card', async () => {
    stubGet([makeCard()])
    const routed = mockApi.get.getMockImplementation()
    let failing = true
    mockApi.get.mockImplementation(path => (
      failing && (path === '/config' || path === '/policies') ? Promise.reject(new TypeError('Failed to fetch')) : routed(path)
    ))
    renderPage()
    await heading('SWIGGY')
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load your settings and your rules for small payments.")
    failing = false
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByRole('heading', { name: 'SWIGGY' })).toBeInTheDocument()
  })

  async function openPropagateDialog() {
    const user = userEvent.setup()
    stubGet(() => [makeCard(), uber()])
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (
      path === '/annotations/10/similar'
        ? Promise.resolve([{
          transaction_id: 200, payee: 'SWIGGY BLR', txn_date: '2026-01-02', amount: 90, debit_credit: 'debit',
          category: 'Food', differs: true, similarity: 0.9,
        }])
        : base(path)
    ))
    mockApi.post.mockImplementation(path => Promise.resolve(
      path.endsWith('/apply-to-similar') ? { applied: 1, skipped: 0, change_id: 'tok-sim' }
        : path === '/annotations/bulk-label' ? { updated: 1, reevaluated: [], change_id: 'tok-ans' }
          : { restored: [] }
    ))
    await renderQueue()
    key('1')
    await user.keyboard('/trans')
    await user.keyboard('{Enter}')
    key('Enter')
    return screen.findByRole('dialog', { name: /Apply "Transport" to similar/ })
  }

  it('speaks of payments sorted for you, never of the AI', async () => {
    const dialog = await openPropagateDialog()
    expect(dialog).toHaveTextContent('were categorised for you.')
    expect(dialog).not.toHaveTextContent(/\bAI\b/)
  })

  it('Escape dismisses the similar-payments dialog without applying', async () => {
    const dialog = await openPropagateDialog()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await heading('UBER')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(mockApi.post.mock.calls.some(([p]) => p.endsWith('/apply-to-similar'))).toBe(false)
  })

  it('Enter applies to the ticked payments', async () => {
    const dialog = await openPropagateDialog()
    expect(dialog).toHaveFocus()
    fireEvent.keyDown(dialog, { key: 'Enter' })
    await waitFor(() => expect(mockApi.post.mock.calls.some(([p]) => p.endsWith('/apply-to-similar'))).toBe(true))
  })
})

describe('ReviewQueue keyboard focus', () => {
  it('Enter on the next card saves nothing after a payment with no guess was answered', async () => {
    const user = userEvent.setup()
    const pick = { category: 'Transport', subcategory: null, reason: 'You chose this once for X' }
    stubGet([bare(100, 'SWIGGY', { suggestions: [pick] }), bare(101, 'UBER')])
    await renderQueue()

    await user.keyboard('1{Enter}')
    await heading('UBER')
    expect(mockApi.post).toHaveBeenCalledTimes(1) // the save of the first card
    mockApi.post.mockClear()

    // The next card has no pick. Enter must neither choose a category nor save.
    await user.keyboard('{Enter}')
    await act(async () => {})
    expect(screen.getByRole('combobox', { name: 'Choose a category' })).toBeInTheDocument()
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('a keyboard activation of a suggestion keeps focus on it and saves nothing', async () => {
    const user = userEvent.setup()
    stubGet([makeCard({ suggestions: [
      { category: 'Food', subcategory: null, reason: 'Best match for this kind of transaction' },
      { category: 'Transport', subcategory: null, reason: 'You chose this once for SWIGGY' },
    ] })])
    await renderQueue()
    openChoices()

    const choice = screen.getByRole('button', { name: /You chose this once/ })
    choice.focus()
    await user.keyboard('{Enter}') // the button's own activation: chooses it, saves nothing
    expect(mockApi.post).not.toHaveBeenCalled()
    expect(choice).toHaveFocus()
    expect(choice).toHaveAttribute('aria-pressed', 'true')
  })

  it('a mouse pick on a suggestion hands the keyboard back to the card', async () => {
    const user = userEvent.setup()
    stubGet([makeCard({ suggestions: [
      { category: 'Food', subcategory: null, reason: 'Best match for this kind of transaction' },
      { category: 'Transport', subcategory: null, reason: 'You chose this once for SWIGGY' },
    ] })])
    await renderQueue()
    openChoices()
    await user.click(screen.getByRole('button', { name: /You chose this once/ }))
    expect(screen.getByRole('group', { name: 'Payment to SWIGGY' })).toHaveFocus()
    await user.keyboard('{Enter}')
    await act(async () => {})
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/bulk-label', expect.anything())
  })

  it('moves focus to the labelled card when the card changes', async () => {
    stubGet([makeCard(), uber()])
    await renderQueue()
    expect(screen.getByRole('group', { name: 'Payment to SWIGGY' })).toHaveFocus()

    key('s')
    const second = await screen.findByRole('group', { name: 'Payment to UBER' })
    expect(second).toHaveFocus()
  })

  it('does not act on Enter while a button has focus (the button does its own thing)', async () => {
    stubGet([makeCard()])
    await renderQueue()
    const confirmButton = screen.getByRole('button', { name: /^Yes, / })
    fireEvent.keyDown(confirmButton, { key: 'Enter' })
    await act(async () => {})
    expect(mockApi.post).not.toHaveBeenCalled()
  })
})

describe('ReviewQueue wording and counts', () => {
  it('counts a hand label on a payment with no guess as sorted by hand, not corrected', async () => {
    const user = userEvent.setup()
    stubGet([
      bare(100, 'SWIGGY', { suggestions: [{ category: 'Transport', subcategory: null, reason: 'You chose this once for SWIGGY' }] }),
      uber(),
    ])
    await renderQueue()
    await user.keyboard('1{Enter}')
    await heading('UBER')
    key('Enter')
    expect((await backOnTheMonth()).count).toBe(2)
  })

  it('says "still unchecked" for skipped guesses and "still not sorted" for skipped bare payments', async () => {
    snoozed = 2
    snoozedUnsorted = 0
    stubGet([])
    renderPage()
    expect(await screen.findByText('They are still unchecked.')).toBeInTheDocument()
  })

  it('says "still not sorted" when the skipped payments have no real category', async () => {
    snoozed = 1
    stubGet([])
    renderPage()
    expect(await screen.findByText('It still has no category.')).toBeInTheDocument()
  })

  it('resets the skipped tally when the set-aside payments are brought back', async () => {
    stubGet(n => (n === 0 ? [makeCard(), uber()] : n === 1 ? [] : [makeCard()]))
    mockApi.post.mockImplementation(path => {
      if (path === '/annotations/review-queue/skip') snoozed = 2
      if (path === '/annotations/review-queue/unsnooze') { snoozed = 0; return Promise.resolve({ restored: 2 }) }
      return Promise.resolve({ reevaluated: [] })
    })
    await renderQueue()
    key('s')
    await heading('UBER')
    key('s')
    await screen.findByText('2 transactions are set aside for later')
    expect(screen.getByText('0 confirmed · 0 corrected · 2 set aside')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Check them now' }))
    await heading('SWIGGY')
    expectProgress(0, 1)
  })

  it('says how much of a long queue is showing', async () => {
    waiting = 230
    stubGet([makeCard()])
    await renderQueue()
    expect(screen.getByText(/Showing the first 1 of 230 waiting/)).toBeInTheDocument()
  })

  it('shows progress as answered over everything there is', async () => {
    stubGet([makeCard(), uber(), makeCard({ transaction_id: 102, annotation_id: 12, payee: 'ZOMATO' })])
    await renderQueue()
    expectProgress(0, 3)
    key('Enter')
    await heading('UBER')
    expectProgress(1, 3)
  })

  it('reloads the queue when a sorting run finishes, wherever it was started', async () => {
    jobCtx.job = { status: 'running', kind: 'annotate' }
    stubGet(n => (n === 0 ? [makeCard()] : [uber()]))
    const { rerender } = render(
      <MemoryRouter><PrivacyProvider><ToastProvider><ReviewQueue /></ToastProvider></PrivacyProvider></MemoryRouter>
    )
    await heading('SWIGGY')
    await act(async () => {})

    jobCtx.job = null
    rerender(
      <MemoryRouter><PrivacyProvider><ToastProvider><ReviewQueue /></ToastProvider></PrivacyProvider></MemoryRouter>
    )
    expect(await heading('UBER')).toBeInTheDocument()
  })
})

describe('the keys Check lists', () => {
  const sugg = [
    { category: 'Food', subcategory: null, reason: 'one' },
    { category: 'Transport', subcategory: null, reason: 'two' },
    { category: 'Food', subcategory: 'Groceries', reason: 'three' },
  ]
  const member = (id, extra = {}) => makeCard({
    annotation_id: id, transaction_id: 100 + id, group_key: 'OBEROI|debit', group_size: 2, payee: 'OBEROI',
    suggestions: sugg, ...extra,
  })

  it.each(TEACH_ME_KEYS.choose.map((k, i) => [k, i]))('"%s" chooses suggestion %i', async (k, i) => {
    stubGet([member(10), member(11)])
    await renderQueue('OBEROI')
    openChoices()
    key(k)
    const buttons = screen.getAllByRole('button', { pressed: true })
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toHaveTextContent(sugg[i].reason)
  })

  it('"a" toggles the group, "/" opens the category filter', async () => {
    stubGet([member(10), member(11)])
    await renderQueue('OBEROI')
    expect(screen.getByRole('checkbox')).toBeChecked()
    key(TEACH_ME_KEYS.group)
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    key(TEACH_ME_KEYS.another)
    expect(screen.getByRole('combobox', { name: 'Another category' })).toHaveFocus()
  })

  it('Enter confirms, "s" skips, "z" undoes', async () => {
    stubGet(() => [makeCard(), uber(), bare(102, 'OLA')]) // the server keeps serving them: only the keys are under test
    await renderQueue()
    key(TEACH_ME_KEYS.confirm)
    await heading('UBER')
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/10/confirm', { category: 'Food' })
    mockApi.post.mockResolvedValue({ snoozed: true, change_id: 'tok-s' })
    key(TEACH_ME_KEYS.skip)
    await heading('OLA')
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/review-queue/skip', { transaction_id: 101 })
    mockApi.post.mockResolvedValue({ restored: [101] })
    key(TEACH_ME_KEYS.undo)
    await heading('UBER')
    expect(mockApi.post).toHaveBeenLastCalledWith(...undoOf('tok-s'))
  })
})

describe('an open dialog on Check', () => {
  it('blocks the page keys, and Escape still closes it once focus has left', async () => {
    stubGet([makeCard(), uber()])
    await renderQueue()
    key('?')
    const sheet = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })
    key('s')
    key('z')
    fireEvent.keyDown(document.body, { key: 's' })
    expect(mockApi.post).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'SWIGGY' })).toBeInTheDocument()
    // The sheet, not the card, holds the keyboard.
    expect(sheet).toHaveFocus()
    // Focus wandering out of the sheet does not stop Escape.
    document.body.focus()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('Check offers a transfer between your own accounts', () => {
  const moved = (id, title = 'Moved to SBI savings, 28 Oct') => ({
    category: 'Self Transfers', subcategory: 'Self Transfer', pair_with: id, title,
    reason: 'Same amount, 1 day apart. Pairing keeps both out of spending.',
  })
  const rameshOut = (extra = {}) => makeCard({
    annotation_id: null, transaction_id: 200, raw_description: 'NEFT RAMESH', payee: 'RAMESH', category: null,
    subcategory: null, merchant: null, confidence: 0, source: null,
    suggestions: [moved(300), { category: 'Transfers', subcategory: 'Peer Transfer', reason: 'You chose this once for RAMESH' }],
    ...extra,
  })

  it('lists the candidate first, in words, beside the usual suggestions', async () => {
    stubGet([rameshOut()])
    await renderQueue('RAMESH')
    const buttons = screen.getAllByRole('button', { name: /Moved to SBI savings|Transfers/ })
    expect(buttons[0]).toHaveTextContent('Moved to SBI savings, 28 Oct')
    expect(buttons[0]).toHaveTextContent('Same amount, 1 day apart')
    expect(buttons[0]).toHaveTextContent('1')
  })

  it('1 chooses it without answering, and Enter pairs the two payments', async () => {
    mockApi.post.mockResolvedValue({
      transaction_ids: [200, 300], transfer: { text: 'Moved to SBI savings' }, change_id: 'tok-pair',
    })
    stubGet([rameshOut()])
    await renderQueue('RAMESH')

    key('1')
    expect(screen.getByRole('button', { name: /Moved to SBI savings, 28 Oct/ })).toHaveAttribute('aria-pressed', 'true')
    // The plain category of the same name is not chosen with it.
    expect(screen.getByRole('button', { name: /Peer Transfer|Transfers/ })).toHaveAttribute('aria-pressed', 'false')
    expect(mockApi.post).not.toHaveBeenCalled()

    key('Enter')
    await backOnTheMonth()
    expect(mockApi.post).toHaveBeenCalledWith('/transfers/pair', { transaction_id: 200, with_transaction_id: 300 })
    expect(mockApi.post).not.toHaveBeenCalledWith('/annotations/bulk-label', expect.anything())
    const [message, type, options] = lastToast()
    expect(message).toBe('Moved to SBI savings. Paired, so neither counts as spending or income.')
    expect(type).toBe('success')
    expect(options.action.label).toBe('Undo')
  })

  it('the session tally counts a pair as paired, not corrected', async () => {
    mockApi.post.mockResolvedValue({
      transaction_ids: [200, 300], transfer: { text: 'Moved to SBI savings' }, change_id: 'tok-pair',
    })
    stubGet([rameshOut()])
    await renderQueue('RAMESH')
    key('1')
    key('Enter')
    expect((await backOnTheMonth()).count).toBe(1)
  })

  it('the partner leaves the list too when it was waiting in it', async () => {
    mockApi.post.mockResolvedValue({ transaction_ids: [200, 300], transfer: { text: 'Moved to SBI savings' }, change_id: 't' })
    const partner = makeCard({
      annotation_id: null, transaction_id: 300, raw_description: 'NEFT IN', payee: 'SBI IN', category: null,
      subcategory: null, confidence: 0, source: null, suggestions: [],
    })
    stubGet([rameshOut(), partner])
    await renderQueue('RAMESH')
    key('1')
    key('Enter')
    await backOnTheMonth()
    expect(screen.queryByRole('heading', { name: 'SBI IN' })).not.toBeInTheDocument()
  })

  it('Z takes the pair back and both payments return', async () => {
    mockApi.post.mockResolvedValue({ transaction_ids: [200, 300], transfer: { text: 'Moved to SBI savings' }, change_id: 'tok-pair' })
    stubGet(() => [rameshOut()])
    await renderQueue('RAMESH')
    key('1')
    key('Enter')
    await waitFor(() => expect(lastToast()[0]).toMatch(/Paired, so neither counts/))
    mockApi.post.mockResolvedValue({ restored: [200, 300] })
    key('z')
    expect(await heading('RAMESH')).toBeInTheDocument()
    expect(mockApi.post).toHaveBeenLastCalledWith(...undoOf('tok-pair'))
  })

  it('a pair answers for this payment alone: the group box is gone while it is chosen', async () => {
    stubGet([rameshOut({ group_key: 'R|debit', payee_kind: 'business' }), rameshOut({ transaction_id: 201, group_key: 'R|debit', payee_kind: 'business' })])
    await renderQueue('RAMESH')
    expect(screen.getByRole('checkbox')).toBeInTheDocument()
    key('1')
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    key('2')
    expect(screen.getByRole('checkbox')).toBeInTheDocument()
  })

  it('choosing the plain suggestion instead sorts the payment without pairing', async () => {
    stubGet([rameshOut()])
    await renderQueue('RAMESH')
    key('1')
    key('2')
    key('Enter')
    await backOnTheMonth()
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/bulk-label', expect.objectContaining({ transaction_ids: [200] }))
    expect(mockApi.post).not.toHaveBeenCalledWith('/transfers/pair', expect.anything())
  })

  it('a candidate that no longer fits says so and shows the updated list', async () => {
    const refused = Object.assign(new Error('These two payments can\'t be paired any more.'), { status: 409 })
    mockApi.post.mockRejectedValue(refused)
    stubGet([rameshOut()])
    await renderQueue('RAMESH')
    key('1')
    key('Enter')
    await waitFor(() => expect(lastToast()[0]).toMatch(/can't be paired any more\. Here's the updated list/))
    expect(lastToast()[1]).toBe('info')
  })

  it('a pair chosen on one card never leaks onto the next', async () => {
    stubGet([rameshOut(), uber()])
    await renderQueue('RAMESH')
    key('1')
    key('s') // skip: the next card appears
    await heading('UBER')
    expect(screen.getByRole('button', { name: 'Yes, Food' })).toBeInTheDocument()
    mockApi.post.mockClear()
    key('Enter')
    await waitFor(() => expect(mockApi.post).toHaveBeenCalled())
    expect(mockApi.post).not.toHaveBeenCalledWith('/transfers/pair', expect.anything())
  })
})

describe('Check as a page', () => {
  it('has its own heading and a progress bar that says how far along it is', async () => {
    stubGet([makeCard(), uber()])
    await renderQueue()
    expect(screen.getByRole('heading', { level: 1, name: '2 transactions to check' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Finish later' })).toHaveAttribute('href', '/month')
    expect(document.title).toBe('Check - Finance Copilot')
    const bar = screen.getByRole('progressbar', { name: 'Check progress' })
    expect(bar).toHaveAttribute('aria-valuenow', '0')
    expect(bar).toHaveAttribute('aria-valuemax', '2')
    expectProgress(0, 2)
  })

  it('every control on the card is reachable by Tab, in reading order, with no mouse', async () => {
    const user = userEvent.setup()
    stubGet([makeCard({ suggestions: [
      { category: 'Food', subcategory: null, reason: 'Best match for this kind of transaction' },
      { category: 'Transport', subcategory: null, reason: 'You chose this 8 times for SWIGGY' },
    ] })])
    await renderQueue()
    openChoices()
    act(() => screen.getByRole('group', { name: 'Payment to SWIGGY' }).focus())
    await user.tab()
    const reached = []
    for (let i = 0; i < 12 && document.activeElement !== document.body; i++) {
      const el = document.activeElement
      reached.push(el.getAttribute('aria-label') ?? el.textContent.replace(/\s+/g, ' ').trim())
      await user.tab()
    }
    const order = name => reached.findIndex(r => r.includes(name))
    expect(order('Best match')).toBeGreaterThanOrEqual(0)
    expect(order('Transport')).toBeGreaterThan(order('Best match'))
    expect(order('Another category')).toBeGreaterThan(order('Transport'))
    expect(order('Edit tags')).toBeGreaterThan(order('Another category'))
    expect(order('Yes, Food')).toBeGreaterThan(order('Edit tags'))
    expect(order('Later')).toBeGreaterThan(order('Yes, Food'))
  })

  it('a suggestion is chosen with Enter or Space on its button, like a click', async () => {
    const user = userEvent.setup()
    stubGet([makeCard({ suggestions: [
      { category: 'Food', subcategory: null, reason: 'Best match for this kind of transaction' },
      { category: 'Transport', subcategory: null, reason: 'You chose this 8 times for SWIGGY' },
    ] })])
    await renderQueue()
    openChoices()
    const transport = screen.getByRole('button', { name: /You chose this 8 times/ })
    transport.focus()
    await user.keyboard(' ')
    expect(transport).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Best match/ })).toHaveAttribute('aria-pressed', 'false')
  })

})

describe('going back and forward', () => {
  const three = () => [makeCard(), uber(), makeCard({ annotation_id: 12, transaction_id: 102, payee: 'ZOMATO', raw_description: 'ZOMATO' })]

  it('Next and Previous move through the queue without answering anything', async () => {
    stubGet(three())
    await renderQueue()
    expect(screen.getByText('1 of 3')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Previous/ })).toBeDisabled()

    await userEvent.click(screen.getByRole('button', { name: /^Next/ }))
    expect(await heading('UBER')).toBeInTheDocument()
    expect(screen.getByText('2 of 3')).toBeInTheDocument()
    key('n')
    expect(await heading('ZOMATO')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Next/ })).toBeDisabled()
    key('p')
    key('p')
    expect(await heading('SWIGGY')).toBeInTheDocument()
    // Nothing was written and nothing counts as handled.
    expect(mockApi.post).not.toHaveBeenCalled()
    expectProgress(0, 3)
  })

  it('the keys are listed in the shortcut help', async () => {
    stubGet(three())
    await renderQueue()
    key('?')
    expect(await screen.findByText('Go to the previous or next transaction without answering')).toBeInTheDocument()
  })

  it('the keys are text inside a field, not navigation', async () => {
    stubGet(three())
    await renderQueue()
    openChoices()
    const box = screen.getByRole('combobox', { name: 'Another category' })
    act(() => box.focus())
    fireEvent.keyDown(box, { key: 'n' })
    fireEvent.keyDown(box, { key: 'p' })
    expect(screen.getByRole('heading', { name: 'SWIGGY' })).toBeInTheDocument()
  })

  it('an answered payment shows its answer, and Change answer takes it back through undo', async () => {
    mockApi.post.mockResolvedValue({ reevaluated: [], change_id: 'tok-1' })
    stubGet(() => three())
    await renderQueue()

    key('Enter') // confirm SWIGGY
    await heading('UBER')
    expectProgress(1, 3)
    key('p')
    expect(await heading('SWIGGY')).toBeInTheDocument()
    expect(screen.getByText('You confirmed Food.')).toBeInTheDocument()
    // Looked at, not answered again: no confirm, no suggestions, and the keys do nothing.
    expect(screen.queryByRole('button', { name: /^Yes, / })).not.toBeInTheDocument()
    key('Enter')
    key('s')
    expect(mockApi.post).toHaveBeenCalledTimes(1)

    mockApi.post.mockResolvedValue({ restored: [100] })
    await userEvent.click(screen.getByRole('button', { name: 'Change answer' }))
    expect(mockApi.post).toHaveBeenLastCalledWith(...undoOf('tok-1'))
    // The payment is open again to answer, and the counts and tally forgot the old answer.
    expect(await screen.findByRole('button', { name: /^Yes, / })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'SWIGGY' })).toBeInTheDocument()
    expectProgress(0, 3)

    // And it can be answered differently.
    mockApi.post.mockResolvedValue({ reevaluated: [], change_id: 'tok-2' })
    openChoices()
    await userEvent.type(screen.getByRole('combobox', { name: 'Another category' }), 'Transport{Enter}')
    key('Enter')
    await heading('UBER')
    expect(mockApi.post).toHaveBeenLastCalledWith(
      '/annotations/bulk-label',
      { transaction_ids: [100], label: { category: 'Transport', subcategory: null, tags: [] } },
    )
    expectProgress(1, 3)
  })

  it('changing an older answer undoes that answer alone, and the later one stays', async () => {
    let n = 0
    mockApi.post.mockImplementation(path => {
      if (path.endsWith('/undo')) return Promise.resolve({ restored: [] })
      return Promise.resolve({ reevaluated: [], change_id: `tok-${++n}` })
    })
    // The server lists what is waiting: all three, then without UBER once SWIGGY is taken back.
    stubGet(n => (n === 0 ? three() : [three()[0], three()[2]]))
    await renderQueue()
    key('Enter') // SWIGGY, tok-1
    await heading('UBER')
    key('Enter') // UBER, tok-2
    await heading('ZOMATO')
    expectProgress(2, 3)

    key('p')
    key('p')
    expect(await heading('SWIGGY')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Change answer' }))
    expect(mockApi.post).toHaveBeenLastCalledWith(...undoOf('tok-1'))
    expect(mockApi.post).not.toHaveBeenCalledWith(...undoOf('tok-2'))
    expect(await screen.findByRole('button', { name: /^Yes, / })).toBeInTheDocument()
    expectProgress(1, 3) // UBER is still answered
    // UBER is still listed as answered when the user goes back to it.
    key('p')
    expect(await heading('UBER')).toBeInTheDocument()
    expect(screen.getByText('You confirmed Food.')).toBeInTheDocument()
  })

  it('shows a payment set aside as such, and its Change answer brings it back', async () => {
    mockApi.post.mockResolvedValue({ snoozed: true, change_id: 'tok-s' })
    stubGet(() => three())
    await renderQueue()
    key('s')
    await heading('UBER')
    key('p')
    expect(await heading('SWIGGY')).toBeInTheDocument()
    expect(screen.getByText('You set this aside for later.')).toBeInTheDocument()
    mockApi.post.mockResolvedValue({ restored: [100] })
    await userEvent.click(screen.getByRole('button', { name: 'Change answer' }))
    expect(mockApi.post).toHaveBeenLastCalledWith(...undoOf('tok-s'))
    expect(await screen.findByRole('button', { name: /^Yes, / })).toBeInTheDocument()
  })

  it('a skip whose undo token has not arrived shows Change answer disabled, then enabled', async () => {
    let release
    mockApi.post.mockImplementation(path => (path === '/annotations/review-queue/skip'
      ? new Promise(resolve => { release = () => resolve({ snoozed: true, change_id: 'tok-s' }) })
      : Promise.resolve({ restored: [100] })))
    stubGet(() => three())
    await renderQueue()
    key('s')
    await heading('UBER')
    key('p')
    await heading('SWIGGY')
    expect(screen.getByRole('button', { name: 'Change answer' })).toBeDisabled()
    expect(screen.queryByText(/can no longer be changed/)).not.toBeInTheDocument()
    await act(async () => { release() })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Change answer' })).toBeEnabled())
  })

  it('an answer whose undo was refused has no Change answer, and says it cannot be changed here', async () => {
    mockApi.post.mockImplementation(path => (path.endsWith('/undo')
      ? Promise.reject(Object.assign(new Error('What this changed has been edited since, so there is nothing to undo.'), { status: 409 }))
      : Promise.resolve({ reevaluated: [], change_id: 'tok-1' })))
    // Answered and not taken back, so the server no longer has it waiting.
    stubGet(n => (n === 0 ? three() : three().slice(1)))
    await renderQueue()
    key('Enter')
    await heading('UBER')
    key('p')
    await heading('SWIGGY')
    await userEvent.click(screen.getByRole('button', { name: 'Change answer' }))
    expect(await screen.findByText(/can no longer be changed from here/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change answer' })).not.toBeInTheDocument()
  })

  it('says so when the server refuses to take the answer back, and keeps showing the answer', async () => {
    mockApi.post.mockResolvedValue({ reevaluated: [], change_id: 'tok-1' })
    // Answered and not taken back, so the server no longer has it waiting.
    stubGet(n => (n === 0 ? three() : three().slice(1)))
    await renderQueue()
    key('Enter')
    await heading('UBER')
    key('p')
    await heading('SWIGGY')
    mockApi.post.mockRejectedValue(Object.assign(new Error('Those payments have changed since, so this answer can\'t be undone.'), { status: 409 }))
    await userEvent.click(screen.getByRole('button', { name: 'Change answer' }))
    await waitFor(() => expect(lastToast()[1]).toBe('error'))
    expect(screen.getByText('You confirmed Food.')).toBeInTheDocument()
    expectProgress(1, 3)
  })

  it('an answer can be looked back at from a finish with something set aside', async () => {
    mockApi.post.mockImplementation(path => {
      if (path === '/annotations/review-queue/skip') { snoozed = 1; return Promise.resolve({ change_id: 's' }) }
      return Promise.resolve({ reevaluated: [], change_id: 't' })
    })
    stubGet(n => (n === 0 ? [makeCard(), uber()] : []))
    await renderQueue()
    key('Enter')
    await heading('UBER')
    key('s')
    await userEvent.click(await screen.findByRole('button', { name: 'Look back at your answers' }))
    expect(await heading('UBER')).toBeInTheDocument()
    expect(screen.getByText('You set this aside for later.')).toBeInTheDocument()
    key('p')
    expect(await heading('SWIGGY')).toBeInTheDocument()
    expect(screen.getByText('You confirmed Food.')).toBeInTheDocument()
  })
})

describe('the queue panel', () => {
  const listOf = () => [makeCard(), uber(), makeCard({ annotation_id: 12, transaction_id: 102, payee: 'ZOMATO', raw_description: 'ZOMATO' })]
  const openQueue = async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Queue' }))
    return screen.findByRole('dialog', { name: /Queue/ })
  }

  it('counts what the server says is waiting, not the loaded part of a long queue', async () => {
    waiting = 350
    stubGet(listOf())
    await renderQueue()
    expect(await openQueue()).toHaveAccessibleName('Queue · 350')
  })

  it('opens from a button with one line per payment, and a click jumps and closes it', async () => {
    stubGet(listOf())
    await renderQueue()
    const sheet = await openQueue()
    const lines = within(sheet).getAllByRole('button', { name: /^Waiting:/ })
    expect(lines.map(l => l.textContent)).toEqual([
      expect.stringContaining('SWIGGY'), expect.stringContaining('UBER'), expect.stringContaining('ZOMATO'),
    ])
    expect(lines[0]).toHaveAttribute('aria-current', 'true')
    await userEvent.click(lines[2])
    expect(await heading('ZOMATO')).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: /Queue/ })).not.toBeInTheDocument()
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('marks an answered payment and a set-aside one, and shows no source or confidence', async () => {
    mockApi.post.mockResolvedValue({ reevaluated: [], snoozed: true, change_id: 'tok' })
    stubGet(() => listOf())
    await renderQueue()
    key('Enter')
    await heading('UBER')
    key('s')
    await heading('ZOMATO')
    const sheet = await openQueue()
    expect(within(sheet).getByRole('button', { name: /^Categorised: SWIGGY/ })).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: /^Set aside: UBER/ })).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: /^Waiting: ZOMATO/ })).toBeInTheDocument()
    expect(within(sheet).getByRole('list')).not.toHaveTextContent(/guess|history|rule|%|confidence/i)
  })

  it('closes with Escape, and keys do nothing to the card behind it', async () => {
    stubGet(listOf())
    await renderQueue()
    await openQueue()
    key('n')
    expect(screen.getByText('1 of 3')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Queue/ })).not.toBeInTheDocument())
  })
})

describe('a card with nothing to suggest', () => {
  it('is answered by choosing a category, with no second button', async () => {
    const user = userEvent.setup()
    mockApi.post.mockResolvedValue({ updated: 1, reevaluated: [] })
    stubGet([bare(100, 'CHAI WALA')])
    await renderQueue('CHAI WALA')
    await user.type(screen.getByRole('combobox', { name: 'Choose a category' }), 'Transport{Enter}')
    await backOnTheMonth()
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/bulk-label', {
      transaction_ids: [100], label: { category: 'Transport', subcategory: null, tags: [] },
    })
  })
})

describe('the list of payees from the keyboard', () => {
  const names = ['SWIGGY', 'UBER', 'ZOMATO', 'OLA', 'CROMA', 'ZEPTO', 'MYNTRA']
  const many = () => names.map((name, i) => makeCard({
    annotation_id: 10 + i, transaction_id: 100 + i, raw_description: name, payee: name, confidence: 0.9,
  }))
  const yesOf = name => within(screen.getByRole('listitem', { name })).getByRole('button', { name: 'Yes' })
  async function openList(queue = many()) {
    waiting = queue.length
    stubGet(() => queue)
    renderPage()
    await screen.findByRole('region', { name: 'Waiting, by payee' })
    await act(async () => {})
  }

  it('puts the keyboard on the first row, and after each Yes on the next', async () => {
    const user = userEvent.setup()
    mockApi.post.mockResolvedValue({ updated: 1, reevaluated: [] })
    await openList()
    expect(yesOf('SWIGGY')).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(yesOf('UBER')).toHaveFocus())
    await user.keyboard('{Enter}')
    await waitFor(() => expect(yesOf('ZOMATO')).toHaveFocus())
    expect(mockApi.post).toHaveBeenCalledTimes(2)
  })

  it('sets the focused payee aside with S, and moves on', async () => {
    const user = userEvent.setup()
    mockApi.post.mockResolvedValue({ change_id: 'k' })
    await openList()
    await user.keyboard('s')
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/annotations/review-queue/skip', { transaction_id: 100 }))
    await waitFor(() => expect(yesOf('UBER')).toHaveFocus())
    expect(screen.queryByRole('listitem', { name: 'SWIGGY' })).toBeNull()
  })

  it('gives a reason only when it says something about the payee', async () => {
    const queue = many()
    queue[1] = { ...queue[1], suggestions: [{ category: 'Food', subcategory: null, reason: 'You chose this once for UBER' }] }
    await openList(queue)
    expect(screen.queryByText(/Best match for this kind of transaction/)).toBeNull()
    expect(screen.getByRole('listitem', { name: 'UBER' })).toHaveTextContent('You chose this once for UBER')
  })
})

describe('opened from a month for a transfer question', () => {
  it('shows that card first', async () => {
    const asked = uber({ txn_date: '2026-09-30', suggestions: [{ category: 'Transfers', subcategory: 'Self Transfer', reason: 'Same amount.', pair_with: 7, title: 'Moved to Beta, 1 Oct' }] })
    stubGet([makeCard({ txn_date: '2026-10-02' }), asked])
    render(
      <MemoryRouter initialEntries={['/check?pair=2026-09']}>
        <PrivacyProvider><ToastProvider><ReviewQueue /></ToastProvider></PrivacyProvider>
      </MemoryRouter>,
    )
    expect(await screen.findByRole('heading', { name: 'UBER' })).toBeInTheDocument()
    await act(async () => {})
  })
})
