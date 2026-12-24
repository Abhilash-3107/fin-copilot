import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { CalendarDays } from 'lucide-react'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { usePeriod } from '../contexts/PeriodContext.jsx'
import AccountFilter from '../components/AccountFilter.jsx'
import Findings from '../components/habits/Findings.jsx'
import FirstMonths from '../components/habits/FirstMonths.jsx'
import { Categories, Habits } from '../components/habits/Lists.jsx'
import MonthColumns from '../components/habits/MonthColumns.jsx'
import { AveragePanel, CategoryPanel, MonthPanel } from '../components/habits/SidePanel.jsx'
import { useHabits, useMonthDetail } from '../components/habits/useHabits.js'
import { categoryLabel, monthValue, monthWords, spanWords } from '../components/habits/words.js'
import { Button, InlineError, Page, PageHeader, Section, Skeleton } from '../components/ui'
import { cx } from '../components/ui/cx.js'
import { MONTH_PATTERN } from '../lib/months.js'
import { focusTitle } from '../lib/focusTitle.js'
import { joinWords } from '../lib/plural.js'
import { useMediaQuery } from '../lib/useMediaQuery.js'

const SPANS = [[6, '6 months'], [12, '12 months']]

// Which accounts keep a month out of the comparison, when they differ from month to month.
function AccountsNote({ changed, compared }) {
  const since = monthWords(changed.month)
  const has = (list, one, more) => (list.length === 1 ? one : more)
  const { added, returned, without, missed } = changed
  return (
    <p className="text-muted">
      {compared ? 'Some months have other accounts, so they are left out of the comparison.' : 'Changes are not shown yet.'}
      {added.map(a => ` ${a.name} was added in ${monthWords(a.month)}.`)}
      {returned.length > 0 && ` ${joinWords(returned)} ${has(returned, 'has', 'have')} statements again from ${since}.`}
      {without.length > 0 && ` ${joinWords(without)} ${has(without, 'has', 'have')} no statement from ${since} on.`}
      {missed.length > 0 && ` ${joinWords(missed)} ${has(missed, 'has', 'have')} no whole month from ${since} on.`}
    </p>
  )
}

// Brings `el` into view and gives it the focus. Its top is shown when all of it cannot be.
function show(el, part) {
  const target = part ? el.querySelector(`[data-part="${part}"]`) ?? el : el
  const tall = target.getBoundingClientRect().height > window.innerHeight
  target.scrollIntoView?.({ block: tall ? 'start' : 'nearest' })
  el.focus({ preventScroll: true })
}

// Spending habits over months. What is looked at (the stretch, a month, a category) is in the
// address, so Back works and other screens can link to it:
// /money-map/2026-11, /money-map?category=<categories[].key>, ?months=6, and
// /money-map/2026-11?open=categories for a month with "Where it went" open.
export default function MoneyMap() {
  const navigate = useNavigate()
  // A month opened from the year page starts at the title.
  const { state: from } = useLocation()
  useEffect(() => { if (from?.focusTitle) focusTitle() }, [from])
  const { month: urlMonth } = useParams()
  const [params] = useSearchParams()
  const { month: periodMonth, setMonth, months: ledgerMonths } = usePeriod()
  const { accounts, accountId, loading: ledgerLoading } = useLedger()
  // Two columns that flow on their own where there is room for them, one below that.
  const wide = useMediaQuery('(min-width: 1024px)')

  const span = params.get('months') === '6' ? 6 : 12
  const chosen = urlMonth && MONTH_PATTERN.test(urlMonth) ? urlMonth : null
  const asked = params.get('category')
  const showCategories = params.get('open') === 'categories'
  const habits = useHabits(span, accountId, !ledgerLoading)
  const detail = useMonthDetail(chosen, accountId, !ledgerLoading)
  const data = habits.data
  const months = data?.months ?? []
  const complete = months.filter(m => m.status === 'complete')
  // One month is no average.
  const average = complete.length > 1 ? data.average : null
  // With one month to show, its own figures stand where the average would.
  const covered = months.filter(m => m.status !== 'missing')
  const only = !average && covered.length > 0 ? complete.at(-1) ?? covered.at(-1) : null
  const categories = (data?.categories ?? []).map(c => (average ? c : { ...c, average: null }))
  // A key that names nothing, or nothing in these months, is the normal view.
  const category = categories.find(c => c.key === asked && months.some(m => monthValue(m, c.key))) ?? null
  const categoryKey = category?.key ?? null

  // Too little to show habits from. A month named in the address is opened all the same.
  const first = data && !data.enough.compare && !(chosen && months.length > 0)

  // A category that has money in these months but that habits cannot show (too few months, or
  // only in the month still running) is opened where it can be read: in "Where it went" of the
  // month being looked at, or the latest one that has it. This month links here by category.
  const held = !chosen && asked && data && (first || !category)
    ? months.filter(m => monthValue(m, asked)).map(m => m.month)
    : []
  const fallback = held.includes(periodMonth) ? periodMonth : held.at(-1)
  useEffect(() => {
    if (!fallback) return
    setWanted({ month: fallback, category: null, part: 'categories' })
    navigate(`/money-map/${fallback}?open=categories`, { replace: true })
  }, [fallback, navigate])

  // The month in the address is the month Transactions shows too.
  useEffect(() => { if (chosen && chosen !== periodMonth) setMonth(chosen) }, [chosen, periodMonth, setMonth])

  // After a choice made away from its evidence (a finding, a list below, Close, a link from
  // This month), the evidence comes into view and takes the focus, once it is there: a
  // month's figures arrive after the choice.
  const sideRef = useRef(null)
  const repeatsRef = useRef(null)
  const [wanted, setWanted] = useState(() => (showCategories && chosen ? { month: chosen, category: null, part: 'categories' } : null))
  const [repeatsShown, setRepeatsShown] = useState(false)
  const ready = Boolean(data) && (!chosen || Boolean(detail.data || detail.error))
  useEffect(() => {
    if (!wanted || !ready || wanted.month !== chosen || wanted.category !== categoryKey || !sideRef.current) return
    show(sideRef.current, wanted.part)
    setWanted(null)
  }, [wanted, ready, chosen, categoryKey])

  function go({ month = chosen, category: key = categoryKey, stretch = span }, { reveal = false } = {}) {
    const query = new URLSearchParams()
    if (stretch === 6) query.set('months', '6')
    if (key) query.set('category', key)
    const search = query.toString()
    setRepeatsShown(false)
    setWanted(reveal ? { month, category: key } : null)
    // Choosing what is already chosen shows it again, and is no step to go back over.
    if (month !== chosen || key !== categoryKey || stretch !== span) {
      navigate({ pathname: month ? `/money-map/${month}` : '/money-map', search: search && `?${search}` })
    }
  }

  function showFinding(finding) {
    if (finding.type === 'rising') go({ month: null, category: finding.key }, { reveal: true })
    else if (finding.type === 'unusual_month') go({ month: finding.month, category: null }, { reveal: true })
    else {
      setRepeatsShown(true)
      show(repeatsRef.current)
    }
  }

  const rising = data?.findings.find(f => f.type === 'rising')
  const shownFinding = repeatsShown ? 'recurring_total'
    : chosen && data?.findings.some(f => f.month === chosen) ? 'unusual_month'
      : !chosen && rising && rising.key === categoryKey ? 'rising' : null

  const windowWords = spanWords(months)
  const older = months.length > 0 && ledgerMonths.some(m => m < months[0].month)
  const chosenMonth = chosen ? months.find(m => m.month === chosen) ?? { month: chosen, status: null } : null

  function content() {
    const chart = (
      <Section
        title={category ? `${categoryLabel(category.label)} each month` : 'Spending each month'}
        actions={category && <Button variant="ghost" size="sm" onClick={() => go({ category: null })}>Show all spending</Button>}
      >
        <MonthColumns months={months} average={average} category={category} chosen={chosen} onChoose={month => go({ month })} />
      </Section>
    )
    const side = (
      <div ref={sideRef} tabIndex={-1} className="min-w-0 rounded-panel">
        {chosenMonth ? (
          <MonthPanel
            key={`${chosen}${showCategories}`}
            month={chosenMonth}
            entry={data.unusual.find(u => u.month === chosen)}
            average={average}
            months={months}
            detail={detail}
            account={accountId}
            accountName={accounts.find(a => a.id === accountId)?.account_label}
            showCategories={showCategories}
            onClose={() => go({ month: null }, { reveal: true })}
            onCategory={key => go({ category: key })}
            onRetry={detail.reload}
          />
        ) : category ? (
          <CategoryPanel
            category={category}
            compared={data.compared}
            older={older}
            account={accountId}
            windowWords={windowWords}
            onClose={() => go({ category: null }, { reveal: true })}
          />
        ) : (
          <AveragePanel average={average} complete={complete} />
        )}
      </div>
    )
    const list = (
      <Categories
        categories={categories}
        months={months}
        compared={data.compared}
        average={average}
        only={only}
        chosen={categoryKey}
        onChoose={key => go({ month: null, category: key }, { reveal: true })}
      />
    )
    const habitual = (
      <Habits
        recurring={data.recurring}
        average={average}
        changed={Boolean(data.accounts_changed)}
        payees={data.frequent}
        windowWords={windowWords}
        older={older}
        account={accountId}
        repeatsRef={repeatsRef}
      />
    )
    return (
      <>
        {data.accounts_changed && <AccountsNote changed={data.accounts_changed} compared={data.compared} />}
        <Findings
          findings={data.findings}
          compared={data.compared}
          invests={data.recurring.some(r => !r.spending)}
          chosen={shownFinding}
          onShow={showFinding}
        />
        {wide ? (
          <div className="grid grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)] items-start gap-6">
            <div className="min-w-0 space-y-6">{chart}{list}</div>
            <div className="min-w-0 space-y-6">{side}{habitual}</div>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4">{chart}{side}{list}{habitual}</div>
        )}
      </>
    )
  }

  return (
    <Page className="space-y-4">
      <PageHeader
        title="Money Map"
        documentTitle="Money Map"
        className="mb-2"
        actions={<>
          {data && (
            <>
              <AccountFilter className="w-48 max-w-full" />
              {!first && data.history > 6 && (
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
          {/* On the narrowest phone it has a line to itself, in line with what is above. */}
          <Button as={Link} to="/money-map/year" variant="ghost" icon={CalendarDays} className="max-[22rem]:basis-full max-[22rem]:justify-start max-[22rem]:px-0">Year</Button>
        </>}
      />
      {habits.error ? (
        <InlineError what="your money map" error={habits.error} onRetry={habits.reload} />
      ) : !data ? (
        <Skeleton label="Pulling it together…" lines={4} />
      ) : first ? (
        <FirstMonths months={months} />
      ) : content()}
    </Page>
  )
}
