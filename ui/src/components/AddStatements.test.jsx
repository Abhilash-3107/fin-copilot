import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react'
import { HashRouter } from '../test/router.jsx'

const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), upload: vi.fn() },
}))
const { pollJob } = vi.hoisted(() => ({ pollJob: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {}, pollAnnotationJob: pollJob }))
const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('../contexts/ToastContext.jsx', () => ({
  ToastProvider: ({ children }) => children,
  useToast: () => toast,
}))
const { jobCtx } = vi.hoisted(() => ({ jobCtx: { job: null, startAnnotation: null, watchJobs: null } }))
vi.mock('../contexts/AnnotationJobContext.jsx', () => ({
  useAnnotationJob: () => jobCtx,
}))

const { demoCtx } = vi.hoisted(() => ({ demoCtx: { sample: false, removable: false, mixed: false, hosted: false, refresh: vi.fn() } }))
vi.mock('../contexts/DemoDataContext.jsx', () => ({
  useDemoData: () => demoCtx,
}))

// What GET /statements and GET /accounts answer, so a test sets the ledger and not the URLs.
const { ledger } = vi.hoisted(() => ({ ledger: { statements: [], accounts: [], books: null, months: [], txns: {}, insights: null } }))
const serve = () => {
  ledger.statements = []
  ledger.accounts = []
  ledger.books = { months: [], accounts: [], transfers: [] }
  ledger.months = [{ month: '2026-09' }]
  ledger.txns = {}
  ledger.insights = { month: '2026-10', verdict: { money_out: 400 }, categories: [{ category: 'Food', net: 400 }], guesses: { money_out: 0, categories: {} }, breakdown: { extras: [] } }
  mockApi.get.mockImplementation(path => Promise.resolve(
    path.startsWith('/transactions?') ? ledger.txns[new URLSearchParams(path.split('?')[1]).get('statement_id')] ?? []
      : path.startsWith('/insights') ? ledger.insights
        : path === '/accounts/books' ? ledger.books : path === '/accounts' ? ledger.accounts : ledger.statements,
  ))
  window.location.hash = '#/add'
  window.history.replaceState(null, '', '#/add')
}

const reloadAppStatements = vi.fn()
vi.mock('../contexts/LedgerContext.jsx', () => ({
  useLedger: () => ({ months: ledger.months, reload: reloadAppStatements }),
}))
const { period, monthStates } = vi.hoisted(() => ({
  period: { month: null, setMonth: vi.fn() },
  monthStates: { reload: vi.fn() },
}))
vi.mock('../contexts/PeriodContext.jsx', () => ({ usePeriod: () => period }))
vi.mock('../contexts/MonthStatesContext.jsx', () => ({ useMonthStates: () => monthStates }))
const { privacy } = vi.hoisted(() => ({ privacy: { hidden: false } }))
vi.mock('../contexts/PrivacyContext.jsx', () => ({
  usePrivacy: () => privacy,
}))

const stmt = {
  id: 's1', bank_name: 'kotak', account_id: 'a1', account_label: 'Kotak savings',
  statement_month: '2026-07', balance_check: null,
  txn_count: 10, sorted_count: 2, uploaded_at: '2026-07-01T10:00:00',
}

const uploaded = (id, extra = {}) => ({
  id, bank_name: 'kotak', account_id: 'a1', account_label: 'Kotak savings', account_is_new: false,
  statement_month: '2026-07', warnings: [],
  transaction_count: 8, balance_check: { checked: 7, consistent: 7, balanced: true },
  sorting_job_id: `job-${id}`, ...extra,
})
// 8 rows: 5 by rules, 2 from history, 1 left undecided (no model).
const SORTED = {
  total_processed: 8, rule_matched: 5, rag_direct_annotated: 2, llm_annotated: 0,
  llm_failed: 1, low_confidence: 0, already_annotated: 0, ai_active: false, llm_error: null,
}

// What GET /statements says once sorting has ended: the one definition of sorted.
const ledgerRows = (...rows) => rows.map(([id, total, sorted]) => ({ ...stmt, id, txn_count: total, sorted_count: sorted }))

import { DevModeOn } from '../test/devMode.jsx'
import AddStatements from './AddStatements.jsx'
import { AddQueueProvider } from '../contexts/AddQueueContext.jsx'
import { announceUndone } from '../lib/undone.js'

const page = <AddQueueProvider><HashRouter><AddStatements /></HashRouter></AddQueueProvider>
const renderUpload = ({ devMode = false } = {}) => render(devMode ? <DevModeOn>{page}</DevModeOn> : page)


// A chosen file is sent at once, so a test that only looks at the screen lets that finish.
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })

const pdf = () => new File(['%PDF-1.4'], 'statement.pdf', { type: 'application/pdf' })

describe('AddStatements', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    jobCtx.job = null
    jobCtx.startAnnotation = vi.fn()
    jobCtx.watchJobs = vi.fn()
    pollJob.mockResolvedValue(SORTED)
    Object.assign(demoCtx, { sample: false, removable: false, mixed: false, hosted: false })
    serve()
    mockApi.upload.mockResolvedValue(uploaded('s1'))
  })

  it('clears the file input after a pick, so the same file can be picked again', async () => {
    ledger.statements = ledgerRows(['s1', 8, 7])
    const { container } = renderUpload()
    const input = container.querySelector('input[type=file]')
    // jsdom does not model a file input's path value, so record what the page
    // writes to it. A browser only fires "change" when that value differs, so
    // a stale path would swallow a re-pick of the same file after upload,
    // delete or Cancel - which is exactly what users hit.
    const writes = []
    Object.defineProperty(input, 'value', {
      configurable: true,
      get: () => '',
      set: v => { writes.push(v) },
    })

    fireEvent.change(input, { target: { files: [pdf()] } })
    expect(screen.getByText('statement.pdf')).toBeInTheDocument()
    expect(writes).toEqual([''])

    await waitFor(() => expect(mockApi.upload).toHaveBeenCalledTimes(1))
    await screen.findByText('7 categorised, 1 needs you')

    fireEvent.change(input, { target: { files: [pdf()] } })
    expect(writes).toEqual(['', ''])
    await waitFor(() => expect(mockApi.upload).toHaveBeenCalledTimes(2))
  })

  it('shows a statement\'s warnings on its own row', async () => {
    mockApi.upload.mockResolvedValueOnce(uploaded('s1', { warnings: ['2 rows had no date and were skipped.'] }))
    const { container } = renderUpload()
    fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
    const row = (await screen.findByText('statement.pdf')).closest('li')
    expect(await within(row).findByText('2 rows had no date and were skipped.')).toBeInTheDocument()
  })

  // The page lives under a HashRouter, so a plain href="/settings" opens the
  // dashboard; the links must go through the router and name the tab.
  it('tells you to remove sample data before adding a statement, and points at the bar', async () => {
    Object.assign(demoCtx, { sample: true, removable: true })
    const { container } = renderUpload()
    expect(await screen.findByText(/still has sample data/)).toBeInTheDocument()
    // One remove action per screen: the bar's. The notice only explains.
    expect(screen.queryByRole('button', { name: 'Remove sample data' })).not.toBeInTheDocument()
    // The zone says why it is off, in readable words, and looks off: a muted ground and
    // frame from tokens. The label carries no aria-disabled (the disabled input does that).
    const words = screen.getByText(/Remove the sample data to add your own statements/)
    expect(screen.queryByText(/Drop your bank statements here/)).not.toBeInTheDocument()
    const zone = words.closest('label')
    expect(zone).not.toHaveAttribute('aria-disabled')
    expect(zone.className).toMatch(/bg-raised/)
    expect(zone.className).toMatch(/cursor-not-allowed/)
    expect(zone.className).not.toMatch(/opacity-/)
    expect(words.className).not.toMatch(/opacity-/)
    const picker = container.querySelector('input[type="file"]')
    expect(picker).toBeDisabled()
    const open = vi.spyOn(picker, 'click')
    fireEvent.click(zone)
    expect(open).not.toHaveBeenCalled()
  })

  it('sends a file as soon as it is chosen, with no second button', async () => {
    const { container } = renderUpload()
    fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
    await waitFor(() => expect(mockApi.upload).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('button', { name: /^Add statement$/ })).not.toBeInTheDocument()
  })

  it('shows the three steps, and which one it is on', async () => {
    pollJob.mockReturnValue(new Promise(() => {}))
    const { container } = renderUpload()
    const steps = () => within(screen.getByRole('list', { name: 'Steps' })).getAllByRole('listitem')
    expect(steps().map(li => li.textContent)).toEqual([
      expect.stringContaining('Add statement'), expect.stringContaining('Categorise'), expect.stringContaining('Check'),
    ])
    expect(steps()[0]).toHaveAttribute('aria-current', 'step')
    fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
    await waitFor(() => expect(steps()[1]).toHaveAttribute('aria-current', 'step'))
  })

  describe('overlapping statements', () => {
    const drop = async () => {
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
      return (await screen.findByText('statement.pdf')).closest('li')
    }

    it('says how many payments were new and how many the ledger already had', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', {
        statement_month: '2026-10', period_start: '2026-10-05', period_end: '2026-11-15',
        printed_start: '2026-10-05', printed_end: '2026-11-15',
        rows_in_file: 42, rows_added: 18, rows_already_in: 24, transaction_count: 18,
      }))
      const row = await drop()
      await waitFor(() => expect(row).toHaveTextContent('5 Oct to 15 Nov - 18 new transactions, 24 already in your ledger - Balance checks out'))
    })

    it('uses the singular for one new payment', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { rows_in_file: 9, rows_added: 1, rows_already_in: 8, transaction_count: 1 }))
      const row = await drop()
      await waitFor(() => expect(row).toHaveTextContent('1 new transaction, 8 already in your ledger'))
    })

    it('says only what was added when nothing was already in', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { rows_in_file: 8, rows_added: 8, rows_already_in: 0 }))
      const row = await drop()
      await waitFor(() => expect(row).toHaveTextContent('8 transactions added'))
      expect(row).not.toHaveTextContent('already in your ledger')
    })

    it('shows the refusal of a file with nothing new as the server words it', async () => {
      mockApi.upload.mockRejectedValue(Object.assign(
        new Error('Nothing new: all 42 payments in this file are already in Kotak savings.'), { status: 409 },
      ))
      const row = await drop()
      await waitFor(() => expect(row).toHaveTextContent('Nothing new: all 42 payments in this file are already in Kotak savings.'))
      expect(row).not.toHaveTextContent("Couldn't read this file")
    })

  })

  describe('where an added statement went', () => {
    const drop = async () => {
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
      return (await screen.findByText('statement.pdf')).closest('li')
    }

    it('says it went into an existing account by name', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { account_label: 'Kotak savings', account_is_new: false }))
      const row = await drop()
      expect(await within(row).findByText('Added to Kotak savings')).toBeInTheDocument()
      expect(within(row).queryByRole('button', { name: 'Name it' })).not.toBeInTheDocument()
    })

    it('says how many transfers it paired with the other accounts, and nothing when none', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { account_label: 'SBI savings', account_is_new: false, transfers_paired: 2 }))
      const row = await drop()
      expect(await within(row).findByText('2 transfers paired with your other accounts')).toBeInTheDocument()
    })

    it('uses the singular for one transfer', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { account_label: 'SBI savings', account_is_new: false, transfers_paired: 1 }))
      const row = await drop()
      expect(await within(row).findByText('1 transfer paired with your other accounts')).toBeInTheDocument()
    })

    it('says nothing about transfers when none was paired', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { account_label: 'SBI savings', account_is_new: false, transfers_paired: 0 }))
      const row = await drop()
      await within(row).findByText('Added to SBI savings')
      expect(within(row).queryByText(/paired with your other accounts/)).not.toBeInTheDocument()
    })

    it('says a new account was made, and lets you name it right there with Enter', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { account_id: 'a9', account_label: 'Kotak ··4321', account_is_new: true }))
      mockApi.patch.mockResolvedValue({})
      const row = await drop()
      expect(await within(row).findByText(/Added to a new account, Kotak ··4321\./)).toBeInTheDocument()

      fireEvent.click(within(row).getByRole('button', { name: 'Name it' }))
      const input = within(row).getByRole('textbox', { name: 'Name this account' })
      expect(input).toHaveFocus()
      // The accounts list now knows the new name.
      ledger.accounts = [{ id: 'a9', account_label: 'Kotak savings', statement_count: 1, balance: null }]
      fireEvent.change(input, { target: { value: 'Kotak savings' } })
      fireEvent.keyDown(input, { key: 'Enter' })

      await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/accounts/a9', { name: 'Kotak savings' }))
      expect(await within(row).findByText(/Added to a new account, Kotak savings\./)).toBeInTheDocument()
      expect(within(row).queryByRole('textbox')).not.toBeInTheDocument()
      expect(within(row).queryByRole('button', { name: 'Name it' })).not.toBeInTheDocument()
      // Focus lands on the line that now says the name, not on the page.
      expect(within(row).getByText(/Added to a new account, Kotak savings\./)).toHaveFocus()
    })

    it('offers naming again once the name has been undone', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { account_id: 'a9', account_label: 'Kotak ··4321', account_is_new: true }))
      mockApi.patch.mockResolvedValue({})
      const row = await drop()
      fireEvent.click(await within(row).findByRole('button', { name: 'Name it' }))
      const input = within(row).getByRole('textbox', { name: 'Name this account' })
      ledger.accounts = [{ id: 'a9', account_label: 'Kotak savings', statement_count: 1, balance: null }]
      fireEvent.change(input, { target: { value: 'Kotak savings' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await within(row).findByText(/Added to a new account, Kotak savings\./)

      ledger.accounts = [{ id: 'a9', account_label: 'Kotak ··4321', statement_count: 1, balance: null }]
      await act(async () => announceUndone({ ids: ['c1'], transactions: [] }))
      expect(await within(row).findByRole('button', { name: 'Name it' })).toBeInTheDocument()
    })

    it('keeps Name it when a blank name is saved, and still puts focus on the line', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { account_id: 'a9', account_label: 'Kotak ··4321', account_is_new: true }))
      mockApi.patch.mockResolvedValue({})
      const row = await drop()
      fireEvent.click(await within(row).findByRole('button', { name: 'Name it' }))
      const input = within(row).getByRole('textbox', { name: 'Name this account' })
      fireEvent.change(input, { target: { value: '   ' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/accounts/a9', { name: '   ' }))
      expect(await within(row).findByRole('button', { name: 'Name it' })).toBeInTheDocument()
      expect(within(row).getByText(/Added to a new account, Kotak ··4321\./)).toHaveFocus()
    })

    it('offers no naming once the account has been named from the statement list', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { account_id: 'a9', account_label: 'Kotak ··4321', account_is_new: true }))
      ledger.accounts = [{ id: 'a9', account_label: 'Salary account', statement_count: 1, balance: null }]
      const row = await drop()
      expect(await within(row).findByText(/Added to a new account, Salary account\./)).toBeInTheDocument()
      expect(within(row).queryByRole('button', { name: 'Name it' })).not.toBeInTheDocument()
    })

    it('offers no naming when the account was named on the column form', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { account_id: 'a9', account_label: 'Salary account', account_is_new: true }))
      ledger.accounts = [{ id: 'a9', account_label: 'Salary account', name: 'Salary account', statement_count: 1, balance: null }]
      const row = await drop()
      expect(await within(row).findByText(/Added to a new account, Salary account\./)).toBeInTheDocument()
      expect(within(row).queryByRole('button', { name: 'Name it' })).not.toBeInTheDocument()
    })

    it('leaves the account as it was when naming is cancelled with Escape', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { account_id: 'a9', account_label: 'Kotak ··4321', account_is_new: true }))
      const row = await drop()
      fireEvent.click(await within(row).findByRole('button', { name: 'Name it' }))
      fireEvent.keyDown(within(row).getByRole('textbox', { name: 'Name this account' }), { key: 'Escape' })
      expect(within(row).queryByRole('textbox')).not.toBeInTheDocument()
      expect(within(row).getByRole('button', { name: 'Name it' })).toBeInTheDocument()
      expect(within(row).getByRole('button', { name: 'Name it' })).toHaveFocus()
      expect(mockApi.patch).not.toHaveBeenCalled()
    })

    it('does not take focus when the row is only drawn', async () => {
      mockApi.upload.mockResolvedValue(uploaded('s1', { account_id: 'a9', account_label: 'Kotak ··4321', account_is_new: true }))
      const row = await drop()
      await within(row).findByRole('button', { name: 'Name it' })
      expect(within(row).getByText(/Added to a new account/)).not.toHaveFocus()
      expect(within(row).getByRole('button', { name: 'Name it' })).not.toHaveFocus()
    })
  })

  describe('while it categorises', () => {
    const row = (id, extra = {}) => ({
      id, txn_date: '2026-10-02', payee: `Payee ${id}`, raw_description: `UPI/${id}`, amount: 100,
      debit_credit: 'debit', category: null, guess: false, ...extra,
    })

    it('shows each transaction once it has its category, and only then, as the job moves on', async () => {
      ledger.txns = { s1: [row('t1', { category: 'Food', guess: true }), row('t2')] }
      let tick
      pollJob.mockImplementation((_id, onProgress) => {
        tick = processed => onProgress({ status: 'running', processed, total: 2 })
        tick(1)
        return new Promise(() => {})
      })
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
      const list = await screen.findByRole('region', { name: 'From your statement' })
      expect(await within(list).findByText('Payee t1')).toBeInTheDocument()
      expect(within(list).getByText('Food?')).toBeInTheDocument()
      expect(within(list).queryByText('Payee t2')).not.toBeInTheDocument()
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Categorising October')
      expect(screen.getByRole('list', { name: 'Steps' })).toHaveTextContent('8 transactions found')
      expect(screen.getByRole('list', { name: 'Steps' })).toHaveTextContent('1 of 8 done')

      ledger.txns = { s1: [row('t1', { category: 'Food', guess: true }), row('t2', { category: 'Fuel' })] }
      act(() => tick(2))
      expect(await within(list).findByText('Payee t2')).toBeInTheDocument()
      // The newest is on top.
      expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent('Payee t2')
    })

    it('lands on the month that holds most of the statement, saying what was added', async () => {
      ledger.txns = { s1: [row('t1', { txn_date: '2026-09-29' }), row('t2'), row('t3')] }
      mockApi.upload.mockResolvedValue(uploaded('s1', { rows_added: 3, account_is_new: true, transfers_paired: 1 }))
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
      await waitFor(() => expect(window.location.hash).toBe('#/month/2026-10'))
      expect(period.setMonth).toHaveBeenCalledWith('2026-10')
      expect(monthStates.reload).toHaveBeenCalled()
      expect(window.history.state.usr.added).toMatchObject({ transactions: 3, transfers: 1, account: { id: 'a1', label: 'Kotak savings' }, already: 0, unchecked: false, pending: 0, failed: [] })
    })

    it.each([
      ['a warning on the file', { warnings: ['2 rows were left out'] }, {}],
      ['a balance that does not add up', { balance_check: { checked: 7, consistent: 5, balanced: false } }, {}],
      ['no model and something left', {}, { ai_active: false }],
    ])('stays on the screen for %s, with the way to the month', async (_name, statement, result) => {
      ledger.statements = ledgerRows(['s1', 8, 7])
      mockApi.upload.mockResolvedValue(uploaded('s1', statement))
      pollJob.mockResolvedValue({ ...SORTED, ai_active: true, ...result })
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
      expect(await screen.findByRole('button', { name: 'See the month' })).toBeInTheDocument()
      expect(window.location.hash).toBe('#/add')
      expect(screen.getByRole('link', { name: 'Check it' })).toHaveAttribute('href', '#/check')
    })
  })

  describe('before the first upload', () => {
    it('is one drop area, with what can be added folded away', async () => {
      renderUpload()
      await waitFor(() => expect(mockApi.get).toHaveBeenCalled())
      expect(screen.getByText('Drop your statement here')).toBeInTheDocument()
      expect(screen.getByText('What can be added?').closest('details')).not.toHaveAttribute('open')
      expect(screen.getByText(/Statements from any bank/)).toBeInTheDocument()
      expect(screen.getByText(/running-balance column/)).toBeInTheDocument()
      expect(screen.getByText(/Password-protected PDFs/)).toBeInTheDocument()
      expect(screen.getByText(
        /Your statement stays on this computer\. If you connect an online AI model in Settings, each transaction.s date, amount, description and note are sent to it for categorising, along with a few similar ones you have already categorised\./,
      )).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute('href', '#/month')
    })

    it('offers the demo data on an empty ledger only, and no way back to a month there is none of', async () => {
      ledger.months = []
      mockApi.post.mockResolvedValue({ transactions: 40, months: 4 })
      renderUpload()
      expect(screen.queryByRole('link', { name: 'Cancel' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Try it with sample data' }))
      await waitFor(() => expect(window.location.hash).toBe('#/month'))
      expect(mockApi.post).toHaveBeenCalledWith('/data/demo')
      expect(demoCtx.refresh).toHaveBeenCalled()
      expect(toast).toHaveBeenCalledWith('Demo loaded: 40 transactions across 4 months', 'success', 5000)
    })

    it('gives way to the files once some are chosen', async () => {
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
      expect(screen.queryByText(/Statements from any bank/)).not.toBeInTheDocument()
      await settle()
    })
  })

  describe('several files', () => {
    const named = name => new File(['%PDF-1.4'], name, { type: 'application/pdf' })

    it('lets the picker take several files', async () => {
      const { container } = renderUpload()
      expect(container.querySelector('input[type=file]').multiple).toBe(true)
      await settle()
    })

    it('uploads them one after another, each with its own result and a sorted summary', async () => {
      ledger.statements = ledgerRows(['s1', 8, 7], ['s2', 8, 8])
      mockApi.upload
        .mockResolvedValueOnce(uploaded('s1'))
        .mockResolvedValueOnce(uploaded('s2', { account_id: 'a2', account_label: 'HDFC ··5678', account_is_new: true }))
      pollJob
        .mockResolvedValueOnce(SORTED)
        .mockResolvedValueOnce({ ...SORTED, rule_matched: 6, rag_direct_annotated: 2, llm_failed: 0 })
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [named('a.pdf'), named('b.pdf')] } })
      expect(screen.getByText('a.pdf')).toBeInTheDocument()
      expect(screen.getByText('b.pdf')).toBeInTheDocument()


      expect(await screen.findByText('7 categorised, 1 needs you')).toBeInTheDocument()
      expect(await screen.findByText('8 categorised, 0 need you')).toBeInTheDocument()
      expect(mockApi.upload).toHaveBeenCalledTimes(2)
      expect(mockApi.upload.mock.calls[0][1].get('file').name).toBe('a.pdf')
      expect(mockApi.upload.mock.calls[1][1].get('file').name).toBe('b.pdf')
      // Each row reports what went in and the balance check.
      expect(screen.getAllByText(/8 transactions added/)).toHaveLength(2)
      expect(screen.getAllByText(/Balance checks out/)).toHaveLength(2)
    })

    it('keeps a drop in progress when more files are picked mid-drop', async () => {
      let finishFirst
      mockApi.upload
        .mockImplementationOnce(() => new Promise(resolve => { finishFirst = () => resolve(uploaded('s1')) }))
        .mockResolvedValueOnce(uploaded('s2'))
      pollJob.mockReturnValue(new Promise(() => {}))
      const { container } = renderUpload()
      const input = container.querySelector('input[type=file]')
      fireEvent.change(input, { target: { files: [named('a.pdf'), named('b.pdf')] } })
      expect(await screen.findByText('Reading the statement…')).toBeInTheDocument()

      // A third file is picked while a.pdf is being read and b.pdf waits its turn.
      fireEvent.change(input, { target: { files: [named('c.pdf')] } })
      expect(screen.getByText('a.pdf')).toBeInTheDocument()
      expect(screen.getByText('c.pdf')).toBeInTheDocument()

      finishFirst()
      // The drop carries on: b.pdf is still uploaded, and a.pdf shows its sorting.
      await waitFor(() => expect(mockApi.upload).toHaveBeenCalledTimes(2))
      expect(screen.getByText('a.pdf')).toBeInTheDocument()
      expect(screen.getByText('b.pdf')).toBeInTheDocument()
      expect(screen.getAllByText(/Waiting to categorise|Getting started/).length).toBeGreaterThan(0)
    })

    it('lets only finished files make way for a new pick', async () => {
      ledger.statements = ledgerRows(['s1', 8, 7])
      const { container } = renderUpload()
      const input = container.querySelector('input[type=file]')
      fireEvent.change(input, { target: { files: [named('a.pdf')] } })
      await screen.findByText('7 categorised, 1 needs you')
      fireEvent.change(input, { target: { files: [named('b.pdf')] } })
      expect(screen.queryByText('a.pdf')).not.toBeInTheDocument()
      expect(screen.getByText('b.pdf')).toBeInTheDocument()
      await settle()
    })

    it('keeps going when one file fails, says why, and lets that file be retried', async () => {
      ledger.statements = ledgerRows(['s1', 8, 7], ['s2', 8, 7])
      mockApi.upload
        .mockRejectedValueOnce(Object.assign(new Error('This PDF is password-protected. Enter its password and add it again.'), { status: 422 }))
        .mockResolvedValueOnce(uploaded('s2'))
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [named('locked.pdf'), named('open.pdf')] } })

      expect(await screen.findByText(/Couldn't read this file\. This PDF is password-protected/)).toBeInTheDocument()
      expect(await screen.findByText('7 categorised, 1 needs you')).toBeInTheDocument()
      expect(mockApi.upload).toHaveBeenCalledTimes(2)

      // Enter the password and try again: only the failed file goes up.
      mockApi.upload.mockResolvedValueOnce(uploaded('s1'))
      fireEvent.change(screen.getByPlaceholderText(/Password/), { target: { value: 'hunter2' } })
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(mockApi.upload).toHaveBeenCalledTimes(3))
      const retry = mockApi.upload.mock.calls[2][1]
      expect(retry.get('file').name).toBe('locked.pdf')
      expect(retry.get('password')).toBe('hunter2')
      // Still the same upload to the server; the other file is one of its own.
      const ids = mockApi.upload.mock.calls.map(([, form]) => form.get('upload_id'))
      expect(ids[2]).toBeTruthy()
      expect(ids.filter(id => id === ids[2])).toHaveLength(2)
      expect(new Set(ids).size).toBe(2)
    })

    it('refuses a file that is not a PDF before anything is uploaded', async () => {
      const { container } = renderUpload()
      const txt = new File(['hello'], 'notes.txt', { type: 'text/plain' })
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [txt, named('ok.pdf')] } })

      expect(screen.getByRole('alert')).toHaveTextContent("notes.txt isn't a PDF")
      expect(screen.queryByText('notes.txt', { selector: 'span' })).not.toBeInTheDocument()
      // The PDF next to it is still taken.
      expect(screen.getByText('ok.pdf')).toBeInTheDocument()
      await waitFor(() => expect(mockApi.upload).toHaveBeenCalledTimes(1))
    })

    it('keeps the refusal on screen while the PDFs go up, until the next pick', async () => {
      const { container } = renderUpload()
      const input = container.querySelector('input[type=file]')
      const txt = new File(['hello'], 'notes.txt', { type: 'text/plain' })
      fireEvent.change(input, { target: { files: [txt, named('ok.pdf')] } })
      await waitFor(() => expect(mockApi.upload).toHaveBeenCalledTimes(1))
      expect(screen.getByRole('alert')).toHaveTextContent("notes.txt isn't a PDF")

      // The next pick replaces it: with only PDFs there is nothing to refuse.
      fireEvent.change(input, { target: { files: [named('next.pdf')] } })
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await settle()
    })

    it('refuses a dropped non-PDF the same way', async () => {
      const { container } = renderUpload()
      const zone = container.querySelector('input[type=file]').parentElement
      const txt = new File(['hello'], 'notes.txt', { type: 'text/plain' })
      fireEvent.drop(zone, { dataTransfer: { files: [txt] } })
      expect(screen.getByRole('alert')).toHaveTextContent("notes.txt isn't a PDF")
      expect(mockApi.upload).not.toHaveBeenCalled()
      await settle()
    })
  })

  describe('sorting starts by itself', () => {
    it('reports what the statements table says, not the job counters', async () => {
      // The job counted 7 of 8 as decided, but by the review bar Check uses
      // only 5 are sorted: the page must agree with the table and the queue.
      ledger.statements = ledgerRows(['s1', 8, 5])
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
      expect(await screen.findByText('5 categorised, 3 need you', { selector: 'p' })).toBeInTheDocument()
    })

    it('shows progress and then the outcome without a click on anything else', async () => {
      ledger.statements = ledgerRows(['s1', 8, 7])
      let finish
      pollJob.mockImplementation((_id, onProgress) => {
        onProgress({ status: 'running', processed: 3, total: 8 })
        return new Promise(r => { finish = r })
      })
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })

      expect(await screen.findByText('Categorising 3 of 8')).toBeInTheDocument()
      // The floating progress card is pointed at the job the server started.
      expect(jobCtx.watchJobs).toHaveBeenCalled()
      expect(mockApi.post).not.toHaveBeenCalled()
      expect(jobCtx.startAnnotation).not.toHaveBeenCalled()

      finish(SORTED)
      expect(await screen.findByText('7 categorised, 1 needs you')).toBeInTheDocument()
    })

    it('says a job waiting behind another is waiting', async () => {
      pollJob.mockImplementation((_id, onProgress) => {
        onProgress({ status: 'queued', processed: 0, total: 0 })
        return new Promise(() => {})
      })
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
      expect(await screen.findByText('Waiting to categorise')).toBeInTheDocument()
    })

    it('says plainly when no model is connected, with the way to Settings', async () => {
      ledger.statements = ledgerRows(['s1', 8, 7])
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
      expect(await screen.findByText(/No model is connected/)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: /Settings › Categorising/ }).getAttribute('href')).toBe('#/settings/categorising')
    })

    it('says when the model stopped answering partway, with the way to Settings', async () => {
      pollJob.mockResolvedValue({ ...SORTED, ai_active: true, llm_error: 'connection refused' })
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
      expect(await screen.findByText(/Your AI model stopped answering/)).toBeInTheDocument()
      expect(screen.queryByText(/connection refused/)).not.toBeInTheDocument()
      expect(screen.getByRole('link', { name: /Settings › Categorising/ }).getAttribute('href')).toBe('#/settings/categorising')
    })

    it('counts only what was categorised when categorising stops, and ends the reason once', async () => {
      pollJob.mockImplementation((_id, onProgress) => {
        onProgress({ status: 'running', processed: 1, total: 8 })
        return Promise.reject(new Error("Unomic isn't answering."))
      })
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
      expect(await screen.findByText(
        "Categorising stopped (Unomic isn't answering). Use Categorise again on Statements.")).toBeInTheDocument()
      const steps = screen.getByRole('list', { name: 'Steps' })
      expect(steps).toHaveTextContent('1 of 8 done')
      expect(steps).not.toHaveTextContent('8 of 8 done')
    })

    it('lands on the month of the statement after a reload, and claims nothing added', async () => {
      ledger.txns = { s1: [{ id: 't1', txn_date: '2026-10-03', amount: 40, debit_credit: 'debit', raw_description: 'X', category: 'Food' }] }
      jobCtx.job = { id: 'j1', kind: 'annotate', statement_id: 's1', status: 'running', processed: 1, total: 8 }
      const { rerender } = renderUpload()
      await screen.findByText('1 of 8 done')
      await settle()
      jobCtx.job = null
      rerender(<AddQueueProvider><HashRouter><AddStatements /></HashRouter></AddQueueProvider>)
      await waitFor(() => expect(window.location.hash).toBe('#/month/2026-10'))
      expect(period.setMonth).toHaveBeenCalledWith('2026-10')
      expect(window.history.state?.usr ?? null).toBeNull()
    })

    it('reports a sorting job that failed, and keeps the statement', async () => {
      pollJob.mockRejectedValue(new Error('Went stale without a worker'))
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [pdf()] } })
      expect(await screen.findByText(/Categorising stopped/)).toBeInTheDocument()
      expect(screen.getByText(/8 transactions added/)).toBeInTheDocument()
    })
  })
})

describe('AddStatements with spreadsheets', () => {
  const csv = (name = 'export.csv') => new File(['When,What,Moved,Left'], name, { type: 'text/csv' })
  const asked = (extra = {}) => ({
    detail: "We couldn't tell which column is which. Check the columns, and choose the account.",
    needs: ['mapping', 'account'],
    columns: ['When', 'What', 'Moved', 'Left'],
    preview: [['2026-10-02', 'UPI/SWIGGY/1', '-540.00', '51460.00']],
    guess: { date: 0, description: 1, amount: 2, balance: 3 },
    parsed: { rows: [{ date: '2026-10-02', description: 'UPI/SWIGGY/1', amount: 540, direction: 'debit', balance: 51460 }], error: null },
    accounts: [{ id: 'a1', account_label: 'Kotak savings' }],
    ...extra,
  })
  const refusal = (body, status = 422) => Object.assign(new Error(body.detail), { status, body })

  beforeEach(() => {
    vi.clearAllMocks()
    jobCtx.job = null
    jobCtx.startAnnotation = vi.fn()
    jobCtx.watchJobs = vi.fn()
    pollJob.mockResolvedValue(SORTED)
    Object.assign(demoCtx, { sample: false, removable: false, mixed: false, hosted: false })
    serve()
  })

  it('takes a CSV, an XLSX and an XLS, and says what else can be added', async () => {
    pollJob.mockReturnValue(new Promise(() => {}))
    mockApi.upload.mockReturnValue(new Promise(() => {}))
    const { container } = renderUpload()
    expect(container.querySelector('input[type=file]')).toHaveAttribute('accept', expect.stringContaining('.xlsx'))
    expect(screen.getByText(/Spreadsheets \(CSV, XLSX, XLS\) from any bank/)).toBeInTheDocument()
    fireEvent.change(container.querySelector('input[type=file]'), {
      target: { files: [csv('a.csv'), new File(['x'], 'b.XLSX'), new File(['x'], 'c.xls')] },
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('a.csv')).toBeInTheDocument()
    expect(screen.getByText('b.XLSX')).toBeInTheDocument()
    expect(screen.getByText('c.xls')).toBeInTheDocument()
    await settle()
  })

  it('refuses anything else in the same words', async () => {
    const { container } = renderUpload()
    fireEvent.change(container.querySelector('input[type=file]'), {
      target: { files: [new File(['x'], 'photo.png', { type: 'image/png' })] },
    })
    expect(screen.getByRole('alert')).toHaveTextContent("photo.png isn't a PDF, CSV, XLSX or XLS file. Only those can be added.")
    
    await settle()
  })

  it('asks on the file\'s own row, then sends the same file again with the answer', async () => {
    mockApi.upload
      .mockRejectedValueOnce(refusal(asked()))
      .mockResolvedValue(uploaded('s9', { rows_added: 6, rows_already_in: 0 }))
    const { container } = renderUpload()
    const file = csv()
    fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [file] } })

    const form = await screen.findByRole('group', { name: 'Check what each column is' })
    expect(within(form).getByRole('combobox', { name: 'What column Moved holds' })).toHaveValue('amount')
    expect(mockApi.upload).toHaveBeenCalledTimes(1)

    fireEvent.change(within(form).getByLabelText('Account'), { target: { value: 'a1' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Add this statement' }))
    await screen.findByText(/6 transactions added/)
    const [path, sent] = mockApi.upload.mock.calls.at(-1)
    expect(path).toBe('/statements/upload')
    expect(sent.get('file')).toBe(file)
    expect(sent.get('account_id')).toBe('a1')
    expect(JSON.parse(sent.get('mapping'))).toEqual({ date: 0, description: 1, amount: 2, balance: 3 })
    expect(screen.queryByRole('group', { name: 'Check what each column is' })).not.toBeInTheDocument()
  })

  it('keeps the form open, with the reason, when the answer was not enough', async () => {
    mockApi.upload
      .mockRejectedValueOnce(refusal(asked()))
      .mockRejectedValueOnce(Object.assign(new Error('The running balance doesn\'t add up at row 4.'), { status: 422, body: {} }))
    const { container } = renderUpload()
    fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [csv()] } })
    const form = await screen.findByRole('group', { name: 'Check what each column is' })
    fireEvent.change(within(form).getByLabelText('Account'), { target: { value: 'a1' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Add this statement' }))
    expect(await within(form).findByText("The running balance doesn't add up at row 4.")).toBeInTheDocument()
    expect(within(form).getByLabelText('Account')).toHaveValue('a1')
  })

  it('leaves the file out on Cancel, and nothing was sent but the first try', async () => {
    mockApi.upload.mockRejectedValueOnce(refusal(asked()))
    const { container } = renderUpload()
    fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [csv()] } })
    const form = await screen.findByRole('group', { name: 'Check what each column is' })
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('export.csv')).not.toBeInTheDocument()
    expect(mockApi.upload).toHaveBeenCalledTimes(1)
  })

  it('holds a copy that matches nothing and adds it only when told to', async () => {
    mockApi.upload
      .mockRejectedValueOnce(refusal({
        detail: 'This file covers days Kotak savings already has, and all 8 of its payments on those days match nothing there.',
        needs: ['overlap'], overlap: { rows_in_overlap: 8, unmatched: 8, account_label: 'Kotak savings' },
      }))
      .mockResolvedValue(uploaded('s9'))
    const { container } = renderUpload()
    fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [csv()] } })
    expect(await screen.findByRole('alert')).toHaveTextContent('match nothing there')
    fireEvent.click(screen.getByRole('button', { name: 'Add it anyway' }))
    await screen.findByText(/8 transactions added/)
    expect(mockApi.upload.mock.calls.at(-1)[1].get('confirm_overlap')).toBe('true')
  })

  const held = {
    detail: 'This file covers days Kotak savings already has, and all 8 of its payments on those days match nothing there.',
    needs: ['overlap'], overlap: { rows_in_overlap: 8, unmatched: 8, account_label: 'Kotak savings' },
    account_id: 'a1', accounts: [{ id: 'a1', account_label: 'Kotak savings' }, { id: 'a2', account_label: 'SBI savings' }],
  }

  it('Add it anyway after the form still sends the columns and the account it was given', async () => {
    mockApi.upload
      .mockRejectedValueOnce(refusal(asked()))
      .mockRejectedValueOnce(refusal(held))
      .mockResolvedValue(uploaded('s9'))
    const { container } = renderUpload()
    fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [csv()] } })
    const form = await screen.findByRole('group', { name: 'Check what each column is' })
    fireEvent.change(within(form).getByLabelText('Account'), { target: { value: 'a1' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Add this statement' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Add it anyway' }))
    await screen.findByText(/8 transactions added/)
    const sent = mockApi.upload.mock.calls.at(-1)[1]
    expect(sent.get('confirm_overlap')).toBe('true')
    expect(sent.get('account_id')).toBe('a1')
    expect(JSON.parse(sent.get('mapping'))).toEqual({ date: 0, description: 1, amount: 2, balance: 3 })
  })

  it('another account chosen on the held notice replaces the one sent before', async () => {
    mockApi.upload
      .mockRejectedValueOnce(refusal(asked()))
      .mockRejectedValueOnce(refusal(held))
      .mockResolvedValue(uploaded('s9'))
    const { container } = renderUpload()
    fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [csv()] } })
    const form = await screen.findByRole('group', { name: 'Check what each column is' })
    fireEvent.change(within(form).getByLabelText('Account'), { target: { value: '__new__' } })
    fireEvent.change(within(form).getByLabelText('Name for the new account'), { target: { value: 'Old' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Add this statement' }))
    fireEvent.click(await screen.findByRole('button', { name: 'This is another account' }))
    fireEvent.change(screen.getByLabelText('Account'), { target: { value: 'a2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add to this account' }))
    await screen.findByText(/8 transactions added/)
    const sent = mockApi.upload.mock.calls.at(-1)[1]
    expect(sent.get('account_id')).toBe('a2')
    expect(sent.get('new_account_name')).toBeNull()
    expect(sent.get('confirm_overlap')).toBeNull()
    expect(JSON.parse(sent.get('mapping'))).toEqual({ date: 0, description: 1, amount: 2, balance: 3 })
  })

  it('an account-less held file lands after the form and Add it anyway, with nothing else asked', async () => {
    // A truncated export: no balance, no number. The form asks for the account, then the hold.
    mockApi.upload
      .mockRejectedValueOnce(refusal(asked({ needs: ['account'], detail: 'Which account is this file from?' })))
      .mockRejectedValueOnce(refusal(held))
      .mockResolvedValue(uploaded('s9'))
    const { container } = renderUpload()
    fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [csv()] } })
    const form = await screen.findByRole('group', { name: 'Which account is this file from?' })
    fireEvent.change(within(form).getByLabelText('Account'), { target: { value: 'a1' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Add this statement' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Add it anyway' }))
    await screen.findByText(/8 transactions added/)
    expect(mockApi.upload).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('group', { name: /account/ })).not.toBeInTheDocument()
  })

  describe('keyboard focus when a file is left out', () => {
    it('the held notice starts on Leave it out; Escape moves focus to the drop zone', async () => {
      mockApi.upload.mockRejectedValueOnce(refusal(held))
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [csv()] } })
      const leave = await screen.findByRole('button', { name: 'Leave it out' })
      await waitFor(() => expect(leave).toHaveFocus())
      fireEvent.keyDown(leave, { key: 'Escape' })
      await waitFor(() => expect(screen.getByLabelText('Choose a file')).toHaveFocus())
      expect(document.body).not.toHaveFocus()
    })

    it('leaving out one of two files moves focus to the next row', async () => {
      mockApi.upload.mockRejectedValue(refusal(asked()))
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [csv('one.csv'), csv('two.csv')] } })
      const forms = await screen.findAllByRole('group', { name: 'Check what each column is' })
      fireEvent.click(within(forms[0]).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.getByText('two.csv').closest('li')).toHaveFocus())
    })

    it('the row that takes focus shows a focus ring for a keyboard user', async () => {
      mockApi.upload.mockRejectedValue(refusal(asked()))
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [csv('one.csv'), csv('two.csv')] } })
      const forms = await screen.findAllByRole('group', { name: 'Check what each column is' })
      fireEvent.click(within(forms[0]).getByRole('button', { name: 'Cancel' }))
      const row = screen.getByText('two.csv').closest('li')
      await waitFor(() => expect(row).toHaveFocus())
      expect(row.className).toContain('focus-visible:outline')
    })

    it('Remove on a file that did not go in moves focus to the drop zone when it was the last', async () => {
      mockApi.upload.mockRejectedValueOnce(Object.assign(new Error('Unreadable'), { status: 422 }))
      const { container } = renderUpload()
      fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [csv()] } })
      fireEvent.click(await screen.findByRole('button', { name: 'Remove export.csv' }))
      await waitFor(() => expect(screen.getByLabelText('Choose a file')).toHaveFocus())
    })

    it('the drop zone is a real file input with the zone as its label, so a keyboard reaches it and opens the picker', async () => {
      const { container } = renderUpload()
      const picker = container.querySelector('input[type=file]')
      // Wrapped by the zone (a click anywhere on the zone is a click on it),
      // and hidden by size, not by display, so it keeps its place in the tab order.
      expect(screen.getByLabelText('Choose a file')).toBe(picker)
      expect(picker.closest('label')).toHaveTextContent('Drop your statement here')
      expect(picker.className).toContain('sr-only')
      expect(picker.className).not.toMatch(/\bhidden\b/)
      picker.focus()
      expect(picker).toHaveFocus()
      await settle()
    })
  })

  it('a refusal without a question still reads as a failure on the row', async () => {
    mockApi.upload.mockRejectedValueOnce(Object.assign(new Error('Nothing new: all 8 payments in this file are already in Kotak savings.'), { status: 409 }))
    const { container } = renderUpload()
    fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [csv()] } })
    expect(await screen.findByText(/Nothing new/)).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: /column/ })).not.toBeInTheDocument()
  })

  it('says when a file had no running balance to check', async () => {
    mockApi.upload.mockResolvedValue(uploaded('s9', { balance_check: { checked: 0, consistent: 0, balanced: true } }))
    const { container } = renderUpload()
    fireEvent.change(container.querySelector('input[type=file]'), { target: { files: [csv()] } })
    expect(await screen.findByText(/No running balance in this file, so it could not be checked/)).toBeInTheDocument()
  })

  describe('files chosen and then left behind', () => {
    const pick = (container, ...files) => fireEvent.change(container.querySelector('input[type=file]'), { target: { files } })
    const named = name => new File(['%PDF-1.4'], name, { type: 'application/pdf' })
    const app = show => <AddQueueProvider><HashRouter>{show ? <AddStatements /> : <p>Elsewhere</p>}</HashRouter></AddQueueProvider>

    it('are still sent, every one of them, after the page is left', async () => {
      let first
      mockApi.upload.mockImplementationOnce(() => new Promise(resolve => { first = resolve })).mockResolvedValue(uploaded('s2'))
      const view = render(app(true))
      pick(view.container, named('a.pdf'), named('b.pdf'), named('c.pdf'))
      await waitFor(() => expect(mockApi.upload).toHaveBeenCalledTimes(1))
      view.rerender(app(false))
      await act(async () => { first(uploaded('s1')) })
      await waitFor(() => expect(mockApi.upload).toHaveBeenCalledTimes(3))
      await settle()
    })

    it('ask before the tab is closed, and not once all are sent', async () => {
      let first
      mockApi.upload.mockImplementationOnce(() => new Promise(resolve => { first = resolve }))
      const { container } = render(app(true))
      const closing = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented }
      expect(closing()).toBe(false)
      pick(container, named('a.pdf'))
      await waitFor(() => expect(mockApi.upload).toHaveBeenCalled())
      expect(closing()).toBe(true)
      await act(async () => { first(uploaded('s1')) })
      await waitFor(() => expect(closing()).toBe(false))
      await settle()
    })

    it('are not shown again on the next visit, once their result was seen', async () => {
      mockApi.upload.mockRejectedValue(Object.assign(new Error('Nothing new: all of it is already here.'), { status: 409 }))
      const view = render(app(true))
      pick(view.container, named('a.pdf'))
      expect(await screen.findByText('Nothing new: all of it is already here.')).toBeInTheDocument()
      // Sending it again cannot help.
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      view.rerender(app(false))
      view.rerender(app(true))
      expect(screen.queryByText('a.pdf')).toBeNull()
      await settle()
    })
  })

  describe('after a reload while it categorises', () => {
    it('shows the running job, not an empty drop area', async () => {
      jobCtx.job = { id: 'j1', kind: 'annotate', status: 'running', processed: 3, total: 8, statement_id: 's1' }
      ledger.txns = { s1: [{ id: 't1', txn_date: '2026-10-02', amount: 40, debit_credit: 'debit', payee: 'Payee t1', category: 'Food' }] }
      renderUpload()
      expect(await screen.findByText('Payee t1')).toBeInTheDocument()
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Categorising October')
      expect(screen.getByRole('list', { name: 'Steps' })).toHaveTextContent('3 of 8 done')
      expect(screen.queryByText('Drop your statement here')).toBeNull()
      expect(screen.getByRole('button', { name: 'Go to the month now' })).toBeInTheDocument()
    })

    it('says it is still working when nothing has moved for twenty seconds', async () => {
      vi.useFakeTimers()
      try {
        jobCtx.job = { id: 'j1', kind: 'annotate', status: 'running', processed: 3, total: 8, statement_id: 's1' }
        renderUpload()
        await act(() => vi.advanceTimersByTimeAsync(19_000))
        expect(screen.queryByText(/Still working/)).toBeNull()
        await act(() => vi.advanceTimersByTimeAsync(2_000))
        expect(screen.getByText(/Still working/)).toBeInTheDocument()
      } finally {
        vi.useRealTimers()
      }
    })
  })
})
