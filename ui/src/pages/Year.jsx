import { useCallback } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import Amount from '../components/Amount.jsx'
import OtherInNote from '../components/OtherInNote.jsx'
import SpendBars from '../components/SpendBars.jsx'
import MonthColumns from '../components/habits/MonthColumns.jsx'
import Opens, { Named } from '../components/habits/Opens.jsx'
import Evidence from '../components/year/Evidence.jsx'
import { gapSentences, yearMonths, yearTitle } from '../components/year/words.js'
import { Button, EmptyState, InlineError, Page, PageHeader, Section, Select, Skeleton } from '../components/ui'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { ALL_TIME, usePeriod } from '../contexts/PeriodContext.jsx'
import { api } from '../lib/api.js'
import { focusTitle } from '../lib/focusTitle.js'
import { count } from '../lib/plural.js'
import { shownLeft, spendRows } from '../lib/spend.js'
import { txnFilterPath } from '../lib/txnLink.js'
import { useLoad } from '../lib/useLoad.js'

const KINDS = [['financial', 'April to March'], ['calendar', 'January to December']]
// A block on screen; on paper, a part under a rule.
const PART = 'print:rounded-none print:border-t print:border-rule print:px-0 print:py-3'
const WHOLE = `${PART} print:break-inside-avoid`

function InAndOut({ verdict }) {
  return (
    <Section title="In and out" className={`@container ${WHOLE}`}>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 @min-[17rem]:grid-cols-2 @min-[46rem]:grid-cols-4 print:grid-cols-4 print:gap-x-3">
        {[
          ['Came in', verdict.money_in],
          ['Spent', verdict.money_out],
          ['Saved', verdict.invested],
          ['Left', shownLeft(verdict)],
        ].map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-muted">{label}</dt>
            <dd className="text-xl font-medium text-ink print:text-base"><Amount value={value} decimals={0} /></dd>
            {label === 'Came in' && (
              <dd><OtherInNote amount={verdict.other_in} unsorted={verdict.unsorted_in} className="text-sm text-muted" /></dd>
            )}
          </div>
        ))}
      </dl>
    </Section>
  )
}

function WhereItWent({ figures }) {
  // A year has no list of its own to open from a row: Transactions is filtered by month.
  const rows = spendRows(figures, Infinity).map(({ to: _to, ...row }) => (
    row.key === 'refunds' && row.total < 0 ? { ...row, label: 'Refunds of earlier spending, taken off' } : row
  ))
  const guessed = rows.reduce((sum, r) => sum + r.guess, 0)
  return (
    <Section title="Where it went" className={WHOLE}>
      {guessed > 0 && (
        <p className="-mt-2 mb-2 text-sm text-muted">The faded part, <Amount value={guessed} decimals={0} />, is our best guess.</p>
      )}
      {rows.length > 0 ? <SpendBars rows={rows} icons /> : <p className="text-muted">Nothing was spent.</p>}
    </Section>
  )
}

function Payees({ payees }) {
  return (
    <Section title="Where you spent most" className={WHOLE}>
      {payees.length === 0 ? <p className="text-muted">No payees to show.</p> : (
        <>
          <ul>
            {payees.map(p => (
              <li key={p.keys.join('|') || p.name}>
                <Link
                  to={txnFilterPath({ payeeKeys: p.keys, month: ALL_TIME })}
                  state={{ payeeName: p.name }}
                  className="flex min-h-13 items-center justify-between gap-4 border-t border-rule py-2 hover:bg-hover"
                >
                  <Named figure={<Amount value={p.total} decimals={0} className="text-ink" />}>
                    <span className="block w-0 min-w-full truncate text-ink print:whitespace-normal print:[overflow-wrap:anywhere]" title={p.name}>{p.name}</span>
                    <span className="block text-sm text-muted">{p.count === 1 ? 'Once' : `${p.count} times`}</span>
                  </Named>
                  <span className="print:hidden"><Opens /></span>
                </Link>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-sm text-muted print:hidden">Opening one shows every month you have added.</p>
        </>
      )}
    </Section>
  )
}

// A year on one page, over all accounts: /money-map/year/2026-27 (April to March) or
// /money-map/year/2026. Without a year, the latest April to March one with transactions.
// It prints as it stands, every heading of the tax totals open.
export default function Year() {
  const navigate = useNavigate()
  const { year: asked } = useParams()
  const { accounts, setAccountId } = useLedger()
  const { months: ledgerMonths } = usePeriod()
  const list = useLoad(useCallback(() => api.get('/years'), []))
  const years = list.data?.years ?? []
  const latest = years.find(y => y.kind === 'financial')
  const key = asked ?? latest?.key
  const known = years.some(y => y.key === key)
  const year = useLoad(useCallback(() => api.get(`/years/${key}`), [key]), { enabled: known })
  // The year before is still held while the next one is on its way.
  const data = known && year.data?.key === key ? year.data : null
  const current = years.find(y => y.key === key)

  // The year is every account, so the month it opens is too.
  function openMonth(month) {
    setAccountId('')
    navigate(`/money-map/${month}`, { state: { focusTitle: true } })
  }
  // Retry goes with the error it was on.
  const retry = load => () => { load.reload(); focusTitle() }

  const months = data ? yearMonths(data.months, ledgerMonths) : []
  const title = current ? yearTitle(current) : 'Year'
  const subtitle = data && (
    <>
      {data.so_far ? 'So far, ' : ''}{count(data.count, 'transaction')}{accounts.length > 1 && ', all accounts'}
      {gapSentences(months).map(words => <span key={words} className="block">{words}</span>)}
    </>
  )

  function content() {
    if (list.error) return <InlineError what="your years" error={list.error} onRetry={retry(list)} />
    if (!list.data) return <Skeleton label="Pulling it together…" lines={4} />
    if (!latest) {
      return (
        <EmptyState
          title="No year to show yet"
          description="Add a statement and its year appears here."
          action={<Button as={Link} to="/add" variant="primary">Add statement</Button>}
        />
      )
    }
    if (!known) {
      return (
        <EmptyState
          title="There are no transactions for that year."
          action={<Button as={Link} to={`/money-map/year/${latest.key}`}>Show {yearTitle(latest)}</Button>}
        />
      )
    }
    if (year.error) return <InlineError what="that year" error={year.error} onRetry={retry(year)} />
    if (!data) return <Skeleton label="Pulling it together…" lines={4} />
    return (
      <>
        <InAndOut verdict={data.verdict} />
        <Section title="Spending each month" className={WHOLE}>
          <MonthColumns year months={months} average={null} onChoose={openMonth} />
        </Section>
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] lg:gap-6 print:block print:space-y-4">
          <WhereItWent figures={data} />
          <Payees payees={data.top_payees} />
        </div>
        <Evidence key={data.key} year={data.key} groups={data.evidence} toCheck={data.evidence_to_check} className={PART} />
      </>
    )
  }

  return (
    <Page className="print-sheet year-sheet space-y-4 lg:space-y-6">
      <Link to="/money-map" className="-mb-2 inline-flex items-center gap-1 rounded-control text-sm text-muted hover:text-ink max-nav:min-h-11 print:hidden">
        <ArrowLeft size={14} aria-hidden="true" /> Money Map
      </Link>
      <PageHeader
        title={title}
        documentTitle={title}
        subtitle={subtitle}
        className="mb-0"
        actions={known && (
          <Select aria-label="Year" value={key} onChange={e => navigate(`/money-map/year/${e.target.value}`)} className="w-64 max-w-full print:hidden">
            {KINDS.map(([kind, label]) => (
              <optgroup key={kind} label={label}>
                {years.filter(y => y.kind === kind).map(y => <option key={y.key} value={y.key}>{yearTitle(y)}</option>)}
              </optgroup>
            ))}
          </Select>
        )}
      />
      {content()}
    </Page>
  )
}
