import { useCallback, useEffect } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import dayjs from 'dayjs'
import { usePeriod, ALL_TIME } from '../contexts/PeriodContext.jsx'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import PeriodPicker from '../components/PeriodPicker.jsx'
import Amount from '../components/Amount.jsx'
import PaceChart from '../components/month/PaceChart.jsx'
import { KeptTrend, SpokenFor, TopPayees, WhereItWent } from '../components/month/parts.jsx'
import { EmptyState, InlineError, Page, PageHeader, Section, Skeleton } from '../components/ui'
import { comparisonLabel } from '../lib/period.js'
import { monthTitle, nb, MONTH_PATTERN } from '../lib/months.js'
import { useMonthData } from '../lib/useMonthData.js'

// "₹X out by 15 Nov, ₹Y less than 1-15 Oct": the same words as This month's comparison.
function PaceSentence({ pace, month, vs }) {
  const through = pace.through
  const out = pace.current[through - 1] ?? 0
  // A shorter previous month has no later days: its last total is where it stood.
  const before = pace.previous[Math.min(through, pace.previous.length) - 1] ?? 0
  const diff = Math.round(before - out)
  const when = nb(dayjs(`${month}-${String(through).padStart(2, '0')}`).format('D MMM'))
  return (
    <>
      <Amount value={out} decimals={0} /> out by {when},{' '}
      {diff === 0 ? 'the same as' : <><Amount value={Math.abs(diff)} decimals={0} className={diff > 0 ? 'text-positive' : 'text-negative'} /> {diff > 0 ? 'less than' : 'more than'}</>}{' '}
      {vs}
    </>
  )
}

// The detail behind This month: every category, the payees the money went to, the pace of
// spending and Kept in each month. It follows the same month as This month.
export default function MoneyMap() {
  const navigate = useNavigate()
  const { month: urlMonth } = useParams()
  const { month: periodMonth, setMonth, ready } = usePeriod()
  const monthStates = useMonthStates()

  const fromUrl = urlMonth && MONTH_PATTERN.test(urlMonth) ? urlMonth : null
  const requestMonth = fromUrl ?? (periodMonth && periodMonth !== ALL_TIME ? periodMonth : null)
  const { insights, figures, reload } = useMonthData(requestMonth, ready)
  const data = insights.data

  // The month in the address is the month the Ledger shows too.
  useEffect(() => { if (fromUrl && fromUrl !== periodMonth) setMonth(fromUrl) }, [fromUrl, periodMonth, setMonth])

  const pick = useCallback(next => navigate(`/money-map/${next}`), [navigate])
  const vs = comparisonLabel(figures?.comparison)
  const empty = !insights.loading && !insights.error && !data?.month

  return (
    <Page className="space-y-4">
      <PageHeader
        title="Money Map"
        documentTitle="Money Map"
        subtitle={data?.month ? `Where ${monthTitle(data.month)} went, payee by payee.` : null}
        actions={!empty && <PeriodPicker allowAll={false} shown={data?.month} months={data?.months} onPick={pick} />}
      />
      {insights.loading ? (
        <Skeleton label="Pulling it together…" lines={4} />
      ) : insights.error ? (
        <InlineError what="your money map" error={insights.error} onRetry={reload} />
      ) : empty ? (
        <EmptyState title="Nothing to map yet" description="Add a bank statement and every payment gets sorted for you." />
      ) : (
        <>
          {/* One column on a phone, in this order. From 1024px two rows of two cards that share their
              bottom edges: every category beside the payees, the pace beside Kept each month. Then the
              monthly commitments across the full width, their rows in two columns. */}
          <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-[3fr_2fr]">
            <WhereItWent categories={figures.categories} breakdown={figures.breakdown} month={data.month} fill />
            <TopPayees payees={data.merchants ?? []} month={data.month} fill />
            <Section
              title="Spending pace"
              meta={data.pace.previous && data.pace.through >= 1 && <PaceSentence pace={data.pace} month={data.month} vs={vs} />}
              className="flex h-full flex-col"
            >
              <PaceChart pace={data.pace} month={data.month} previousMonth={data.prev_month} className="min-h-[260px] flex-1" />
            </Section>
            <KeptTrend
              trend={data.kept_trend} month={data.month}
              closedMonths={new Set(Object.entries(monthStates.states).filter(([, s]) => s === 'closed').map(([m]) => m))}
            />
            <div className="lg:col-span-2">
              <SpokenFor recurring={figures.recurring} summary={figures.recurring_summary} month={data.month} over={figures.period?.partial === false} all />
            </div>
          </div>
        </>
      )}
    </Page>
  )
}
