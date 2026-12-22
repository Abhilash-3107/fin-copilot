import { useEffect, useId } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, Printer } from 'lucide-react'
import { usePeriod } from '../contexts/PeriodContext.jsx'
import Amount, { Percent } from '../components/Amount.jsx'
import OtherInNote from '../components/OtherInNote.jsx'
import { accountWords, categoryLabel, commitments, commitmentStatus, KeptFigure } from '../components/month/parts.jsx'
import { Button, InlineError, Page, PageHeader, Skeleton } from '../components/ui'
import { comparisonLabel } from '../lib/period.js'
import { learnedSentence, monthName, monthTitle, storedWhen, MONTH_PATTERN, stepsDone } from '../lib/months.js'
import { tileDelta } from '../lib/tileDelta.js'
import { useMonthData } from '../lib/useMonthData.js'
import { count } from '../lib/plural.js'

// One page for a month, the one to keep, print or share: the figures, where they went, what
// was spoken for, what the app learned, the checklist as it closed, and the close and reopen
// history. A closed month reads from its saved snapshot; an open one shows live figures under
// "Not closed yet". Amounts follow the Hide amounts setting, on screen and in print.

function Part({ title, meta, children, className }) {
  const id = useId()
  return (
    <section aria-labelledby={id} className={`break-inside-avoid border-t border-border py-4 first:border-t-0 print:py-1.5 ${className ?? ''}`}>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 id={id} className="text-base font-medium text-ink">{title}</h2>
        {meta && <span className="text-sm text-muted">{meta}</span>}
      </div>
      {children}
    </section>
  )
}

const LINE = 'flex items-baseline justify-between gap-3 py-1 text-sm print:py-0'

// The figure comes first in the page's order and sits at the right edge, its move to its left.
const FIGURE = 'flex flex-row-reverse items-baseline gap-3'

// How far a figure moved against the comparison, in words a printout keeps: the strip's own delta.
function Moved({ delta, goodWhen = 'up' }) {
  if (delta == null) return null
  const rupees = Math.round(delta)
  if (rupees === 0) return <span className="text-xs text-muted">same</span>
  const up = rupees > 0
  const good = (goodWhen === 'up') === up
  return (
    <span className={`num text-xs ${good ? 'text-positive' : 'text-negative'}`}>
      {up ? 'up' : 'down'} <Amount value={Math.abs(rupees)} decimals={0} />
    </span>
  )
}

export default function MonthSummary() {
  const { month: param } = useParams()
  const { setMonth } = usePeriod()
  const month = MONTH_PATTERN.test(param ?? '') ? param : null
  const { insights, state, figures, reload } = useMonthData(month, Boolean(month))

  useEffect(() => { if (month) setMonth(month) }, [month, setMonth])

  const closed = state.data?.state === 'closed'
  const name = month ? monthName(month) : ''
  const loading = insights.loading || (Boolean(insights.data?.month) && state.loading)
  const error = insights.error ?? state.error
  const noPayments = !loading && !error && insights.data && insights.data.month !== month

  const verdict = figures?.verdict
  const vs = comparisonLabel(figures?.comparison)
  const learned = state.data?.summary?.learned
  const events = state.data?.events ?? []
  const over = state.data?.checklist?.month_over?.done ?? false

  return (
    <Page className="print-sheet mx-auto max-w-[45rem] space-y-2 print:max-w-none">
      <div className="print:hidden">
        <Link to={`/month/${month ?? ''}`} className="mb-3 inline-flex items-center gap-1 text-sm text-muted hover:text-ink">
          <ArrowLeft size={14} aria-hidden="true" /> Back to {name || 'this month'}
        </Link>
      </div>
      <PageHeader
        title={month ? `${monthTitle(month)} summary` : 'Month summary'}
        subtitle={state.data && (closed ? `Closed ${storedWhen(state.data.closed_at)}` : 'Not closed yet. These are live figures.')}
        actions={<Button icon={Printer} onClick={() => window.print()} className="print:hidden">Print or save as PDF</Button>}
      />

      {!month ? (
        <p className="text-sm text-muted">That is not a month. Pick one from This month.</p>
      ) : loading ? (
        <Skeleton label="Pulling it together…" lines={4} />
      ) : error ? (
        <InlineError what={`the ${name} summary`} error={error} onRetry={reload} />
      ) : noPayments || !verdict ? (
        <p className="text-sm text-muted">There are no payments in {monthTitle(month)} to summarise.</p>
      ) : (
        <div>
          <Part title="Where it landed" meta={vs ? `change against ${vs}` : 'no comparison'}>
            <dl>
              <div className={LINE}>
                <dt className="font-medium text-ink">Kept</dt>
                <dd className={FIGURE}>
                  <span className="num text-2xl font-medium text-ink print:text-xl"><KeptFigure value={verdict.kept} closed={closed} /></span>
                  <Moved delta={tileDelta(verdict, 'kept')} />
                </dd>
              </div>
              <div>
                <div className={LINE}>
                  <dt>Came in</dt>
                  <dd className={FIGURE}>
                    <Amount value={verdict.money_in} decimals={0} />
                    <Moved delta={tileDelta(verdict, 'money_in')} />
                  </dd>
                </div>
                {/* On its own line, so it never widens the column the deltas line up in. */}
                <OtherInNote amount={verdict.other_in} unsorted={verdict.unsorted_in} className="block text-right text-xs text-muted" />
              </div>
              <div className={LINE}>
                <dt>Went out</dt>
                <dd className={FIGURE}><Amount value={verdict.money_out} decimals={0} /><Moved delta={tileDelta(verdict, 'money_out')} goodWhen="down" /></dd>
              </div>
              <div className={LINE}>
                <dt>Invested</dt>
                <dd className={FIGURE}><Amount value={verdict.invested} decimals={0} /><Moved delta={tileDelta(verdict, 'invested')} /></dd>
              </div>
              {verdict.kept_rate != null && (
                <div className={LINE}><dt className="text-muted">Kept, of what came in</dt><dd><Percent value={verdict.kept_rate} /></dd></div>
              )}
            </dl>
          </Part>

          <div className="print:grid print:grid-cols-2 print:gap-x-6">
          <Part title="Where it went" meta={<Amount value={figures.breakdown.total} decimals={0} />}>
            <ul>
              {figures.categories.map(c => (
                <li key={c.category} className={LINE} data-row="category">
                  <span>{categoryLabel(c.category)}</span><Amount value={c.net} decimals={0} />
                </li>
              ))}
              {figures.breakdown.extras.map(e => (
                <li key={e.key} className={`${LINE} text-muted`} data-row="extra">
                  <span>{e.label}{e.count != null && <span className="text-xs"> × {e.count}</span>}</span><Amount value={e.total} decimals={0} />
                </li>
              ))}
              <li className={`${LINE} border-t border-border font-medium`} data-row="total">
                <span>Went out</span><Amount value={figures.breakdown.total} decimals={0} />
              </li>
            </ul>
          </Part>

          <Part title="Spoken for each month" className="print:border-t-0" meta={<Amount value={figures.recurring_summary.monthly_total} decimals={0} />}>
            {commitments(figures.recurring).length === 0 ? (
              <p className="text-sm text-muted">No monthly commitments spotted.</p>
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

          {closed && learned && (
            <Part title="Payees remembered this month">
              <p className="text-sm" data-learned>{learnedSentence(learned)}</p>
              {learned.names.length > 0 && <p className="text-sm text-muted">{learned.names.join(', ')}{learned.count > learned.names.length ? ` and ${learned.count - learned.names.length} more` : ''}.</p>}
            </Part>
          )}

          {state.data && (
            <Part title={closed ? 'The checklist as it closed' : 'The checklist so far'} meta={`${stepsDone(state.data.checklist)} of 4 done`}>
              <ul className="text-sm">
                {state.data.checklist.statements.accounts.map(a => (
                  <li key={a.account_id ?? a.name} className="py-0.5">{a.name}: {accountWords(a, month)}</li>
                ))}
                <li className="py-0.5">
                  {state.data.checklist.uncategorised.done
                    ? 'Every payment has a category'
                    : `${count(state.data.checklist.uncategorised.count, 'payment')} with no category`}
                </li>
                <li className="py-0.5">
                  {state.data.checklist.to_confirm.done
                    ? 'Every guess is confirmed'
                    : `${count(state.data.checklist.to_confirm.count, 'guess', 'guesses')} to confirm`}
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
      )}
    </Page>
  )
}
