import { useCallback, useEffect, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom'
import dayjs from 'dayjs'
import { Lock } from 'lucide-react'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { usePeriod, ALL_TIME } from '../contexts/PeriodContext.jsx'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import PeriodPicker from '../components/PeriodPicker.jsx'
import ActionMenu from '../components/ActionMenu.jsx'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import Amount from '../components/Amount.jsx'
import Note from '../components/Note.jsx'
import OtherInNote from '../components/OtherInNote.jsx'
import SpendBars from '../components/SpendBars.jsx'
import { Button, Card, InlineError, Page, PageHeader, Pill, Skeleton } from '../components/ui'
import { couldnt } from '../lib/errors.js'
import { count } from '../lib/plural.js'
import { closedDay, closeBlocker, learnedSentence, monthName, monthTitle, MONTH_PATTERN } from '../lib/months.js'
import { spendRows } from '../lib/spend.js'
import { txnFilterPath } from '../lib/txnLink.js'
import { useLoad } from '../lib/useLoad.js'
import { useMediaQuery } from '../lib/useMediaQuery.js'
import { useMonthData } from '../lib/useMonthData.js'

// What closing does, said before it does it. Open guesses never stop it, so the dialog
// says what happens to them.
function closeWords(name, guesses) {
  const open = guesses > 0
    ? ` ${count(guesses, 'transaction')} ${guesses === 1 ? 'is still our best guess. It stays as it is.' : 'are still our best guess. They stay as they are.'}`
    : ''
  return `Closing ${name} locks its figures and writes its one-page summary. Renames and notes still work, and you can reopen it any time.${open}`
}
function reopenWords(name) {
  return `Reopening ${name} unlocks its transactions and deletes its saved summary. Closing it again writes a new one. The reopening is logged.`
}

// The button that was pressed leaves the page when the month's state changes, so focus goes to the
// title: a keyboard or screen reader user lands on the month whose state just changed.
function focusTitle() {
  requestAnimationFrame(() => {
    const h1 = document.querySelector('h1')
    if (!h1) return
    h1.setAttribute('tabindex', '-1')
    h1.focus({ preventScroll: true })
  })
}

const LINK = 'rounded-control text-ink underline underline-offset-4 hover:text-muted'

export default function Month() {
  const toast = useToast()
  const navigate = useNavigate()
  const location = useLocation()
  const { month: urlMonth } = useParams()
  const { month: periodMonth, setMonth, ready } = usePeriod()
  const monthStates = useMonthStates()
  const narrow = useMediaQuery('(max-width: 799px)')

  const fromUrl = urlMonth && MONTH_PATTERN.test(urlMonth) ? urlMonth : null
  const requestMonth = fromUrl ?? (periodMonth && periodMonth !== ALL_TIME ? periodMonth : null)
  const { insights, state, shown, figures, reload } = useMonthData(requestMonth, ready)
  const data = insights.data
  const month = state.data?.month ?? shown

  // The month in the address is the month Transactions shows too.
  useEffect(() => { if (fromUrl && fromUrl !== periodMonth) setMonth(fromUrl) }, [fromUrl, periodMonth, setMonth])

  const summary = useLoad(
    useCallback(() => api.get(`/transactions/summary?month=${shown}`), [shown]),
    { enabled: Boolean(shown) },
  )
  const latest = useLoad(
    useCallback(() => api.get(`/transactions?month=${shown}&include=annotation&limit=3&sort=date&order=desc`), [shown]),
    { enabled: Boolean(shown) },
  )

  const [confirm, setConfirm] = useState(null)
  const [closing, setClosing] = useState(false)
  const [undoing, setUndoing] = useState(false)

  const closed = state.data?.state === 'closed'
  const name = month ? monthName(month) : ''
  const checklist = state.data?.checklist

  async function change(action) {
    setConfirm(null)
    setClosing(true)
    try {
      const next = await api.post(`/months/${month}/${action}`)
      state.setData(next)
      monthStates.reload()
      insights.reload()
      if (action === 'close') toast(`${name} is closed. Reopen it from the menu if you need to change it.`, 'success', 6000)
      else toast(`${name} is open again.`, 'success', 4000)
    } catch (e) {
      toast(couldnt(`${action} ${name}`, e), 'error')
      // Someone else (or another tab) may have changed the month: ask again for every screen.
      state.reload()
      monthStates.reload()
      insights.reload()
    } finally {
      setClosing(false)
      focusTitle()
    }
  }

  // Take back the last answer given in Check, and go back there to give it again.
  async function undoChecked(tokens) {
    setUndoing(true)
    try {
      for (const token of [...tokens].reverse()) await api.post('/annotations/review-queue/undo', { token })
      navigate('/check')
    } catch (e) {
      toast(e.message, 'error')
      setUndoing(false)
    }
  }

  const pick = useCallback(next => navigate(`/month/${next}`), [navigate])

  if (data && !data.month) return <Navigate to="/add" replace />

  const { checked, added } = location.state ?? {}
  const guesses = figures?.guesses?.count ?? 0
  const uncategorised = checklist?.uncategorised?.count ?? 0
  // A transfer question asked in another month is answered there: this month's list of
  // transactions without a category does not have it.
  const elsewhere = checklist?.uncategorised?.other_months?.[0]
  const uncategorisedPath = elsewhere ? `/month/${elsewhere}` : '/check'

  // The month after the latest one with a statement, once it is over: its statement is
  // what to do next.
  const lastMonth = data?.months?.at(-1)
  const following = lastMonth ? dayjs(`${lastMonth}-01`).add(1, 'month') : null
  const due = !closed && month === lastMonth && following?.endOf('month').isBefore(dayjs(), 'day')
    ? following.format('MMMM') : null

  const blocker = !closed && checklist?.month_over.done ? closeBlocker(checklist, month) : null
  const closedOn = state.data?.closed_at ? closedDay(state.data.closed_at) : null
  const learned = state.data?.summary?.learned

  const title = month ? (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {name}
      {closed && <Pill tone="accent" icon={Lock}>Closed{closedOn ? ` ${closedOn}` : ''}</Pill>}
    </span>
  ) : 'This month'

  const subtitle = summary.data && (
    <>
      {count(summary.data.count, 'transaction')}
      {uncategorised === 0 ? (state.data ? ', all categorised' : '') : (
        <>, <Link to={uncategorisedPath} className={LINK}>{uncategorised} {uncategorised === 1 ? 'has' : 'have'} no category</Link></>
      )}
    </>
  )

  const rows = figures?.verdict ? spendRows(figures, narrow ? 4 : 5, month) : []
  const guessed = rows.reduce((sum, r) => sum + r.guess, 0)

  return (
    <Page>
      <PageHeader
        title={title}
        documentTitle={month ? monthTitle(month) : 'This month'}
        subtitle={subtitle}
        className="max-nav:mb-3"
        actions={month && (
          <>
            <PeriodPicker className="w-40" allowAll={false} shown={data?.month} months={data?.months} onPick={pick} />
            {closed && <Button as={Link} to={`/month/${month}/summary`}>Summary</Button>}
            {!due && <Button as={Link} to="/add">Add statement</Button>}
            {closed && <ActionMenu label={`Actions for ${name}`} items={[{ label: `Reopen ${name}`, onSelect: () => setConfirm('reopen') }]} />}
          </>
        )}
      />

      {insights.loading ? (
        <Skeleton label="Pulling it together…" lines={4} />
      ) : insights.error ? (
        <InlineError what="your month" error={insights.error} onRetry={reload} />
      ) : (
        <div className="flex flex-col gap-3 nav:gap-4">
          {due && (
            <Note
              title={`${due} is over`}
              sub="Add its statement when you have it."
              action={<Button as={Link} to="/add" variant="primary">Add statement</Button>}
            />
          )}
          {added && (
            <Note
              quiet
              role="status"
              title={`${count(added.transactions, 'transaction')} added`}
              sub={[
                added.already > 0 && `${added.already} ${added.already === 1 ? 'was' : 'were'} already in your ledger.`,
                added.unchecked && 'No running balance in a file, so it could not be checked.',
                added.transfers > 0 && `${count(added.transfers, 'transfer')} paired with your other accounts.`,
                added.account && `They are in a new account, ${added.account.label}.`,
              ].filter(Boolean).join(' ') || null}
              action={added.account && <Button as={Link} to="/statements">Name the account</Button>}
            />
          )}
          {checked ? (
            <Note
              role="status"
              quiet={Boolean(due)}
              title={checked.count === 1 ? '1 transaction checked' : `All ${checked.count} transactions checked`}
              sub={checked.newRules > 0
                ? `${checked.newRules === 1 ? '1 payee' : `${checked.newRules} payees`} will be categorised on ${checked.newRules === 1 ? 'its' : 'their'} own from now on.`
                : 'Your answers will be used for the same payees next month.'}
              action={checked.tokens.length > 0 && <Button onClick={() => undoChecked(checked.tokens)} loading={undoing}>Undo</Button>}
            />
          ) : guesses > 0 && (
            <Note
              quiet={Boolean(due)}
              title={`${count(guesses, 'transaction')} ${guesses === 1 ? 'is' : 'are'} our best guess`}
              sub={due ? `Still open from ${name}.` : 'Check them whenever you like.'}
              subWideOnly={!due}
              action={<Button as={Link} to="/check" variant={due ? 'secondary' : 'primary'}>Check {guesses === 1 ? 'it' : 'them'}</Button>}
            />
          )}

          <div className="grid gap-3 nav:gap-4 nav:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
            <Card as="section" aria-label="Spent">
              <h2 className="text-base text-muted">Spent</h2>
              <p className="text-[2rem] font-medium leading-tight tracking-[-0.02em] text-ink">
                <Amount value={figures.verdict.money_out} decimals={0} />
              </p>
              {guessed > 0 && (
                <p className="mt-1 text-sm text-muted">The faded part, <Amount value={guessed} decimals={0} />, is our best guess.</p>
              )}
              <div className="mt-4 max-nav:mt-2">
                {rows.length > 0 ? <SpendBars rows={rows} icons /> : <p className="text-muted">Nothing was spent.</p>}
              </div>
            </Card>

            <Card as="section" aria-label="In and out" className="flex flex-col max-nav:py-3">
              <dl className="grid gap-x-3 max-nav:grid-cols-4 nav:gap-y-2">
                {[
                  ['Came in', figures.verdict.money_in],
                  ['Spent', figures.verdict.money_out],
                  ['Saved', figures.verdict.invested],
                  ['Left', figures.verdict.kept],
                ].map(([label, value]) => (
                  <div key={label} className="flex flex-wrap justify-between gap-x-3 max-nav:flex-col max-nav:text-sm">
                    <dt className="text-muted">{label}</dt>
                    <dd className="text-ink"><Amount value={value} decimals={0} /></dd>
                    {/* With the figure it is about. On a phone the four stand side by side, so it goes under them. */}
                    {!narrow && label === 'Came in' && (
                      <dd className="w-full text-right">
                        <OtherInNote amount={figures.verdict.other_in} unsorted={figures.verdict.unsorted_in} className="text-sm text-muted" />
                      </dd>
                    )}
                  </div>
                ))}
              </dl>
              {narrow && <OtherInNote amount={figures.verdict.other_in} unsorted={figures.verdict.unsorted_in} className="mt-1 text-sm text-muted" />}
              {/* The latest few, on a wide window: a phone has the whole list one press away. */}
              {!narrow && (
                <>
                  <h2 className="mb-2 mt-5 text-base font-medium text-ink">Latest</h2>
                  {latest.error
                    ? <InlineError what="the latest transactions" error={latest.error} onRetry={latest.reload} compact />
                    : <Latest rows={latest.data ?? []} />}
                  <div className="mt-auto pt-3">
                    <Button as={Link} to={txnFilterPath({ month })}>See all transactions</Button>
                  </div>
                </>
              )}
            </Card>
          </div>

          {state.error ? (
            <InlineError what="whether this month can be closed" error={state.error} onRetry={state.reload} compact />
          ) : closed ? (
            learned && <p className="text-sm text-muted">{learnedSentence(learned)}</p>
          ) : blocker ? (
            <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted">
              <span>{blocker.text}</span>
              <Link to={blocker.to} className={`${LINK} inline-flex min-h-11 items-center`}>{blocker.action}</Link>
            </p>
          ) : state.data?.state === 'ready' && (
            <div>
              <Button variant="ghost" className="-ml-4" onClick={() => setConfirm('close')} loading={closing}>Close {name}</Button>
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirm === 'close'}
        title={`Close ${name}?`}
        description={closeWords(name, checklist?.to_confirm.count ?? 0)}
        confirmLabel={`Close ${name}`}
        onConfirm={() => change('close')}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'reopen'}
        title={`Reopen ${name}?`}
        description={reopenWords(name)}
        confirmLabel={`Reopen ${name}`}
        onConfirm={() => change('reopen')}
        onCancel={() => setConfirm(null)}
      />
    </Page>
  )
}

function Latest({ rows }) {
  return (
    <ul>
      {rows.map(row => (
        <li key={row.id} className="flex items-center justify-between gap-3 border-t border-rule py-2">
          <div className="min-w-0">
            <p className="truncate text-ink">{row.payee || row.raw_description}</p>
            <p className={`truncate text-sm ${row.guess ? 'text-accent' : 'text-muted'}`}>
              {row.category && row.category !== 'Uncategorized' ? `${row.category}${row.guess ? '?' : ''}` : 'No category'}
            </p>
          </div>
          <Amount value={row.amount} debitCredit={row.debit_credit === 'credit' ? 'credit' : undefined} />
        </li>
      ))}
    </ul>
  )
}
