import { useEffect, useId } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, Printer } from 'lucide-react'
import { usePeriod } from '../contexts/PeriodContext.jsx'
import Amount, { Percent } from '../components/Amount.jsx'
import OtherInNote from '../components/OtherInNote.jsx'
import { shownLeft } from '../lib/spend.js'
import { accountWords, categoryLabel, commitments, commitmentStatus, KeptFigure } from '../components/month/parts.jsx'
import { ChangeList, hasChanges, sinceTitle, useMonthChanges } from '../components/month/SinceLast.jsx'
import { Button, InlineError, Page, PageHeader, Skeleton } from '../components/ui'
import { comparisonLabel } from '../lib/period.js'
import { learnedSentence, monthName, monthTitle, storedWhen, MONTH_PATTERN } from '../lib/months.js'
import { tileDelta } from '../lib/tileDelta.js'
import { useMonthData } from '../lib/useMonthData.js'
import { count } from '../lib/plural.js'

// One page for a month, the one to keep, print or share: the figures, where they went, what
// was spoken for, what the app learned, the checklist as it closed, and the close and reopen
// history. A closed month reads from its saved snapshot; an open one shows live figures under
// "Not closed yet". Amounts follow the Hide amounts setting, on screen and in print.

// A panel on screen; on paper, a ruled block.
// A part is kept whole on a page, unless it may be long enough to need `breaks`.
function Part({ title, meta, children, className, breaks = false }) {
  const id = useId()
  return (
    <section aria-labelledby={id} className={`${breaks ? '' : 'break-inside-avoid '}rounded-panel bg-surface p-5 print:rounded-none print:border-t print:border-rule print:px-0 print:py-1.5 max-nav:p-4 ${className ?? ''}`}>
      <div className="mb-2 flex break-after-avoid items-baseline justify-between gap-3">
        <h2 id={id} className="font-medium text-ink">{title}</h2>
        {meta && <span className="text-sm text-muted">{meta}</span>}
      </div>
      {children}
    </section>
  )
}

const LINE = 'flex items-baseline justify-between gap-3 py-1 print:py-0 print:text-sm'

// The figure comes first in the page's order and sits at the right edge, its move to its left.
const FIGURE = 'flex flex-row-reverse items-baseline gap-3'

// How far a figure moved against the comparison, in words a printout keeps: the strip's own delta.
function Moved({ delta, goodWhen = 'up' }) {
  if (delta == null) return null
  const rupees = Math.round(delta)
  if (rupees === 0) return <span className="text-sm text-muted">same</span>
  const up = rupees > 0
  const good = (goodWhen === 'up') === up
  return (
    <span className={`num text-sm ${good ? 'text-positive' : 'text-negative'}`}>
      {up ? 'up' : 'down'} <Amount value={Math.abs(rupees)} decimals={0} />
    </span>
  )
}

export default function MonthSummary() {
  const { month: param } = useParams()
  const { setMonth } = usePeriod()
  const month = MONTH_PATTERN.test(param ?? '') ? param : null
  const { insights, state, figures, reload } = useMonthData(month, Boolean(month))

  const changes = useMonthChanges(insights.data?.month === month ? month : null, insights.data)

  useEffect(() => { if (month) setMonth(month) }, [month, setMonth])

  const closed = state.data?.state === 'closed'
  const name = month ? monthName(month) : ''
  const loading = insights.loading || (Boolean(insights.data?.month) && state.loading)
  const error = insights.error ?? state.error
  const noPayments = !loading && !error && insights.data && insights.data.month !== month

  // A page printed before the changes have answered would silently lack them.
  const printWaits = Boolean(month) && !error && !noPayments && !changes.answered
  const verdict = figures?.verdict
  const vs = comparisonLabel(figures?.comparison)
  const learned = state.data?.summary?.learned
  const events = state.data?.events ?? []
  const over = state.data?.checklist?.month_over?.done ?? false

  return (
    <Page className="print-sheet mx-auto max-w-[45rem] space-y-4 print:max-w-none print:space-y-2">
      <div className="print:hidden">
        <Link to={`/month/${month ?? ''}`} className="mb-3 inline-flex items-center gap-1 text-sm text-muted hover:text-ink max-nav:min-h-11">
          <ArrowLeft size={14} aria-hidden="true" /> Back to {name || 'this month'}
        </Link>
      </div>
      <PageHeader
        title={month ? `${monthTitle(month)} summary` : 'Month summary'}
        subtitle={state.data && (closed ? `Closed ${storedWhen(state.data.closed_at)}` : 'Not closed yet. These are live figures.')}
        actions={<Button icon={Printer} onClick={() => window.print()} disabled={printWaits} className="print:hidden">Print or save as PDF</Button>}
      />

      {!month ? (
        <p className="text-muted">That is not a month. Pick one from This month.</p>
      ) : loading ? (
        <Skeleton label="Pulling it together…" lines={4} />
      ) : error ? (
        <InlineError what={`the ${name} summary`} error={error} onRetry={reload} />
      ) : noPayments || !verdict ? (
        <p className="text-muted">There are no transactions in {monthTitle(month)} to summarise.</p>
      ) : (
        <div className="space-y-4 print:space-y-0">
          <Part title="In and out" meta={vs ? `change against ${vs}` : 'no comparison'}>
            <dl>
              <div>
                <div className={LINE}>
                  <dt>Came in</dt>
                  <dd className={FIGURE}>
                    <Amount value={verdict.money_in} decimals={0} />
                    <Moved delta={tileDelta(verdict, 'money_in')} />
                  </dd>
                </div>
                {/* On its own line, so it never widens the column the deltas line up in. */}
                <OtherInNote amount={verdict.other_in} unsorted={verdict.unsorted_in} className="block text-right text-sm text-muted" />
              </div>
              <div className={LINE}>
                <dt>Spent</dt>
                <dd className={FIGURE}><Amount value={verdict.money_out} decimals={0} /><Moved delta={tileDelta(verdict, 'money_out')} goodWhen="down" /></dd>
              </div>
              <div className={LINE}>
                <dt>Saved</dt>
                <dd className={FIGURE}><Amount value={verdict.invested} decimals={0} /><Moved delta={tileDelta(verdict, 'invested')} /></dd>
              </div>
              <div className={LINE}>
                <dt className="font-medium text-ink">Left</dt>
                <dd className={FIGURE}>
                  <span className="num text-2xl font-medium text-ink print:text-xl"><KeptFigure value={shownLeft(verdict)} closed={closed} /></span>
                  <Moved delta={tileDelta(verdict, 'kept')} />
                </dd>
              </div>
              {verdict.kept_rate != null && (
                <div className={LINE}><dt className="text-muted">Left, of what came in</dt><dd><Percent value={verdict.kept_rate} /></dd></div>
              )}
            </dl>
          </Part>

          <div className="space-y-4 print:grid print:grid-cols-2 print:gap-x-6 print:space-y-0">
          <Part title="Where it went" meta={<Amount value={figures.breakdown.total} decimals={0} />}>
            <ul>
              {figures.categories.map(c => (
                <li key={c.category} className={LINE} data-row="category">
                  <span>{categoryLabel(c.category)}</span><Amount value={c.net} decimals={0} />
                </li>
              ))}
              {figures.breakdown.extras.map(e => (
                <li key={e.key} className={`${LINE} text-muted`} data-row="extra">
                  <span>{e.label}{e.count != null && <span className="text-sm"> × {e.count}</span>}</span><Amount value={e.total} decimals={0} />
                </li>
              ))}
              <li className={`${LINE} border-t border-border font-medium`} data-row="total">
                <span>Spent</span><Amount value={figures.breakdown.total} decimals={0} />
              </li>
            </ul>
          </Part>

          <Part title="Spoken for each month" meta={<Amount value={figures.recurring_summary.monthly_total} decimals={0} />}>
            <p className="mb-1 text-sm text-muted">Regular payments, monthly investments included.</p>
            {commitments(figures.recurring).length === 0 ? (
              <p className="text-muted">No monthly commitments spotted.</p>
            ) : (
              <ul>
                {commitments(figures.recurring).map(c => (
                  <li key={c.name} className={LINE} data-row="commitment">
                    <span>{c.name} <span className="text-muted">- {commitmentStatus(c, { over, month }).text}</span></span>
                    <Amount value={c.amount} decimals={0} />
                  </li>
                ))}
              </ul>
            )}
          </Part>

          </div>

          {changes.error ? (
            // Printed too, so the paper says what it lacks; only Retry stays on screen.
            <InlineError what="what changed" error={changes.error} onRetry={changes.reload} retrying={changes.retrying} compact className="print:[&_button]:hidden" />
          ) : hasChanges(changes.data) && (
            <Part title={sinceTitle(changes.data, month)} breaks>
              <ChangeList changes={changes.data} month={month} paper />
            </Part>
          )}

          {/* On paper the checklist stands beside the rest, so the month still fits one page. */}
          <div className="space-y-4 print:grid print:grid-cols-2 print:items-start print:gap-x-6 print:space-y-0">
          {closed && learned && (
            <Part title="Payees remembered this month">
              <p className="text-sm" data-learned>{learnedSentence(learned)}</p>
              {learned.names.length > 0 && <p className="text-sm text-muted">{learned.names.join(', ')}{learned.count > learned.names.length ? ` and ${learned.count - learned.names.length} more` : ''}.</p>}
            </Part>
          )}
          {state.data && (
            <Part title={closed ? 'The checklist as it closed' : 'The checklist so far'} className="print:col-start-2 print:row-span-2 print:row-start-1">
              <ul className="print:text-sm">
                {state.data.checklist.statements.accounts.map(a => (
                  <li key={a.account_id ?? a.name} className="py-0.5">{a.name}: {accountWords(a, month)}</li>
                ))}
                <li className="py-0.5">
                  {state.data.checklist.uncategorised.done
                    ? 'Every transaction has a category'
                    : `${count(state.data.checklist.uncategorised.count, 'transaction')} with no category`}
                </li>
                <li className="py-0.5">
                  {state.data.checklist.to_confirm.done
                    ? 'No best guesses left unchecked'
                    : `${count(state.data.checklist.to_confirm.count, 'best guess', 'best guesses')} not checked`}
                </li>
                <li className="py-0.5">
                  {state.data.checklist.month_over.done
                    ? `${name} was over`
                    : `${count(state.data.checklist.month_over.days_left, 'day')} still to come`}
                </li>
              </ul>
            </Part>
          )}

          <Part title="History">
            {events.length === 0 && !closed ? (
              <p className="text-sm text-muted">This month has not been closed.</p>
            ) : (
              <p className="text-sm" data-event-line>
                {events.map(e => `${e.event === 'close' ? 'Closed' : 'Reopened'} ${storedWhen(e.at)}`).join(' · ')}
              </p>
            )}
          </Part>
          </div>
        </div>
      )}
    </Page>
  )
}
