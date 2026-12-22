import { useCallback, useState } from 'react'
import { Link } from 'react-router-dom'
import dayjs from 'dayjs'
import { api } from '../lib/api.js'
import { useDevMode } from '../contexts/DevModeContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import { usePeriod, ALL_TIME } from '../contexts/PeriodContext.jsx'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useDemoData } from '../contexts/DemoDataContext.jsx'
import PeriodPicker from '../components/PeriodPicker.jsx'
import AccountFilter from '../components/AccountFilter.jsx'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { useLoad } from '../lib/useLoad.js'
import Amount, { Percent } from '../components/Amount.jsx'
import BalanceChart from '../components/BalanceChart.jsx'
import Block from '../components/Block.jsx'
import OtherInNote from '../components/OtherInNote.jsx'
import {
  Button, Card, EmptyState, InlineError, Page, PageHeader, Pill, Section, Skeleton, Stat, Tooltip,
} from '../components/ui'
import { cx } from '../components/ui/cx.js'
import { tileDelta } from '../lib/tileDelta.js'
import { coverageLabel, isInProgress, comparisonLabel, comparisonNoteLabel, insightsPath, shortAccountsLabel } from '../lib/period.js'
import { txnFilterPath } from '../lib/txnLink.js'
import { annotationSummary, summaryDuration } from '../lib/annotationSummary.js'
import { count } from '../lib/plural.js'
import {
  FilePlus2, TrendingUp, HelpCircle,
  CheckCircle2, ArrowRight, Sparkles,
} from 'lucide-react'
import { couldnt } from '../lib/errors.js'

// A row that goes somewhere: the whole row is the link, so it reads and acts as one.
const ROW_LINK = 'flex items-center gap-3 px-5 py-3 transition-colors duration-base hover:bg-raised'

function ordinal(n) {
  const rest = n % 100
  if (rest >= 11 && rest <= 13) return `${n}th`
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`
}

// The one sentence the page exists for: how the month went, in plain words.
// Tone (colour + verb) carries the judgment so no chart-reading is needed.
// "Kept" is the server's verdict.kept (In - Out - Invested), the same figure
// as the Kept tile and Money Map; what was invested is said next to it.
function VerdictHero({ verdict, period }) {
  const { kept, kept_rate: rate, invested } = verdict
  const monthName = dayjs(period.month).format('MMMM')
  const when = isInProgress(period) ? `${monthName} so far` : monthName
  const tone = rate == null
    ? 'text-muted'
    : rate >= 0.2
      ? 'text-positive'
      : rate >= 0
        ? 'text-warning'
        : 'text-negative'
  const figure = 'font-bold'
  const investedNote = invested > 0 && (
    <>
      {', and invested '}
      <Amount value={invested} decimals={0} className={figure} />
    </>
  )
  return verdict.money_in <= 0 ? (
    <p className="text-base">
      No money came in during {when} - here is where it went.
    </p>
  ) : kept >= 0 ? (
    <p className="text-base">
      In {when}, you kept{' '}
      <Amount value={kept} decimals={0} className={figure} />
      {rate != null && (
        <>
          {' '}-{' '}
          <Percent value={rate} className={cx(figure, tone)} />
          {' of what came in'}
        </>
      )}
      {investedNote}.
    </p>
  ) : (
    <p className="text-base">
      In {when}, you spent{' '}
      <Amount value={Math.abs(kept)} decimals={0} className={figure} />
      {' more than came in'}
      {investedNote}.
    </p>
  )
}

// A tile that is also the way into Money Map. The sections of a verdict strip are cells
// of one container: the hairlines come from its 1px gaps, so a tile is bare (no edge of its own) and only paints the ground the hairlines show round.
const CELL = 'bg-surface transition-colors duration-base hover:bg-raised'

function StatCell({ hint, ...stat }) {
  const tile = <Stat as={Link} to="/insights" bare className={CELL} {...stat} />
  return hint ? <Tooltip content={hint} className="block h-full w-full">{tile}</Tooltip> : tile
}

// A freshly imported month has no annotations, so every insight the page
// could show would be empty or wrong. Until the pipeline runs, hold back
// everything except the honest cash totals - raw credits in, raw debits out -
// and the button that starts the sort. Same card shell as the verdict hero,
// so finishing feels like this surface waking up, not a page swap.
function SetupStage({ annotation, verdict, month, annotating, onSort }) {
  const many = annotation.total !== 1
  return (
    <>
      <Card>
        <p className="text-base">
          {count(annotation.total, 'payment')} from {dayjs(month).format('MMMM')} {many ? 'are' : 'is'} in.
        </p>
        <p className="mt-1 text-sm text-muted">
          They aren't sorted yet - sort them to see the full picture.
        </p>
        <Button variant="primary" icon={Sparkles} loading={annotating} onClick={onSort} className="mt-4">
          {annotating ? 'Sorting…' : 'Sort payments'}
        </Button>
      </Card>
      <Card padded={false} className="overflow-hidden">
        <div className="grid grid-cols-1 gap-px bg-rule sm:grid-cols-2">
          {[['In', verdict.money_in], ['Out', verdict.money_out]].map(([label, value]) => (
            <Stat key={label} label={label} value={<Amount value={value} decimals={0} />} bare className="bg-surface" />
          ))}
        </div>
      </Card>
    </>
  )
}

// One ranked list of things worth doing, each a sentence and a doorway into
// the page where it gets done. Never more than four; an empty list is a
// reward ("all caught up"), not blank space.
function AttentionList({ items, countsError, onRetryCounts }) {
  return (
    <Block title="Needs your attention" className="h-full">
      {countsError && (
        <InlineError
          what="the guesses waiting in Teach Me" error={countsError} onRetry={onRetryCounts}
          className="m-4"
        />
      )}
      {items.length === 0 && countsError ? null : items.length === 0 ? (
        <div className="flex items-center gap-3 px-5 pb-5 pt-2">
          <CheckCircle2 size={20} aria-hidden="true" className="shrink-0 text-positive" />
          <p className="text-sm text-muted">All caught up - nothing needs you right now.</p>
        </div>
      ) : (
        <ul>
          {items.map(item => (
            <li key={item.key} className="border-t border-rule">
              <Link to={item.to} className={cx(ROW_LINK, 'group')}>
                <item.icon size={16} aria-hidden="true" className="shrink-0 text-muted" />
                <span className="min-w-0 flex-1 text-sm text-ink">{item.text}</span>
                <span className="hidden shrink-0 items-center gap-1 text-sm font-medium text-ink sm:flex">
                  {item.cta} <ArrowRight size={14} aria-hidden="true" />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Block>
  )
}

// Balance over time, scoped to the selected month - the same chart Money Map
// shows across all months, narrowed here to how the balance moved through this
// one. The full multi-month view lives on Money Map.
function BalanceCard({ balance, month }) {
  const { multiple, accountId } = useLedger()
  const start = dayjs(month).startOf('month').format('YYYY-MM-DD')
  const end = dayjs(month).endOf('month').format('YYYY-MM-DD')
  const points = balance.series.filter(p => p.date >= start && p.date <= end)
  const empty = balance.no_balances
    ? 'These statements have no running balance to chart.'
    : balance.account
      ? `${points.length === 1 ? 'Only one balance reading for' : 'No balance for'} ${balance.account} in ${dayjs(month).format('MMMM YYYY')}`
      : 'Balance history appears once statements are imported'
  return (
    <Section
      className="h-full"
      title="Balance over time"
      // With every account selected the line is still one account's, never a sum.
      meta={balance.account && (multiple && !accountId ? `Showing ${balance.account}` : balance.account)}
      actions={<Link to="/insights" className="text-sm font-medium text-ink underline-offset-4 hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center">Money Map</Link>}
    >
      <BalanceChart points={points} account={balance.account} axis="day" empty={empty} className="h-44" />
    </Section>
  )
}

// Committed money: the charges that will show up again next month whether or
// not the user does anything. The header is the server's recurring_summary
// (active monthly items) and the rows are those same items, so they always add
// up; irregular and stopped charges are on Money Map, not in this total.
function CommittedCard({ recurring, summary }) {
  // One row per counterparty: the four SIP legs of one platform read as a
  // single commitment to a person, not four look-alike rows.
  const byName = new Map()
  for (const r of recurring.filter(r => r.active && r.cadence === 'monthly')) {
    const g = byName.get(r.name) ?? { ...r, amount: 0, units: 0 }
    g.amount += r.amount
    g.units += 1
    if (r.last_date > g.last_date) g.last_date = r.last_date
    byName.set(r.name, g)
  }
  const committed = [...byName.values()].sort((a, b) => b.amount - a.amount)
  const shown = committed.slice(0, 5)
  const rest = committed.slice(5)
  return (
    <Block
      title="Spoken for each month"
      meta={committed.length > 0 && <Amount value={summary.monthly_total} decimals={0} className="font-medium text-ink" />}
      className="flex h-full flex-col"
    >
      {committed.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-muted">
          No monthly commitments spotted yet - they show up after a few months of statements.
        </p>
      ) : (
        <ul>
          {shown.map(r => (
            <li
              key={`${r.name}-${r.amount}`}
              className="flex items-baseline justify-between gap-3 border-t border-rule px-5 py-2.5 text-sm"
            >
              <span className="min-w-0">
                <span className="block truncate text-ink">{r.name}</span>
                <span className="block text-xs text-muted">
                  {r.units > 1
                    ? `${r.units} ${r.category === 'Investments' ? 'SIPs' : 'charges'}`
                    : `around the ${ordinal(dayjs(r.last_date).date())}`}
                </span>
              </span>
              <Amount value={r.amount} decimals={0} className="text-ink" />
            </li>
          ))}
          {rest.length > 0 && (
            <li className="flex items-baseline justify-between gap-3 border-t border-rule px-5 py-2.5 text-sm text-muted">
              <span>and {rest.length} more</span>
              <Amount value={rest.reduce((sum, r) => sum + r.amount, 0)} decimals={0} />
            </li>
          )}
        </ul>
      )}
      <Link
        to="/insights"
        className="mt-auto block border-t border-border px-5 py-3 text-sm font-medium text-ink transition-colors duration-base hover:bg-raised"
      >
        All subscriptions and SIPs on Money Map →
      </Link>
    </Block>
  )
}

// One glance backward - the top three spending categories, net of refunds and
// paid-back shares - then a line that accounts for everything else on the way
// to Out (the rest of the categories plus the reconciling rows), then a
// hand-off to Money Map for the full picture.
function TopSpendingCard({ categories, breakdown, month }) {
  const { accountId: account } = useLedger()
  const top = categories.slice(0, 3)
  const rest = [...categories.slice(3).map(c => c.net), ...breakdown.extras.map(e => e.total)]
  const maxNet = Math.max(1, ...top.map(c => c.net))
  return (
    <Block title={`Where ${dayjs(month).format('MMMM')}'s money went`} className="flex h-full flex-col">
      {top.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-muted">No spending recorded this month.</p>
      ) : (
        <ul>
          {top.map(c => (
            <li key={c.category} className="border-t border-rule">
              <Link
                to={txnFilterPath({ category: c.category, month, account })}
                className="grid grid-cols-[minmax(6rem,1fr)_2fr_5rem] items-center gap-3 px-5 py-3 text-sm transition-colors duration-base hover:bg-raised"
              >
                <span className="truncate text-ink">{c.category}</span>
                <span aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-raised">
                  <span
                    className="block h-full rounded-full bg-hue"
                    style={{ width: `${Math.min(100, (Math.max(c.net, 0) / maxNet) * 100)}%` }}
                  />
                </span>
                <Amount value={c.net} decimals={0} className="text-right text-ink" />
              </Link>
            </li>
          ))}
          {rest.length > 0 && (
            <li className="grid grid-cols-[minmax(6rem,1fr)_2fr_5rem] items-center gap-3 border-t border-rule px-5 py-3 text-sm text-muted">
              <span>and {rest.length} more</span>
              <span />
              <Amount value={rest.reduce((sum, v) => sum + v, 0)} decimals={0} className="text-right" />
            </li>
          )}
        </ul>
      )}
      <Link
        to="/insights"
        className="mt-auto block border-t border-border px-5 py-3 text-sm font-medium text-ink transition-colors duration-base hover:bg-raised"
      >
        See the full picture on Money Map →
      </Link>
    </Block>
  )
}

// Where the copilot is shakiest: the categories your corrections most often
// changed, weakest first, each with the sample size behind it (4.19). Clicking
// through opens those transactions so you can teach it. Replaces the old filler
// "most of your money went to…" card with something actionable.
function AccuracyCard({ rows, error, onRetry }) {
  // How often a guess was kept is the pipeline's own measure: dev mode only. Everyone sees which categories need them.
  const devMode = useDevMode()
  const weak = rows.slice(0, 4)
  return (
    <Block title="Where your help matters most">
      {error ? (
        <InlineError what="the accuracy figures" error={error} onRetry={onRetry} className="m-4" />
      ) : weak.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-muted">
          Not enough answers yet to spot weak categories. Answer a few in Teach Me
          and the ones that need your help most will show up here.
        </p>
      ) : (
        <ul>
          {weak.map(r => {
            const pct = Math.round(r.accuracy * 100)
            return (
              <li key={r.category} className="border-t border-rule">
                <Link
                  to={txnFilterPath({ category: r.category })}
                  className={`grid items-center gap-3 px-5 py-3 text-sm transition-colors duration-base hover:bg-raised ${devMode ? 'grid-cols-[minmax(6rem,1fr)_2fr_4.5rem]' : 'grid-cols-[1fr_auto]'}`}
                >
                  <span className="truncate text-ink">{r.category}</span>
                  {devMode && (
                    <span aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-raised" title={`${r.confirmed} kept, ${r.changed} changed`}>
                      <span className="block h-full rounded-full bg-chart-2" style={{ width: `${pct}%` }} />
                    </span>
                  )}
                  <span className="num text-right text-muted">
                    {devMode && <span className={pct < 50 ? 'text-warning' : ''}>{pct}%</span>}
                    <span className={devMode ? 'block text-xs' : ''}>{count(r.reviewed, 'answer')}</span>
                  </span>
                </Link>
              </li>
            )
          })}
        </ul>
      )}
    </Block>
  )
}

export default function Dashboard() {
  const toast = useToast()
  const devMode = useDevMode()
  const { refresh: refreshDemoData } = useDemoData()
  const { month: periodMonth, ready } = usePeriod()
  const { accountId, multiple } = useLedger()
  // Each block loads on its own, so one that fails says so in its own place
  // (with Retry) and never reads as "you have no data".
  // Month-anchored like Money Map: "All time" falls back to the latest month
  // with data (the server's default), and the picker (allowAll={false}) shows
  // that month rather than a value the figures do not honour.
  const requestMonth = periodMonth && periodMonth !== ALL_TIME ? periodMonth : null
  const summaryLoad = useLoad(useCallback(
    () => api.get(insightsPath(requestMonth, accountId)), [requestMonth, accountId],
  ), { enabled: ready })
  // Counts only: the queue itself can be thousands of rows long. Low-confidence
  // guesses waiting in Teach Me span every month, not just this one.
  const countsLoad = useLoad(useCallback(() => api.get('/annotations/review-queue/counts'), []))
  const accuracyLoad = useLoad(useCallback(() => api.get('/annotations/accuracy'), []))
  // Sorting, loading the demo and the page's Retry change all three at once.
  const reloadAll = () => { summaryLoad.reload(); countsLoad.reload(); accuracyLoad.reload() }
  const data = summaryLoad.data
  const loading = summaryLoad.loading
  const guessCount = countsLoad.data?.guesses ?? 0
  const accuracy = accuracyLoad.data ?? []
  // Any tracked run (this page, another page, or re-attached after a reload)
  // holds the single job slot, so the sort button waits for it.
  const { job, startAnnotation } = useAnnotationJob()
  const [annotating, setAnnotating] = useState(false)
  const [seedingDemo, setSeedingDemo] = useState(false)

  // Sweep every pending transaction, not just one statement: a multi-statement
  // upload should still resolve with one click. On success the refetch flips
  // annotation.annotated above zero and the full dashboard takes over.
  async function sortTransactions() {
    setAnnotating(true)
    try {
      const result = await startAnnotation({})
      const summary = annotationSummary(result, devMode)
      toast(summary.message, summary.type, summaryDuration(summary))
      reloadAll()
    } catch (e) {
      toast(couldnt('sort', e), 'error')
    } finally {
      setAnnotating(false)
    }
  }

  async function loadDemoData() {
    setSeedingDemo(true)
    try {
      const s = await api.post('/data/demo')
      toast(`Demo loaded: ${count(s.transactions, 'payment')} across ${count(s.months, 'month')}`, 'success', 5000)
      refreshDemoData()
      reloadAll()
    } catch (e) {
      toast(couldnt('load demo data', e), 'error')
    } finally {
      setSeedingDemo(false)
    }
  }

  const vs = comparisonLabel(data?.comparison)
  const coverage = coverageLabel(data?.period)
  const behind = shortAccountsLabel(data?.period, { oneAccount: Boolean(accountId) })
  const noComparison = comparisonNoteLabel(data?.comparison_note, data?.prev_month)
  const attention = []
  if (data?.month) {
    // One figure per fact, over one set: this month's unsorted payments and
    // their money. Guesses to check are a different fact (and span every
    // month, as Teach Me does), so they get their own row.
    const unsorted = data.unexplained.count
    if (unsorted > 0) {
      attention.push({
        key: 'unsorted', icon: HelpCircle, to: '/review',
        text: (
          <>
            {unsorted} {unsorted === 1 ? 'payment' : 'payments'} in {dayjs(data.month).format('MMMM')}{' '}
            {unsorted === 1 ? "isn't" : "aren't"} sorted yet (<Amount value={data.unexplained.total} decimals={0} />)
          </>
        ),
        cta: 'Sort them',
      })
    }
    if (guessCount > 0) {
      attention.push({
        key: 'guesses', icon: Sparkles, to: '/review',
        text: `${guessCount} ${guessCount === 1 ? 'guess' : 'guesses'} to check, across all months`,
        cta: 'Check them',
      })
    }
    // Statements land as whole months after the bank issues them, so "fresh"
    // means "has last month's statement", not "has today's transactions".
    const latestDataMonth = data.months.at(-1)
    const expected = dayjs().subtract(1, 'month').format('YYYY-MM')
    if (latestDataMonth < expected) {
      const missing = dayjs(expected).format('MMMM')
      attention.push({
        key: 'freshness', icon: FilePlus2, to: '/upload',
        text: `Your newest statement is ${dayjs(latestDataMonth).format('MMMM')} - add ${missing}'s to stay current`,
        cta: 'Add statement',
      })
    }
    // The server leaves Uncategorized out of what_changed: the unsorted item below covers it.
    const spike = data.what_changed.find(
      c => c.delta >= 2000 && c.current > 1.75 * Math.max(c.previous, 1)
    )
    if (spike) {
      attention.push({
        key: 'spike', icon: TrendingUp,
        to: txnFilterPath({ category: spike.category, month: data.month, account: accountId }),
        text: (
          <>
            {spike.category} ran <Amount value={spike.delta} decimals={0} /> above{' '}
            {comparisonLabel(data.comparison)} - see what drove it
          </>
        ),
        cta: 'Look closer',
      })
    }
  }

  // One primary button on screen: where the page body has its own next step (sort the payments,
  // add the first statement), it takes the primary and Add statement steps back.
  const ownPrimary = !loading && !summaryLoad.error && (
    !data?.month || (data.annotation?.total > 0 && data.annotation.annotated === 0)
  )

  return (
    <Page className="space-y-4">
      <PageHeader
        title="Your money at a glance"
        documentTitle="Dashboard"
        subtitle={(data?.month || coverage) && (
          <>
            {data?.month && dayjs(data.month).format('MMMM YYYY')}
            {coverage && <Pill tone="warning" className="ml-2 align-middle">{coverage}</Pill>}
          </>
        )}
        actions={(
          <>
            <AccountFilter />
            <PeriodPicker allowAll={false} shown={data?.month} months={data?.months} />
            <Button as={Link} to="/upload" variant={ownPrimary ? 'secondary' : 'primary'} icon={FilePlus2}>Add statement</Button>
          </>
        )}
      />

      {behind && (
        <p className="-mt-2 text-sm text-warning">Not every account is covered to the end of the month: {behind}.</p>
      )}
      {noComparison && <p className="-mt-2 text-sm text-muted">{noComparison}</p>}

      {loading ? (
        <Skeleton label="Pulling it together…" lines={4} />
      ) : summaryLoad.error ? (
        <InlineError what="your dashboard" error={summaryLoad.error} onRetry={reloadAll} />
      ) : !data?.month ? (
        <>
          <EmptyState
            title="Welcome! Let's get your money on the map."
            description="Add a bank statement and every payment gets sorted for you."
            action={(
              <div className="flex flex-wrap items-center justify-center gap-3">
                <Button as={Link} to="/upload" variant="primary">Add your first statement</Button>
                <Button onClick={loadDemoData} loading={seedingDemo}>
                  {seedingDemo ? 'Loading…' : 'Load demo data'}
                </Button>
              </div>
            )}
          />
          <p className="text-center text-sm text-muted">
            No statement handy? The demo fills four months of realistic sample data - remove it
            anytime from the banner or Settings › Data.
          </p>
        </>
      ) : multiple && accountId && data.annotation?.total === 0 ? (
        <EmptyState
          title={`${data.account?.label ?? 'This account'} has no payments in ${dayjs(data.month).format('MMMM YYYY')}.`}
          description="Pick another month, or add its statement for that month on the Add Statement page."
        />
      ) : data.annotation?.total > 0 && data.annotation.annotated === 0 ? (
        <SetupStage
          annotation={data.annotation}
          verdict={data.verdict}
          month={data.month}
          annotating={annotating || job != null}
          onSort={sortTransactions}
        />
      ) : (
        <>
          <Card padded={false} className="overflow-hidden">
            <div className="border-b border-rule px-5 py-4">
              <VerdictHero verdict={data.verdict} period={data.period} />
            </div>
            <div className="grid grid-cols-2 gap-px bg-rule xl:grid-cols-4">
              <StatCell
                label="Kept" lead value={<Amount value={data.verdict.kept} decimals={0} />}
                delta={tileDelta(data.verdict, 'kept')} deltaLabel={vs}
                hint="In - Out - Invested"
              />
              <StatCell
                label="In" value={<Amount value={data.verdict.money_in} decimals={0} />}
                delta={tileDelta(data.verdict, 'money_in')} deltaLabel={vs}
                sub={
                  data.verdict.other_in > 0 || data.verdict.unsorted_in > 0
                    ? <OtherInNote amount={data.verdict.other_in} unsorted={data.verdict.unsorted_in} className="" />
                    : null
                }
              />
              <StatCell
                label="Out" goodWhen="down" value={<Amount value={data.verdict.money_out} decimals={0} />}
                delta={tileDelta(data.verdict, 'money_out')} deltaLabel={vs}
              />
              <StatCell
                label="Invested" value={<Amount value={data.verdict.invested} decimals={0} />}
                delta={tileDelta(data.verdict, 'invested')} deltaLabel={vs}
              />
            </div>
          </Card>

          <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-5">
            <div className="lg:col-span-3">
              <AttentionList items={attention.slice(0, 4)} countsError={countsLoad.error} onRetryCounts={countsLoad.reload} />
            </div>
            <div className="lg:col-span-2">
              <BalanceCard balance={data.balance} month={data.month} />
            </div>
          </div>

          <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2">
            <CommittedCard recurring={data.recurring} summary={data.recurring_summary} />
            <TopSpendingCard categories={data.categories} breakdown={data.breakdown} month={data.month} />
          </div>

          <AccuracyCard rows={accuracy} error={accuracyLoad.error} onRetry={accuracyLoad.reload} />
        </>
      )}
    </Page>
  )
}
