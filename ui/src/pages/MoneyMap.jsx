import { useEffect, useRef } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { usePeriod } from '../contexts/PeriodContext.jsx'
import AccountFilter from '../components/AccountFilter.jsx'
import Findings from '../components/habits/Findings.jsx'
import FirstMonths from '../components/habits/FirstMonths.jsx'
import { Categories, Frequent, Repeats } from '../components/habits/Lists.jsx'
import MonthColumns from '../components/habits/MonthColumns.jsx'
import { AveragePanel, CategoryPanel, MonthPanel } from '../components/habits/SidePanel.jsx'
import { useHabits, useMonthDetail } from '../components/habits/useHabits.js'
import { categoryLabel, monthValue } from '../components/habits/words.js'
import { Button, InlineError, Page, PageHeader, Section, Skeleton } from '../components/ui'
import { cx } from '../components/ui/cx.js'
import { MONTH_PATTERN } from '../lib/months.js'

const SPANS = [[6, '6 months'], [12, '12 months']]

// Spending habits over months. What is looked at (the stretch, a month, a category) is in the
// address, so Back works and other screens can link to it:
// /money-map/2026-11, /money-map?category=<categories[].key>, ?months=6.
export default function MoneyMap() {
  const navigate = useNavigate()
  const { month: urlMonth } = useParams()
  const [params] = useSearchParams()
  const { month: periodMonth, setMonth, months: ledgerMonths } = usePeriod()
  const { accountId, loading: ledgerLoading } = useLedger()

  const span = params.get('months') === '6' ? 6 : 12
  const chosen = urlMonth && MONTH_PATTERN.test(urlMonth) ? urlMonth : null
  const asked = params.get('category')
  const habits = useHabits(span, accountId, !ledgerLoading)
  const detail = useMonthDetail(chosen, accountId, !ledgerLoading)
  const data = habits.data
  const months = data?.months ?? []
  // A key that names nothing, or nothing in these months, is the normal view.
  const category = data?.categories.find(c => c.key === asked && months.some(m => monthValue(m, c.key))) ?? null
  const categoryKey = category?.key ?? null

  // The month in the address is the month Transactions shows too.
  useEffect(() => { if (chosen && chosen !== periodMonth) setMonth(chosen) }, [chosen, periodMonth, setMonth])

  // After a choice made away from its evidence (a finding, a list below, Close), the
  // evidence comes into view and takes the focus.
  const sideRef = useRef(null)
  const repeatsRef = useRef(null)
  const reveal = useRef(false)
  useEffect(() => {
    if (!reveal.current) return
    reveal.current = false
    sideRef.current?.scrollIntoView?.({ block: 'nearest' })
    sideRef.current?.focus({ preventScroll: true })
  }, [chosen, asked])

  function go({ month = chosen, category: key = categoryKey, stretch = span }, { show = false } = {}) {
    const query = new URLSearchParams()
    if (stretch === 6) query.set('months', '6')
    if (key) query.set('category', key)
    const search = query.toString()
    reveal.current = show
    navigate({ pathname: month ? `/money-map/${month}` : '/money-map', search: search && `?${search}` })
  }

  function showFinding(finding) {
    if (finding.type === 'rising') go({ month: null, category: finding.key }, { show: true })
    else if (finding.type === 'unusual_month') go({ month: finding.month, category: null }, { show: true })
    else {
      repeatsRef.current?.scrollIntoView?.({ block: 'center' })
      repeatsRef.current?.focus({ preventScroll: true })
    }
  }

  const latest = months.at(-1)?.month
  const windowWords = `the last ${span} months`
  const older = months.length > 0 && ledgerMonths.some(m => m < months[0].month)
  // Too little to show habits from. A month named in the address is opened all the same.
  const first = data && !data.enough.compare && !(chosen && months.length > 0)
  const chosenMonth = chosen ? months.find(m => m.month === chosen) ?? { month: chosen, status: null } : null

  return (
    <Page className="space-y-4">
      <PageHeader
        title="Money Map"
        documentTitle="Money Map"
        className="mb-2"
        actions={data && (
          <>
            <AccountFilter className="w-48 max-w-full" />
            {!first && (
              <div role="group" aria-label="Stretch of time" className="flex rounded-control bg-raised p-[3px]">
                {SPANS.map(([value, words]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={span === value}
                    onClick={() => go({ stretch: value })}
                    className={cx('min-h-[38px] cursor-pointer whitespace-nowrap rounded-[6px] px-3.5 pointer-coarse:min-h-11', span === value ? 'bg-ground text-ink' : 'text-muted hover:text-ink')}
                  >
                    {words}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      />
      {habits.error ? (
        <InlineError what="your money map" error={habits.error} onRetry={habits.reload} />
      ) : !data ? (
        <Skeleton label="Pulling it together…" lines={4} />
      ) : first ? (
        <FirstMonths months={months} />
      ) : (
        <>
          <Findings findings={data.findings} latest={latest} invests={data.recurring.some(r => !r.spending)} onShow={showFinding} />
          <div className="grid items-stretch gap-4 lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)] lg:gap-6">
            <Section
              title={category ? `${categoryLabel(category.label)} each month` : 'Spending each month'}
              // Beside a chosen month's long panel it stays in view; otherwise the two end level.
              className={chosen ? 'lg:sticky lg:top-4 lg:self-start' : 'flex flex-col'}
              actions={category && <Button variant="ghost" size="sm" onClick={() => go({ category: null })}>Show all spending</Button>}
            >
              <MonthColumns months={months} average={data.average} category={category} chosen={chosen} onChoose={month => go({ month })} />
            </Section>
            <div ref={sideRef} tabIndex={-1} className="min-w-0 rounded-panel">
              {chosenMonth ? (
                <MonthPanel
                  key={chosen}
                  month={chosenMonth}
                  entry={data.unusual.find(u => u.month === chosen)}
                  average={data.average}
                  latest={latest}
                  detail={detail}
                  account={accountId}
                  onClose={() => go({ month: null }, { show: true })}
                  onCategory={key => go({ category: key })}
                  onRetry={detail.reload}
                />
              ) : category ? (
                <CategoryPanel
                  category={category}
                  older={older}
                  account={accountId}
                  windowWords={windowWords}
                  onClose={() => go({ category: null }, { show: true })}
                />
              ) : (
                <AveragePanel average={data.average} complete={months.filter(m => m.status === 'complete').length} />
              )}
            </div>
          </div>
          <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)] lg:gap-6">
            <Categories
              categories={data.categories}
              months={months}
              trends={data.enough.trends}
              chosen={categoryKey}
              onChoose={key => go({ month: null, category: key }, { show: true })}
            />
            <div className="space-y-4 lg:space-y-6">
              <div ref={repeatsRef} tabIndex={-1} className="rounded-panel">
                <Repeats recurring={data.recurring} average={data.average} account={accountId} />
              </div>
              {data.frequent.length > 0 && <Frequent payees={data.frequent} windowWords={windowWords} older={older} account={accountId} />}
            </div>
          </div>
        </>
      )}
    </Page>
  )
}
