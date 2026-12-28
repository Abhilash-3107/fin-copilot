import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom'
import dayjs from 'dayjs'
import { Lock } from 'lucide-react'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { usePeriod, ALL_TIME } from '../contexts/PeriodContext.jsx'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import MonthPicker, { MonthSteps } from '../components/MonthPicker.jsx'
import ActionMenu from '../components/ActionMenu.jsx'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import Amount from '../components/Amount.jsx'
import Note from '../components/Note.jsx'
import AddedNote from '../components/AddedNote.jsx'
import { addReport, useAddQueue } from '../contexts/AddQueueContext.jsx'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import OtherInNote from '../components/OtherInNote.jsx'
import SpendBars from '../components/SpendBars.jsx'
import SinceLast from '../components/month/SinceLast.jsx'
import { Button, Card, InlineError, Page, PageHeader, Pill, Skeleton } from '../components/ui'
import { couldnt } from '../lib/errors.js'
import { undoChanges, undoWords, useChangeMessage } from '../lib/undo.js'
import { useOnUndone } from '../lib/undone.js'
import { count } from '../lib/plural.js'
import { checkPath, closedDay, closeBlocker, learnedSentence, monthName, monthTitle, MONTH_PATTERN, uncategorisedParts } from '../lib/months.js'
import { shownLeft, spendRows } from '../lib/spend.js'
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
  const say = useChangeMessage()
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

  // Everything waiting in Check, every month: said when it differs from this month's.
  const waiting = useLoad(useCallback(() => api.get('/annotations/review-queue/counts'), []))

  // What Check said on the way here is said once: it is taken out of the history, so Back
  // and a reload do not repeat it over a month that has moved on.
  const [said, setSaid] = useState(null)
  useEffect(() => {
    const { checked, ...rest } = location.state ?? {}
    if (!checked) return
    setSaid({ at: location.pathname, ...checked })
    navigate(location.pathname, { replace: true, state: Object.keys(rest).length ? rest : null })
  }, [location.state, location.pathname, navigate])

  // It is where the keyboard lands: the page it was on, and its button, are gone.
  const saidNote = useRef(null)
  const focusSaid = useCallback(note => {
    saidNote.current = note
    note?.focus({ preventScroll: true })
  }, [])
  // Undone from somewhere else, it no longer counts what it says.
  useOnUndone(({ ids }) => setSaid(s => (s?.tokens.some(t => ids.includes(t)) ? null : s)))

  // Files still being added, and categorising at work: the figures are read again as they
  // move.
  const queue = useAddQueue()
  const job = useAnnotationJob()?.job ?? null
  const sent = location.state?.added
  const live = sent && queue.batch === sent.batch ? addReport(queue.entries) : null
  const added = live ? {
    ...sent, ...live,
    months: [...new Set([...(sent.months ?? []), ...live.months])].sort(),
    failed: [...new Set([...(sent.failed ?? []), ...live.failed])],
  } : sent
  const moved = `${live ? `${live.transactions}:${live.pending}` : ''}|${job?.id ?? ''}`
  const seenMove = useRef(moved)
  const reloadRef = useRef(null)
  useEffect(() => {
    if (moved === seenMove.current) return
    seenMove.current = moved
    reloadRef.current()
  }, [moved])

  const [confirm, setConfirm] = useState(null)
  const [closing, setClosing] = useState(false)
  const [undoing, setUndoing] = useState(false)

  function reloadAll() {
    reload()
    summary.reload()
    latest.reload()
    waiting.reload()
    monthStates.reload()
  }

  reloadRef.current = reloadAll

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
      say(action === 'close' ? `${name} is closed. Reopen it from the menu if you need to change it.` : `${name} is open again.`, next.change_id)
    } catch (e) {
      toast(couldnt(`${action} ${name}`, e), 'error', { duration: 0 })
      // Someone else (or another tab) may have changed the month: ask again for every screen.
      state.reload()
      monthStates.reload()
      insights.reload()
    } finally {
      setClosing(false)
      focusTitle()
    }
  }

  // Take back the last answer given in Check, and go back there to give it again. One that
  // is refused cannot be taken back later either, so the button goes and the note says why.
  async function undoChecked(tokens) {
    setUndoing(true)
    const outcome = await undoChanges(tokens)
    const { message, type, stays } = undoWords(outcome)
    if (!outcome.undone.length) {
      setSaid(s => ({ ...s, tokens: [], refused: message }))
      setUndoing(false)
      // The button is going, with the keyboard on it: it goes to what says why.
      saidNote.current?.focus({ preventScroll: true })
      return
    }
    // What stayed has to be read: it goes to Check with the person.
    if (stays) toast(message, type, { duration: 0 })
    navigate(checkPath(checked?.month))
  }

  const pick = useCallback(next => navigate(`/month/${next}`), [navigate])

  if (data && !data.month) return <Navigate to="/add" replace />

  // A closed month says what was learned in all of it, and nothing in it can be undone.
  const checked = said?.at === location.pathname && !closed ? said : null
  const guesses = figures?.guesses?.count ?? 0
  const uncategorised = checklist?.uncategorised?.count ?? 0
  // A transfer question asked in another month is answered there: this month's list of
  // transactions without a category does not have it.
  const elsewhere = checklist?.uncategorised?.other_months?.[0]
  const uncategorisedPath = checkPath(month, elsewhere)

  // The month after the latest one with a statement, once it is over: its statement is
  // what to do next.
  const lastMonth = data?.months?.at(-1)
  const following = lastMonth ? dayjs(`${lastMonth}-01`).add(1, 'month') : null
  const due = month === lastMonth && following?.endOf('month').isBefore(dayjs(), 'day')
    ? following.format('MMMM') : null

  const blocker = !closed && checklist?.month_over.done ? closeBlocker(checklist, month) : null
  const closedOn = state.data?.closed_at ? closedDay(state.data.closed_at) : null
  const learned = state.data?.summary?.learned

  // The month chosen here is the one Transactions opens on.
  const pickMonth = next => { setMonth(next); pick(next) }
  const months = data?.months ?? [month]
  const title = month ? (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <MonthPicker month={month} months={months} onPick={pickMonth} />
      {closed && <Pill tone="accent" icon={Lock}>Closed{closedOn ? ` ${closedOn}` : ''}</Pill>}
    </span>
  ) : 'This month'

  // What is still open in this month, said in one note. Where the note says how many have
  // no category, the line under the title does not say it again.
  const open = !closed && !checked && guesses + uncategorised > 0
  const setAside = figures?.guesses?.set_aside ?? 0
  const inAll = waiting.data ? (waiting.data.unsorted ?? 0) + (waiting.data.guesses ?? 0) : null
  const many = n => (n === 1 ? 'has' : 'have')
  // What has no category in this month, and apart from it what is asked in another.
  const parts = uncategorisedParts(checklist?.uncategorised)
  const andElsewhere = parts.elsewhere && parts.here ? `, and ${parts.elsewhere} in ${parts.where}` : ''
  const noCategory = parts.here || !parts.elsewhere
    ? `${parts.here} ${many(parts.here)} no category${andElsewhere}`
    : `${parts.elsewhere} in ${parts.where} ${many(parts.elsewhere)} no category`
  const openTitle = guesses === 0
    ? (parts.here || !parts.elsewhere
      ? `${count(parts.here, 'transaction')} ${many(parts.here)} no category${andElsewhere}`
      : `${count(parts.elsewhere, 'transaction')} in ${parts.where} ${many(parts.elsewhere)} no category`)
    : uncategorised === 0
      ? `${count(guesses, 'transaction')} ${guesses === 1 ? 'is' : 'are'} our best guess`
      : `${guesses} ${guesses === 1 ? 'is' : 'are'} our best guess, ${noCategory}`
  const elsewhereCount = setAside > 0
    ? `${setAside} ${setAside === 1 ? 'is' : 'are'} set aside for later.`
    : inAll != null && inAll !== guesses + uncategorised && inAll > 0 ? `${inAll} to check in all months.` : null

  // How far the statements reach, while they stop short of the month's end.
  const through = figures?.period?.covered_through
  const short = through && figures.period.end && through < figures.period.end ? dayjs(through).format('D MMMM') : null

  const subtitle = summary.data && (
    <>
      {count(summary.data.count, 'transaction')}
      {uncategorised === 0 ? (state.data ? ', all categorised' : '') : !open && (
        <>, <Link to={uncategorisedPath} className={LINK}>{noCategory}</Link></>
      )}
      {short && `, up to ${short}`}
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
            <MonthSteps month={month} months={months} onPick={pickMonth} />
            {closed && <Button as={Link} to={`/month/${month}/summary`}>Summary</Button>}
            {!due && <Button as={Link} to="/add">Add statement</Button>}
            {closed && <ActionMenu label={`Actions for ${name}`} items={[{ label: `Reopen ${name}`, onSelect: () => setConfirm('reopen') }]} />}
          </>
        )}
      />

      {insights.loading && (!data || (fromUrl && data.month !== fromUrl)) ? (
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
          {added && <AddedNote added={added} onRemoved={() => { queue.removeStatement(added.statements[0].id); navigate(location.pathname, { replace: true, state: null }); reloadAll() }} />}
          {checked ? (
            <Note
              role="status"
              focusRef={focusSaid}
              quiet={Boolean(due)}
              title={checked.count === 1 ? '1 transaction checked' : `All ${checked.count} transactions checked`}
              sub={checked.refused ?? (checked.newRules > 0
                ? `${checked.newRules === 1 ? '1 payee' : `${checked.newRules} payees`} will be categorised on ${checked.newRules === 1 ? 'its' : 'their'} own from now on.`
                : checked.remembered ? 'Your answers will be used for the same payees next month.' : null)}
              action={checked.tokens.length > 0 && <Button onClick={() => undoChecked(checked.tokens)} loading={undoing}>Undo last</Button>}
            />
          ) : open && (
            <Note
              stack
              quiet={Boolean(due)}
              title={openTitle}
              sub={elsewhereCount ?? (due ? `Still open from ${name}.` : 'Check them whenever you like.')}
              subWideOnly={!due && !elsewhereCount}
              action={(
                <Button as={Link} to={uncategorised > 0 ? uncategorisedPath : checkPath(month)} variant={due ? 'secondary' : 'primary'}>
                  {guesses > 0 ? 'Check' : 'Categorise'} {guesses + uncategorised === 1 ? 'it' : 'them'}
                </Button>
              )}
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
              <dl className="grid gap-x-3 max-nav:grid-cols-2 max-nav:gap-y-1 nav:gap-y-2">
                {[
                  ['Came in', figures.verdict.money_in],
                  ['Spent', figures.verdict.money_out],
                  ['Saved', figures.verdict.invested],
                  ['Left', shownLeft(figures.verdict)],
                ].map(([label, value]) => (
                  <div key={label} className="flex flex-wrap justify-between gap-x-3 max-nav:flex-col max-nav:justify-start max-nav:text-sm">
                    <dt className="text-muted">{label}</dt>
                    <dd className="text-ink"><Amount value={value} decimals={0} /></dd>
                    {/* Under the figure it is about. */}
                    {label === 'Came in' && (
                      <dd className="w-full text-right max-nav:text-left">
                        <OtherInNote amount={figures.verdict.other_in} unsorted={figures.verdict.unsorted_in} className="text-sm text-muted" />
                      </dd>
                    )}
                  </div>
                ))}
              </dl>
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

          <SinceLast month={shown} stamp={data} />

          {state.error ? (
            <InlineError what="whether this month can be closed" error={state.error} onRetry={state.reload} compact />
          ) : closed ? (
            learned && <p className="text-sm text-muted">{learnedSentence(learned)}</p>
          ) : blocker ? (
            <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted">
              <span>{blocker.text}</span>
              {/* The note above already has the way to the ones without a category. */}
              {!(open && checklist.statements.done) && <Link to={blocker.to} className={`${LINK} inline-flex min-h-11 items-center`}>{blocker.action}</Link>}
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
            <p className="truncate text-ink" title={row.payee || row.raw_description}>{row.payee || row.raw_description}</p>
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
