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
const { ledger } = vi.hoisted(() => ({ ledger: { statements: [], accounts: [], books: null } }))
const serve = () => {
  ledger.statements = []
  ledger.accounts = []
  ledger.books = { months: [], accounts: [], transfers: [] }
  mockApi.get.mockImplementation(path => Promise.resolve(
    path === '/accounts/books' ? ledger.books : path === '/accounts' ? ledger.accounts : ledger.statements,
  ))
}

const reloadAppStatements = vi.fn()
vi.mock('../contexts/LedgerContext.jsx', () => ({
  useLedger: () => ({ reload: reloadAppStatements }),
}))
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


import { DevModeOn } from '../test/devMode.jsx'
import Upload from './Upload.jsx'

const renderUpload = ({ devMode = false } = {}) => render(
  devMode ? <DevModeOn><HashRouter><Upload /></HashRouter></DevModeOn> : <HashRouter><Upload /></HashRouter>,
)



const categoriseAgain = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
  // In act: the run the choice starts answers before the test looks again.
  await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Categorise again' })) })
}

describe('Upload', () => {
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

  it("Categorise again runs through the job flow and shows that run's result", async () => {
    ledger.statements = [stmt]
    jobCtx.startAnnotation.mockResolvedValue({
      total_processed: 8, rule_matched: 5, rag_direct_annotated: 1, llm_annotated: 2,
      llm_failed: 0, low_confidence: 0, already_annotated: 2, ai_active: true, llm_error: null,
    })
    renderUpload()
    await categoriseAgain()
    await waitFor(() => expect(jobCtx.startAnnotation).toHaveBeenCalledWith({ statement_id: 's1' }))
    expect(await screen.findByText('Categorised: 8')).toBeInTheDocument()
    expect(screen.queryByText(/Figured out by AI|Matched by rules|Matched from history/)).not.toBeInTheDocument()
    expect(mockApi.post).not.toHaveBeenCalledWith('/annotations/auto-annotate', expect.anything())
  })

  it('says which stage sorted how many only in dev mode', async () => {
    ledger.statements = [stmt]
    jobCtx.startAnnotation.mockResolvedValue({
      total_processed: 8, rule_matched: 5, rag_direct_annotated: 1, llm_annotated: 2,
      llm_failed: 0, low_confidence: 0, already_annotated: 2, ai_active: true, llm_error: null,
    })
    renderUpload({ devMode: true })
    await categoriseAgain()
    expect(await screen.findByText('Figured out by AI: 2')).toBeInTheDocument()
    expect(screen.getByText('Matched by rules: 5')).toBeInTheDocument()
  })

  it('counts as waiting what Check is waiting on', async () => {
    ledger.statements = [{ ...stmt, sorted_count: 6 }]
    renderUpload()
    expect(await screen.findByText('4 waiting in Check')).toBeInTheDocument()
  })

  it('every Categorise again waits while another run is tracked', async () => {
    ledger.statements = [stmt]
    jobCtx.job = { status: 'running', kind: 'reembed' }
    renderUpload()
    await categoriseAgain()
    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Categorise again' })).toHaveAttribute('aria-disabled', 'true')
    expect(jobCtx.startAnnotation).not.toHaveBeenCalled()
  })

  it('shows the provider error in the results panel', async () => {
    ledger.statements = [stmt]
    jobCtx.startAnnotation.mockResolvedValue({
      total_processed: 8, rule_matched: 5, llm_annotated: 0, llm_failed: 3,
      ai_active: true, llm_error: 'provider refused the request (HTTP 404)',
    })
    renderUpload()
    await categoriseAgain()
    expect(await screen.findByText(/Your AI model stopped answering, so this run stopped using it/))
      .toBeInTheDocument()
    // The provider's own words are for Test connection, not for this panel.
    expect(screen.queryByText(/HTTP 404/)).not.toBeInTheDocument()
  })

  // The page lives under a HashRouter, so a plain href="/settings" opens the
  // dashboard; the links must go through the router and name the tab.
  it('links to the Categorising view of Settings through the router', async () => {
    ledger.statements = [stmt]
    jobCtx.startAnnotation.mockResolvedValue({
      total_processed: 8, rule_matched: 5, llm_annotated: 0, llm_failed: 3,
      ai_active: true, llm_error: 'provider refused the request (HTTP 404)',
    })
    renderUpload()
    await categoriseAgain()
    const link = await screen.findByRole('link', { name: /Settings › Categorising/ })
    expect(link.getAttribute('href')).toBe('#/settings/categorising')
  })

  it('links to the Categorising view when AI is off', async () => {
    ledger.statements = [stmt]
    jobCtx.startAnnotation.mockResolvedValue({
      total_processed: 8, rule_matched: 5, llm_annotated: 0, llm_failed: 3,
      ai_active: false, llm_error: null,
    })
    renderUpload()
    await categoriseAgain()
    const link = await screen.findByRole('link', { name: /Settings › Categorising/ })
    expect(link.getAttribute('href')).toBe('#/settings/categorising')
  })

  it('shows no sample-data notice on a ledger without it', async () => {
    renderUpload()
    await waitFor(() => expect(mockApi.get).toHaveBeenCalled())
    expect(screen.queryByText(/still has sample data/)).not.toBeInTheDocument()
  })

  it('on the hosted demo does not tell you to remove sample data, and leaves the dropzone to the API', async () => {
    Object.assign(demoCtx, { sample: true, removable: false, hosted: true })
    const { container } = renderUpload()
    await waitFor(() => expect(mockApi.get).toHaveBeenCalled())
    expect(screen.queryByText(/still has sample data/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove sample data' })).not.toBeInTheDocument()
    expect(container.querySelector('.pointer-events-none')).toBeNull()
  })

  it('refreshes the sample-data status after deleting a statement', async () => {
    ledger.statements = [stmt]
    mockApi.delete.mockResolvedValue({})
    renderUpload()
    await screen.findByText('Kotak savings')
    fireEvent.click(screen.getByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mockApi.delete).toHaveBeenCalledWith('/statements/s1'))
    await waitFor(() => expect(demoCtx.refresh).toHaveBeenCalledTimes(1))
  })

  it('refreshes the sample-data status after resetting a statement', async () => {
    ledger.statements = [stmt]
    mockApi.delete.mockResolvedValue({})
    renderUpload()
    await screen.findByText('Kotak savings')
    fireEvent.click(screen.getByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start over' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    await waitFor(() => expect(mockApi.delete).toHaveBeenCalledWith('/statements/s1/data'))
    await waitFor(() => expect(demoCtx.refresh).toHaveBeenCalledTimes(1))
  })

  it('says what to look at in words, with only the trouble in the warning tone', async () => {
    ledger.statements = [
      { ...stmt, id: 's1', balance_check: { checked: 7, consistent: 7, balanced: true }, txn_count: 10, sorted_count: 10 },
      { ...stmt, id: 's2', account_label: 'HDFC credit card', balance_check: { checked: 7, consistent: 5, balanced: false }, txn_count: 10, sorted_count: 4 },
    ]
    renderUpload()
    const items = within(await screen.findByRole('list', { name: 'Statements in July 2026' })).getAllByRole('listitem')
    expect(items[0]).toHaveTextContent('10 transactions, balance checked')
    expect(within(items[0]).getByText('balance checked').className).not.toMatch(/text-warning/)
    expect(within(items[0]).getByText('All categorised')).toBeInTheDocument()
    expect(within(items[1]).getByText('balance does not add up')).toHaveClass('text-warning')
    expect(items[1]).toHaveTextContent('2 of 7 balance steps do not follow')
    expect(within(items[1]).getByText('6 waiting in Check')).toBeInTheDocument()
  })

  describe('the months', () => {
    const september = { ...stmt, id: 's0', statement_month: '2026-09' }

    it('lists them newest first and offers to add the one between two that has none', async () => {
      ledger.statements = [stmt, september]
      renderUpload()
      const months = (await screen.findByRole('heading', { name: 'Months you have added' })).closest('section')
      const rows = within(months).getAllByRole('listitem')
      expect(rows).toHaveLength(3)
      expect(rows[0]).toHaveTextContent('September')
      expect(rows[1]).toHaveTextContent('August')
      expect(rows[1]).toHaveTextContent('No statements for this month')
      expect(within(rows[1]).getByRole('link', { name: 'Add a statement for August 2026' }).getAttribute('href')).toBe('#/add')
      expect(rows[2]).toHaveTextContent('July')
    })

    it('shows the files of the month picked, the newest to begin with', async () => {
      ledger.statements = [stmt, september]
      renderUpload()
      expect(await screen.findByRole('list', { name: 'Statements in September 2026' })).toBeInTheDocument()
      const july = screen.getByRole('button', { name: /^July/ })
      expect(july).toHaveAttribute('aria-pressed', 'false')
      fireEvent.click(july)
      expect(july).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('list', { name: 'Statements in July 2026' })).toBeInTheDocument()
    })

    it('counts the transactions of each month as the server does', async () => {
      ledger.statements = [stmt]
      mockApi.get.mockImplementation(path => Promise.resolve(
        path === '/transactions/month-counts' ? { counts: { '2026-07': 7 } }
          : path === '/accounts/books' ? ledger.books : path === '/accounts' ? ledger.accounts : ledger.statements,
      ))
      renderUpload()
      await waitFor(() => expect(screen.getAllByText('7 transactions')).toHaveLength(2))
      expect(mockApi.get.mock.calls.filter(([path]) => path.startsWith('/transactions/'))).toEqual([['/transactions/month-counts']])
    })

    it('links to the transactions of the month, and of one account from its file', async () => {
      ledger.statements = [stmt]
      renderUpload()
      const see = await screen.findByRole('link', { name: 'See transactions' })
      expect(see.getAttribute('href')).toBe('#/transactions?month=2026-07')
      fireEvent.click(screen.getByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'See transactions' }))
      expect(window.location.hash).toBe('#/transactions?month=2026-07&account=a1')
      window.location.hash = ''
    })

    it('gives a statement without dates a row of its own, and no month to be missing', async () => {
      ledger.statements = [stmt, { ...stmt, id: 's9', account_label: 'Old export', statement_month: '' }]
      renderUpload()
      const months = (await screen.findByRole('heading', { name: 'Months you have added' })).closest('section')
      expect(within(months).getAllByRole('listitem')).toHaveLength(2)
      fireEvent.click(within(months).getByRole('button', { name: /^Date unknown/ }))
      const files = screen.getByRole('list', { name: 'Statements with no date' })
      expect(files).toHaveTextContent('Old export')
      expect(files).toHaveTextContent('Date unknown')
      // There is no month to link to: the file's own menu still reaches its transactions.
      expect(screen.queryByRole('link', { name: 'See transactions' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'More for Old export - Date unknown' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'See transactions' }))
      expect(window.location.hash).toBe('#/transactions?month=all&account=a1')
      window.location.hash = ''
    })

    it('says up to which day a statement goes when it stops before its month does', async () => {
      ledger.statements = [
        { ...stmt, id: 's1', statement_month: '2026-11', period_start: '2026-11-01', period_end: '2026-11-15' },
        { ...stmt, id: 's2', account_label: 'HDFC', statement_month: '2026-11', period_start: '2026-11-02', period_end: '2026-11-30' },
      ]
      renderUpload()
      const items = within(await screen.findByRole('list', { name: 'Statements in November 2026' })).getAllByRole('listitem')
      expect(items[0]).toHaveTextContent('Nov 2026, up to 15 November')
      expect(items[1]).not.toHaveTextContent('up to')
    })

    it('moves focus to the next file when one is deleted', async () => {
      const other = { ...stmt, id: 's2', account_label: 'HDFC' }
      ledger.statements = [stmt, other]
      mockApi.delete.mockImplementation(() => { ledger.statements = [other]; return Promise.resolve({}) })
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'More for HDFC - Jul 2026' })).toHaveFocus())
    })

    it('keeps what was already there under Details, with when the file was added', async () => {
      ledger.statements = [{ ...stmt, rows_in_file: 13, rows_added: 10 }]
      renderUpload()
      const details = await screen.findByRole('button', { name: 'Details' })
      expect(screen.queryByText(/already there|^Added /)).not.toBeInTheDocument()
      fireEvent.click(details)
      expect(details).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByText(/^Added /)).toBeInTheDocument()
      expect(await screen.findByText('3 transactions in the file were already there')).toBeInTheDocument()
    })

    it('lists the moves between your own accounts of the month shown', async () => {
      ledger.statements = [stmt]
      ledger.books = {
        months: ['2026-07'], accounts: [],
        transfers: [
          { transaction_id: 't1', txn_date: '2026-07-04', amount: 500, from_label: 'Kotak savings', to_label: 'HDFC' },
          { transaction_id: 't0', txn_date: '2026-06-04', amount: 900, from_label: 'HDFC', to_label: 'Kotak savings' },
        ],
      }
      renderUpload()
      const moved = (await screen.findByRole('heading', { name: 'Moved between your accounts' })).parentElement
      expect(within(moved).getAllByRole('listitem')).toHaveLength(1)
      expect(moved).toHaveTextContent('from Kotak savings to HDFC on 4 Jul, not counted')
    })
  })

  describe('naming an account from the menu', () => {
    const name = async () => {
      ledger.statements = [stmt]
      renderUpload()
      await screen.findByText('Kotak savings')
      fireEvent.click(screen.getByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Name this account' }))
      return screen.getByRole('textbox', { name: 'Name this account' })
    }

    it('names the account, not the statement, and returns focus to the More button after a save', async () => {
      mockApi.patch.mockResolvedValue({})
      const input = await name()
      expect(input).toHaveFocus()
      expect(input).toHaveValue('Kotak savings')
      fireEvent.change(input, { target: { value: 'HDFC salary' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/accounts/a1', { name: 'HDFC salary' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'More for Kotak savings - Jul 2026' })).toHaveFocus())
      // The app-wide statement list (the Transactions picker) is told.
      expect(reloadAppStatements).toHaveBeenCalled()
    })

    it('returns focus to the More button after Escape, and saves nothing', async () => {
      const input = await name()
      fireEvent.keyDown(input, { key: 'Escape' })
      expect(screen.getByRole('button', { name: 'More for Kotak savings - Jul 2026' })).toHaveFocus()
      expect(mockApi.patch).not.toHaveBeenCalled()
    })

    it('keeps its Enter to itself, and ignores a held one', async () => {
      mockApi.patch.mockResolvedValue({})
      const input = await name()
      fireEvent.change(input, { target: { value: 'HDFC salary' } })
      expect(fireEvent.keyDown(input, { key: 'Enter', repeat: true })).toBe(false)
      expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(false)
      expect(mockApi.patch).not.toHaveBeenCalled()
      expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false)
      await waitFor(() => expect(mockApi.patch).toHaveBeenCalledTimes(1))
    })

    it('saving the words already shown changes nothing, so a derived label stays derived', async () => {
      const input = await name()
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(screen.getByRole('button', { name: 'More for Kotak savings - Jul 2026' })).toHaveFocus())
      expect(mockApi.patch).not.toHaveBeenCalled()
    })

    it('clears the name when it is emptied', async () => {
      mockApi.patch.mockResolvedValue({})
      const input = await name()
      fireEvent.change(input, { target: { value: '   ' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/accounts/a1', { name: '   ' }))
    })

    it('keeps the input open and says why when the name is refused', async () => {
      mockApi.patch.mockRejectedValue(Object.assign(new Error('An account name can be at most 60 characters.'), { status: 422 }))
      const input = await name()
      fireEvent.change(input, { target: { value: 'x' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(mockApi.patch).toHaveBeenCalled())
      expect(screen.getByRole('textbox', { name: 'Name this account' })).toBeInTheDocument()
    })
  })

  describe('the accounts', () => {
    const kotak = {
      id: 'a1', account_label: 'Kotak savings', name: 'Kotak savings', bank_name: 'kotak', account_ref_last4: '4321',
      statement_count: 2, first_date: '2026-06-01', last_date: '2026-07-31', balance: 123456, balance_as_of: '2026-07-31',
    }
    const hdfc = {
      id: 'a2', account_label: 'HDFC ··5678', name: null, bank_name: 'hdfc', account_ref_last4: '5678',
      statement_count: 1, first_date: '2026-07-01', last_date: '2026-07-31', balance: null, balance_as_of: null,
    }

    it('says the latest balance of an account in the month it is from', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [kotak, hdfc]
      renderUpload()
      const files = await screen.findByRole('list', { name: 'Statements in July 2026' })
      fireEvent.click(await screen.findByRole('button', { name: 'Details' }))
      await waitFor(() => expect(files).toHaveTextContent('Balance ₹1,23,456.00 on 31 Jul 2026'))
    })

    it('hides the balance in privacy mode', async () => {
      privacy.hidden = true
      try {
        ledger.statements = [stmt]
        ledger.accounts = [kotak]
        renderUpload()
        const files = await screen.findByRole('list', { name: 'Statements in July 2026' })
        fireEvent.click(within(files).getByRole('button', { name: 'Details' }))
        await waitFor(() => expect(files.querySelector('[data-privacy-mask]')).toHaveTextContent('₹1,23,456'))
        expect(within(files).getByText('Amount hidden')).toBeInTheDocument()
      } finally {
        privacy.hidden = false
      }
    })

    it('offers Move to account only when there is another account or something to split out', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ ...kotak, statement_count: 1 }]
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      expect(screen.queryByRole('menuitem', { name: /Move to account/ })).not.toBeInTheDocument()
    })

    it('moves a statement to another account from its menu', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [kotak, hdfc]
      mockApi.patch.mockResolvedValue({})
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      expect(screen.getAllByRole('menuitem').map(i => i.textContent))
        .toEqual(['See transactions', 'Categorise again', 'Name this account', 'Move to account…', 'Start over', 'Delete'])
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))

      const dialog = screen.getByRole('dialog', { name: 'Move to account' })
      // Only the other accounts are offered.
      expect(within(dialog).queryByRole('button', { name: 'Kotak savings' })).not.toBeInTheDocument()
      fireEvent.click(within(dialog).getByRole('button', { name: 'HDFC ··5678' }))
      await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/statements/s1', { account_id: 'a2' }))
      await waitFor(() => expect(reloadAppStatements).toHaveBeenCalled())
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('offers a new account as a target, with an optional name, when the account holds other statements', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ ...kotak, statement_count: 2 }]
      mockApi.patch.mockResolvedValue({ account_id: 'a9', account_label: 'Joint account' })
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      // No other account, but a new one can be split out.
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      const dialog = screen.getByRole('dialog', { name: 'Move to account' })
      expect(within(dialog).getByText('A new account')).toBeInTheDocument()
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name for the new account' }), { target: { value: 'Joint account' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Move to a new account' }))
      await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/statements/s1', { new_account: true, name: 'Joint account' }))
      await waitFor(() => expect(reloadAppStatements).toHaveBeenCalled())
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    const openSplit = async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ ...kotak, statement_count: 2 }, hdfc]
      mockApi.patch.mockResolvedValue({ account_id: 'a9', account_label: 'Joint' })
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      return screen.getByRole('textbox', { name: 'Name for the new account' })
    }

    it('moves to a new account with Enter in the name field, and that Enter does nothing else', async () => {
      const input = await openSplit()
      fireEvent.change(input, { target: { value: 'Joint' } })
      // The Enter is the field's alone: its default action must not reach the
      // "More for" button the dialog hands focus back to.
      expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false)
      await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/statements/s1', { new_account: true, name: 'Joint' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'More for Kotak savings - Jul 2026' })).toHaveFocus()
    })

    it('does not move on a held Enter or one that confirms an input method', async () => {
      const input = await openSplit()
      fireEvent.change(input, { target: { value: 'Joint' } })
      expect(fireEvent.keyDown(input, { key: 'Enter', repeat: true })).toBe(false)
      expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(false)
      expect(mockApi.patch).not.toHaveBeenCalled()
    })

    it('needs a name for a new account: the button waits, Enter does nothing, and a hint says why', async () => {
      const input = await openSplit()
      const dialog = screen.getByRole('dialog', { name: 'Move to account' })
      const move = within(dialog).getByRole('button', { name: 'Move to a new account' })
      expect(move).toBeDisabled()
      expect(input).toBeRequired()
      expect(within(dialog).getByText('Give it a name, so you can tell the two accounts apart.')).toBeInTheDocument()
      fireEvent.keyDown(input, { key: 'Enter' })
      fireEvent.change(input, { target: { value: '   ' } })
      expect(move).toBeDisabled()
      fireEvent.keyDown(input, { key: 'Enter' })
      fireEvent.click(move)
      expect(mockApi.patch).not.toHaveBeenCalled()
      expect(screen.getByRole('dialog', { name: 'Move to account' })).toBeInTheDocument()
      fireEvent.change(input, { target: { value: 'Joint' } })
      expect(move).toBeEnabled()
    })

    it('offers no new account for the only statement of an account', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ ...kotak, statement_count: 1 }, hdfc]
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      expect(screen.queryByText('A new account')).not.toBeInTheDocument()
    })

    it('closes the move dialog with Escape and moves nothing', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [kotak, hdfc]
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(mockApi.patch).not.toHaveBeenCalled()
    })
  })

  describe('overlapping statements', () => {

    it('names a statement by the days it covers, in every month it covers', async () => {
      ledger.statements = [
        { ...stmt, id: 's1', statement_month: '2026-10', period_start: '2026-10-05', period_end: '2026-11-15', printed_start: '2026-10-05', printed_end: '2026-11-15' },
      ]
      renderUpload()
      expect(await screen.findByRole('list', { name: 'Statements in November 2026' })).toHaveTextContent('5 Oct to 15 Nov')
      expect(screen.getByRole('button', { name: /^October/ })).toHaveTextContent('1 statement')
    })

    it('shows when a statement was added in local time, though the ledger stores UTC', async () => {
      ledger.statements = [{ ...stmt, uploaded_at: '2026-07-01 10:00:00' }]
      renderUpload()
      const local = new Date(Date.UTC(2026, 6, 1, 10, 0, 0))
      const pad = n => String(n).padStart(2, '0')
      fireEvent.click(await screen.findByRole('button', { name: 'Details' }))
      expect(await screen.findByText(`Added 01 Jul 2026 ${pad(local.getHours())}:${pad(local.getMinutes())}`)).toBeInTheDocument()
    })

    it('says in the delete confirmation that payments another statement skipped are removed too, only when it applies', async () => {
      ledger.statements = [{ ...stmt, shared_with_others: 3 }]
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
      expect(screen.getByRole('dialog')).toHaveTextContent(
        '3 of its transactions are also in another statement, which did not add them again, so deleting this removes them as well. You can put it back for 30 days from Settings > Changes.',
      )
    })

    it('says it in the singular for one payment', async () => {
      ledger.statements = [{ ...stmt, shared_with_others: 1 }]
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
      expect(screen.getByRole('dialog')).toHaveTextContent(
        '1 of its transactions is also in another statement, which did not add it again, so deleting this removes it as well. You can put it back for 30 days from Settings > Changes.',
      )
    })

    it('has no such sentence when no other statement shares its payments', async () => {
      ledger.statements = [{ ...stmt, shared_with_others: 0 }]
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
      const dialog = screen.getByRole('dialog')
      expect(dialog).not.toHaveTextContent('another statement')
      expect(dialog).toHaveTextContent('This removes "Kotak savings - Jul 2026" and all its transactions. You can put it back for 30 days from Settings > Changes.')
      expect(dialog).not.toHaveTextContent(/permanently|for good|can't be undone/)
    })

    it('says in the move message how many payments the account already had', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ id: 'a1', account_label: 'Kotak savings', statement_count: 1 }, { id: 'a2', account_label: 'HDFC ··5678', statement_count: 1 }]
      mockApi.patch.mockResolvedValue({ account_id: 'a2', account_label: 'HDFC ··5678', rows_already_there: 4, statement_deleted: false })
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'HDFC ··5678' }))
      await waitFor(() => expect(toast).toHaveBeenCalledWith('Moved Jul 2026 to HDFC ··5678. 4 transactions already there, so left out.', 'info'))
    })

    it('says the work kept on the payments left out, when there was some', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ id: 'a1', account_label: 'Kotak savings', statement_count: 1 }, { id: 'a2', account_label: 'HDFC ··5678', statement_count: 1 }]
      mockApi.patch.mockResolvedValue({ account_id: 'a2', account_label: 'HDFC ··5678', rows_already_there: 2, work_carried_over: 2, statement_deleted: false })
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'HDFC ··5678' }))
      await waitFor(() => expect(toast).toHaveBeenCalledWith(
        'Moved Jul 2026 to HDFC ··5678. 2 transactions already there, so left out; your categories and notes on them were kept.', 'info',
      ))
    })

    it('counts the payments the work was on when it was on only some of them', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ id: 'a1', account_label: 'Kotak savings', statement_count: 1 }, { id: 'a2', account_label: 'HDFC ··5678', statement_count: 1 }]
      mockApi.patch.mockResolvedValue({ account_id: 'a2', account_label: 'HDFC ··5678', rows_already_there: 3, work_carried_over: 1, statement_deleted: false })
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'HDFC ··5678' }))
      await waitFor(() => expect(toast).toHaveBeenCalledWith(
        'Moved Jul 2026 to HDFC ··5678. 3 transactions already there, so left out; your categories and notes on 1 of them were kept.', 'info',
      ))
    })

    it('says when the account kept its own label or note instead, in the singular and the plural', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ id: 'a1', account_label: 'Kotak savings', statement_count: 1 }, { id: 'a2', account_label: 'HDFC ··5678', statement_count: 1 }]
      mockApi.patch.mockResolvedValue({ account_id: 'a2', account_label: 'HDFC ··5678', rows_already_there: 3, work_carried_over: 0, work_not_carried: 1, statement_deleted: false })
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'HDFC ··5678' }))
      await waitFor(() => expect(toast).toHaveBeenCalledWith(
        "Moved Jul 2026 to HDFC ··5678. 3 transactions already there, so left out. 1 transaction had a different category, note or transfer pair in this account, and the account's own was kept.", 'info',
      ))
    })

    it('says the same beside a removed statement, and has no such sentence at zero', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ id: 'a1', account_label: 'Kotak savings', statement_count: 1 }, { id: 'a2', account_label: 'HDFC ··5678', statement_count: 1 }]
      mockApi.patch.mockResolvedValue({ account_id: 'a2', account_label: 'HDFC ··5678', rows_already_there: 8, work_not_carried: 2, statement_deleted: true })
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'HDFC ··5678' }))
      await waitFor(() => expect(toast).toHaveBeenCalledWith(
        "Jul 2026 was not moved: all 8 transactions in it were already in HDFC ··5678, so it was removed. 2 transactions had a different category, note or transfer pair in this account, and the account's own was kept.", 'info',
      ))
    })

    it('says which payments stay in the account the statement left', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ id: 'a1', account_label: 'Kotak savings', statement_count: 1 }, { id: 'a2', account_label: 'HDFC ··5678', statement_count: 1 }]
      mockApi.patch.mockResolvedValue({
        account_id: 'a2', account_label: 'HDFC ··5678', rows_already_there: 0, work_not_carried: 0,
        payments_left_behind: 5, left_behind_account_label: 'Kotak savings', statement_deleted: false,
      })
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'HDFC ··5678' }))
      await waitFor(() => expect(toast).toHaveBeenCalledWith(
        'Moved Jul 2026 to HDFC ··5678. 5 transactions in its dates stay in Kotak savings, where they were already.', 'info',
      ))
    })

    it('says it in the singular for one payment', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ id: 'a1', account_label: 'Kotak savings', statement_count: 1 }, { id: 'a2', account_label: 'HDFC ··5678', statement_count: 1 }]
      mockApi.patch.mockResolvedValue({
        account_id: 'a2', account_label: 'HDFC ··5678', rows_already_there: 0,
        payments_left_behind: 1, left_behind_account_label: 'Kotak savings', statement_deleted: false,
      })
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'HDFC ··5678' }))
      await waitFor(() => expect(toast).toHaveBeenCalledWith(
        'Moved Jul 2026 to HDFC ··5678. 1 transaction in its dates stays in Kotak savings, where it was already.', 'info',
      ))
    })

    it('says the one payment in a removed statement in the singular, and what was kept', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ id: 'a1', account_label: 'Kotak savings', statement_count: 1 }, { id: 'a2', account_label: 'HDFC ··5678', statement_count: 1 }]
      mockApi.patch.mockResolvedValue({ account_id: 'a2', account_label: 'HDFC ··5678', rows_already_there: 1, work_carried_over: 1, statement_deleted: true })
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'HDFC ··5678' }))
      await waitFor(() => expect(toast).toHaveBeenCalledWith(
        'Jul 2026 was not moved: the one transaction in it was already in HDFC ··5678, so it was removed; your categories and notes on it were kept.', 'info',
      ))
    })

    it('says the statement was removed when everything in it was already there', async () => {
      ledger.statements = [stmt]
      ledger.accounts = [{ id: 'a1', account_label: 'Kotak savings', statement_count: 1 }, { id: 'a2', account_label: 'HDFC ··5678', statement_count: 1 }]
      mockApi.patch.mockResolvedValue({ account_id: 'a2', account_label: 'HDFC ··5678', rows_already_there: 8, statement_deleted: true })
      renderUpload()
      fireEvent.click(await screen.findByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to account…' }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'HDFC ··5678' }))
      await waitFor(() => expect(toast).toHaveBeenCalledWith(
        'Jul 2026 was not moved: all 8 transactions in it were already in HDFC ··5678, so it was removed.', 'info',
      ))
    })
  })

  it('says tags go too before starting a statement over', async () => {
    ledger.statements = [stmt]
    mockApi.delete.mockRejectedValue(Object.assign(new Error('Start over once sorting finishes.'), { status: 409 }))
    renderUpload()
    await screen.findByText('Kotak savings')
    fireEvent.click(screen.getByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start over' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('every category and tag on "Kotak savings - Jul 2026"')
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    await waitFor(() => expect(mockApi.delete).toHaveBeenCalledWith('/statements/s1/data'))
  })

  it('keeps a file\'s actions in one menu, with no memory controls', async () => {
    ledger.statements = [stmt]
    renderUpload()
    await screen.findByText('Kotak savings')
    expect(screen.queryByText(/memory|build|rebuild/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'More for Kotak savings - Jul 2026' }))
    expect(screen.getAllByRole('menuitem').map(i => i.textContent))
      .toEqual(['See transactions', 'Categorise again', 'Name this account', 'Start over', 'Delete'])
  })

  describe('before the first upload', () => {
    it('leaves the hosted demo to its own message', async () => {
      Object.assign(demoCtx, { sample: true, hosted: true })
      renderUpload()
      await waitFor(() => expect(mockApi.get).toHaveBeenCalled())
      expect(screen.queryByText(/Statements from any bank/)).not.toBeInTheDocument()
    })

  })

})

describe('Upload when the statement list fails', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    jobCtx.job = null
    jobCtx.startAnnotation = vi.fn()
    Object.assign(demoCtx, { sample: false, removable: false, mixed: false, hosted: false })
  })

  it('says the list could not load, never "No statements yet", and recovers on Retry', async () => {
    mockApi.get.mockRejectedValue(new TypeError('Failed to fetch'))
    renderUpload()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load your statements.")
    expect(screen.queryByText(/No statements yet/)).not.toBeInTheDocument()
    serve()
    ledger.statements = [stmt]
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Kotak savings')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('does not flash "No statements yet" while the list is still loading', async () => {
    let release
    mockApi.get.mockReturnValue(new Promise(resolve => { release = () => resolve([]) }))
    renderUpload()
    expect(screen.queryByText(/No statements yet/)).not.toBeInTheDocument()
    release()
    expect(await screen.findByText(/No statements yet/)).toBeInTheDocument()
  })
})
