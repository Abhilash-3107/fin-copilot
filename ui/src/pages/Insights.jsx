import { useCallback, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight } from 'lucide-react'
import dayjs from 'dayjs'
import { api } from '../lib/api.js'
import { usePeriod, ALL_TIME } from '../contexts/PeriodContext.jsx'
import PeriodPicker from '../components/PeriodPicker.jsx'
import AccountFilter from '../components/AccountFilter.jsx'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { useLoad } from '../lib/useLoad.js'
import Amount, { Percent } from '../components/Amount.jsx'
import BalanceChart from '../components/BalanceChart.jsx'
import Block from '../components/Block.jsx'
import OtherInNote from '../components/OtherInNote.jsx'
import RecurringPanel from '../components/RecurringPanel.jsx'
import PersonNet from '../components/PersonNet.jsx'
import { Card, DataTable, InlineError, Page, PageHeader, Pill, Section, Skeleton, Stat } from '../components/ui'
import { cx } from '../components/ui/cx.js'
import { tileDelta } from '../lib/tileDelta.js'
import { count } from '../lib/plural.js'
import { txnFilterPath } from '../lib/txnLink.js'
import { coverageLabel, comparisonLabel, comparisonNoteLabel, insightsPath, shortAccountsLabel } from '../lib/period.js'

// The tiles of a verdict strip are cells of one container: its 1px gaps are the hairlines,
// so a tile is bare (no edge of its own) and only paints the ground the hairlines show round.
const CELL = 'bg-surface'

// Row 1: the page's answer to "am I OK this month?". A cash view, so the
// four tiles always reconcile: In = Out + Invested + Kept by construction.
// A friend's payback the pipeline never matched simply lands inside In
// (disclosed via other_in, or unsorted_in while it is not sorted) instead of silently distorting a tile. Deltas are
// measured against `vs` (the server's like-for-like comparison window) and are
// absent altogether when there is none.
function VerdictStrip({ verdict, vs }) {
  const { money_in, money_out, invested, kept, kept_rate, other_in, unsorted_in } = verdict
  const inNote = other_in > 0 || unsorted_in > 0 ? <OtherInNote amount={other_in} unsorted={unsorted_in} className="" /> : null
  return (
    <Card padded={false} className="overflow-hidden">
      <div className="grid grid-cols-2 gap-px bg-rule xl:grid-cols-4">
        <Stat
          bare className={CELL} label="Kept" lead value={<Amount value={kept} decimals={0} />}
          delta={tileDelta(verdict, 'kept')} deltaLabel={vs}
          sub={kept_rate != null ? <><Percent value={kept_rate} /> of money in</> : null}
        />
        <Stat
          bare className={CELL} label="In" value={<Amount value={money_in} decimals={0} />}
          delta={tileDelta(verdict, 'money_in')} deltaLabel={vs} sub={inNote}
        />
        <Stat
          bare className={CELL} label="Out" goodWhen="down" value={<Amount value={money_out} decimals={0} />}
          delta={tileDelta(verdict, 'money_out')} deltaLabel={vs}
        />
        <Stat
          bare className={CELL} label="Invested" value={<Amount value={invested} decimals={0} />}
          delta={tileDelta(verdict, 'invested')} deltaLabel={vs} sub="not part of Out"
        />
      </div>
    </Card>
  )
}

function BalanceSection({ balance }) {
  const { multiple, accountId } = useLedger()
  const empty = balance.no_balances
    ? 'These statements have no running balance to chart.'
    : 'Balance history appears once statements are imported'
  return (
    <Section
      title="Balance over time"
      // With every account selected the line is still one account's, never a sum.
      meta={balance.account && (multiple && !accountId ? `Showing ${balance.account}` : balance.account)}
      className="h-full"
    >
      <BalanceChart points={balance.series} account={balance.account} axis="month" empty={empty} className="h-44" />
    </Section>
  )
}

// Row 2b: the top category shifts against the comparison window, as sentences
// with click-through - the "what changed" a person actually opens the page for.
function WhatChanged({ changes, month, vs, explained = false }) {
  const { accountId: account } = useLedger()
  return (
    <Section title={vs ? `What changed vs ${vs}` : 'What changed'} className="h-full">
      {!vs ? (
        <p className="text-sm text-muted">
          {explained
            ? 'This month is not compared, so nothing is listed here.'
            : 'There is no earlier period to compare with yet.'}
        </p>
      ) : changes.length === 0 ? (
        <p className="text-sm text-muted">No meaningful shifts from {vs}.</p>
      ) : (
        <ul className="space-y-3">
          {changes.map(c => (
            <li key={c.category}>
              <Link
                to={txnFilterPath({ category: c.category, month, account })}
                className="group flex items-baseline justify-between gap-3 text-sm"
              >
                <span className="text-ink group-hover:underline group-hover:underline-offset-4">
                  {c.category} {c.delta > 0 ? 'up' : 'down'}{' '}
                  <Amount value={Math.abs(c.delta)} decimals={0} />
                </span>
                <span className="num whitespace-nowrap text-xs text-muted">
                  <Amount value={c.previous} decimals={0} /> → <Amount value={c.current} decimals={0} />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}

// How a category's spending moved: more is the bad direction, less the good one. The
// arrow and a word say it too, so colour is never the only signal.
function DeltaShort({ delta }) {
  if (delta == null) return null
  if (!delta) return <span className="text-xs text-muted">-</span>
  const up = delta > 0
  const Arrow = up ? ArrowUp : ArrowDown
  return (
    <span className={cx('num inline-flex items-center gap-1 text-xs', up ? 'text-negative' : 'text-positive')}>
      <Arrow size={12} aria-hidden="true" />
      <span className="sr-only">{up ? 'Up' : 'Down'}</span>
      <Amount value={Math.abs(delta)} decimals={0} />
    </span>
  )
}

// A breakdown row: name, bar, amount, change. A phone has no room for four columns, so the
// name and amount share a line and the bar and the change follow under them.
const ROW = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-5 py-3 text-sm sm:grid-cols-[minmax(10rem,1fr)_2fr_6rem_6rem]'
const PHONE_BAR = 'max-sm:order-3 max-sm:col-span-2'
const PHONE_DELTA = 'max-sm:order-4 max-sm:col-span-2 sm:text-right'

// Row 3: one component instead of the old chart + table pair. Each category
// row carries the bar, the net amount, the delta against the comparison window,
// and an expandable subcategory drill-down. Amounts are net of refunds and
// shares friends paid back; where that netting applied, the gross is disclosed.
// The reconciling rows (Transfers and cash, Refunds and paybacks taken off the rows above, other money out)
// and the total follow, so the list always closes on Out.
function CategoryBreakdown({ categories, breakdown, unexplained, month, heading, vs }) {
  const { accountId: account } = useLedger()
  const [expanded, setExpanded] = useState(null)
  const maxNet = Math.max(1, ...categories.map(c => Math.abs(c.net)))
  const hasDeltas = categories.some(c => c.delta != null)
  return (
    <Block title={`Where it went - ${heading}`} meta={hasDeltas && vs ? `vs ${vs}` : null}>
      {categories.length === 0 && breakdown.extras.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-muted">No spending recorded this month.</p>
      ) : (
        <ul>
          {categories.map(c => (
            <li key={c.category} className="border-t border-rule">
              <div className={ROW}>
                <button
                  type="button"
                  onClick={() => setExpanded(expanded === c.category ? null : c.category)}
                  aria-expanded={expanded === c.category}
                  className="flex min-w-0 items-center gap-1.5 rounded-control text-left text-ink hover:underline hover:underline-offset-4 max-sm:order-1"
                  title="Show subcategories"
                >
                  {expanded === c.category
                    ? <ChevronDown size={14} aria-hidden="true" className="shrink-0 text-muted" />
                    : <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-muted" />}
                  <span className="truncate">{c.category}</span>
                </button>
                <div aria-hidden="true" className={cx('h-2 overflow-hidden rounded-full bg-raised', PHONE_BAR)}>
                  <div
                    className="h-full rounded-full bg-hue"
                    style={{ width: `${Math.min(100, (Math.max(c.net, 0) / maxNet) * 100)}%` }}
                  />
                </div>
                <Amount value={c.net} decimals={0} className="text-right text-ink max-sm:order-2" />
                <span className={cx('text-right', PHONE_DELTA)}>
                  <DeltaShort delta={c.delta} />
                </span>
              </div>
              {c.offsets > 0 && (
                <p className="-mt-1 px-5 pb-3 text-xs text-muted">
                  gross <Amount value={c.gross} decimals={0} />, of which{' '}
                  <Amount value={c.offsets} decimals={0} /> was refunded or paid back
                </p>
              )}
              {expanded === c.category && (
                <ul className="pb-3">
                  {c.subcategories.map(s => (
                    <li key={s.name} className="flex items-baseline justify-between gap-3 py-1 pl-10 pr-5 text-xs">
                      <span className="text-muted">{s.name} <span>× {s.count}</span></span>
                      <Amount value={s.total} decimals={0} className="text-muted" />
                    </li>
                  ))}
                  <li className="pl-10 pr-5 pt-1">
                    <Link
                      to={txnFilterPath({ category: c.category, month, account })}
                      className="text-xs font-medium text-ink underline underline-offset-4"
                    >
                      View payments →
                    </Link>
                  </li>
                </ul>
              )}
            </li>
          ))}
          {breakdown.extras.map(e => (
            <li key={e.key} className="border-t border-rule">
              <div className={ROW}>
                {e.key === 'transfers' ? (
                  <Link
                    to={txnFilterPath({ category: 'Transfers', month, account })}
                    className="truncate text-muted hover:text-ink hover:underline hover:underline-offset-4"
                  >
                    {e.label}
                    <span className="ml-1.5 text-xs">× {e.count}</span>
                  </Link>
                ) : (
                  <span className="truncate text-muted">{e.label}</span>
                )}
                <span className="max-sm:hidden" />
                <Amount value={e.total} decimals={0} className="text-right text-muted" />
                <span className="max-sm:hidden" />
              </div>
            </li>
          ))}
          <li className="border-t border-border">
            <div className={cx(ROW, 'font-medium')}>
              <span className="text-ink">Total out</span>
              <span className="max-sm:hidden" />
              <Amount value={breakdown.total} decimals={0} className="text-right text-ink" />
              <span className="max-sm:hidden" />
            </div>
          </li>
        </ul>
      )}
      {unexplained.count > 0 && (
        <Link
          to="/review"
          className="block border-t border-border px-5 py-3 text-sm text-warning transition-colors duration-base hover:bg-raised"
        >
          <Amount value={unexplained.total} decimals={0} /> across {count(unexplained.count, 'payment')} is unexplained - sort them →
        </Link>
      )}
    </Block>
  )
}

// Row 5: net position per named person, for the month the page is showing.
// Intent is unknowable without links, so the framing stays "between you and
// X", never "X owes you". Shares paid back inside expense groups are already
// netted out server-side. The People page has the all-time view.
function PeoplePanel({ people, monthName }) {
  return (
    <Block title={`Sent and received in ${monthName}`}>
      {people.items.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-muted">
          No transfers to or from people in {monthName}. To match transfers to names,{' '}
          <Link to="/people" className="font-medium text-ink underline underline-offset-4">add people</Link>{' '}
          and their UPI handles.
        </p>
      ) : (
        <ul>
          {people.items.map(p => (
            <li key={p.id} className="flex items-center justify-between gap-3 border-t border-rule px-5 py-3 text-sm">
              <div className="min-w-0">
                <p className="truncate text-ink">
                  {p.name}
                  {p.relationship && <span className="ml-2 text-xs text-muted">{p.relationship}</span>}
                </p>
                <p className="num text-xs text-muted">
                  sent <Amount value={p.sent} decimals={0} /> · received <Amount value={p.received} decimals={0} /> · {count(p.count, 'transfer')}
                </p>
              </div>
              <span className="num whitespace-nowrap text-right">
                <PersonNet net={p.net} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </Block>
  )
}

// Row 6: payees with order counts and average ticket, on canonical
// payee keys so ZOMATO and ZOMATO LIMITED are one payee.
function MerchantsPanel({ merchants, heading, month }) {
  const { accountId: account } = useLedger()
  const columns = [
    {
      key: 'name', header: 'Payee', rowHeader: true, stackRole: 'title',
      cell: m => (
        <Link
          to={txnFilterPath({ payeeKeys: m.keys, month, account })}
          state={{ payeeName: m.name }}
          className="hover:underline hover:underline-offset-4"
        >
          {m.name}
        </Link>
      ),
    },
    { key: 'total', header: 'Total', align: 'right', stackRole: 'amount', cell: m => <Amount value={m.total} decimals={0} /> },
    { key: 'count', header: 'Orders', align: 'right', cell: m => <span className="text-muted">{m.count}</span> },
    { key: 'avg', header: 'Avg order', align: 'right', cell: m => <Amount value={m.avg} decimals={0} className="text-muted" /> },
  ]
  return (
    <Block title={`Top payees - ${heading}`}>
      {merchants.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-muted">No spending on payees this month.</p>
      ) : (
        <DataTable
          caption={`Top payees - ${heading}`}
          columns={columns}
          rows={merchants}
          rowKey={m => m.keys.join(',')}
          stackBelow
        />
      )}
    </Block>
  )
}

export default function Insights() {
  const { month: periodMonth, ready } = usePeriod()
  const { accountId, multiple } = useLedger()

  // The page is month-anchored: every number answers "how was this month".
  // "All time" falls back to the latest month with data (the server's default),
  // and the picker (allowAll={false}) shows that month.
  const requestMonth = periodMonth && periodMonth !== ALL_TIME ? periodMonth : null
  const { data, loading, error, reload } = useLoad(useCallback(
    () => api.get(insightsPath(requestMonth, accountId)), [requestMonth, accountId],
  ), { enabled: ready })

  const vs = comparisonLabel(data?.comparison)
  const coverage = coverageLabel(data?.period)
  const behind = shortAccountsLabel(data?.period, { oneAccount: Boolean(accountId) })
  const noComparison = comparisonNoteLabel(data?.comparison_note, data?.prev_month)
  const heading = data?.month ? dayjs(data.month).format('MMMM YYYY') : ''

  return (
    <Page className="space-y-4">
      <PageHeader
        title="Money Map"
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
          </>
        )}
      />
      {behind && <p className="-mt-2 text-sm text-warning">Not every account is covered to the end of the month: {behind}.</p>}
      {noComparison && <p className="-mt-2 text-sm text-muted">{noComparison}</p>}
      {multiple && accountId && data?.month && data.annotation?.total === 0 && (
        <p className="text-sm text-muted">{data.account?.label ?? 'This account'} has no payments in {dayjs(data.month).format('MMMM YYYY')}.</p>
      )}

      {loading ? (
        <Skeleton label="Crunching your numbers…" lines={4} />
      ) : error ? (
        <InlineError what="your Money Map" error={error} onRetry={reload} />
      ) : !data?.month ? (
        <p className="text-sm text-muted">Nothing here yet - add a statement to get started.</p>
      ) : (
        <>
          <VerdictStrip verdict={data.verdict} vs={vs} />

          <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-[3fr_2fr]">
            <BalanceSection balance={data.balance} />
            <WhatChanged changes={data.what_changed} month={data.month} vs={vs} explained={Boolean(noComparison)} />
          </div>

          <CategoryBreakdown
            categories={data.categories} breakdown={data.breakdown}
            unexplained={data.unexplained} month={data.month} heading={heading} vs={vs}
          />

          <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[3fr_2fr]">
            <RecurringPanel items={data.recurring} summary={data.recurring_summary} />
            <PeoplePanel people={data.people} monthName={dayjs(data.month).format('MMMM')} />
          </div>

          <MerchantsPanel merchants={data.merchants} heading={heading} month={data.month} />
        </>
      )}
    </Page>
  )
}
