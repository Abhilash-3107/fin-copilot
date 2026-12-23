import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { FilePlus2, Lock, Printer } from 'lucide-react'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { usePeriod, ALL_TIME } from '../contexts/PeriodContext.jsx'
import { useDemoData } from '../contexts/DemoDataContext.jsx'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import PeriodPicker from '../components/PeriodPicker.jsx'
import ActionMenu from '../components/ActionMenu.jsx'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import { Checklist, Finding, SpokenFor, VerdictStrip, WhereItWentTop } from '../components/month/parts.jsx'
import { Button, Card, InlineError, Page, PageHeader, Pill, Skeleton } from '../components/ui'
import { comparisonLabel, comparisonNoteLabel, shortAccountsLabel } from '../lib/period.js'
import { couldnt } from '../lib/errors.js'
import { count } from '../lib/plural.js'
import { closedDay, monthName, monthTitle, MONTH_PATTERN } from '../lib/months.js'
import { useMonthData } from '../lib/useMonthData.js'

// What closing does, said before it does it.
function closeWords(name) {
  return `Closing ${name} locks its figures and writes its one-page summary. Renames and notes still work, and you can reopen it any time.`
}
function reopenWords(name) {
  return `Reopening ${name} unlocks its payments and deletes its saved summary. Closing it again writes a new one. The reopening is logged.`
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

export default function Month() {
  const toast = useToast()
  const navigate = useNavigate()
  const { month: urlMonth } = useParams()
  const { month: periodMonth, setMonth, ready } = usePeriod()
  const { reload: reloadLedger } = useLedger()
  const { refresh: refreshDemoData } = useDemoData()
  const monthStates = useMonthStates()

  const fromUrl = urlMonth && MONTH_PATTERN.test(urlMonth) ? urlMonth : null
  const requestMonth = fromUrl ?? (periodMonth && periodMonth !== ALL_TIME ? periodMonth : null)
  const { insights, state, shown, figures, snapshot, reload } = useMonthData(requestMonth, ready)
  const data = insights.data
  const month = state.data?.month ?? shown

  // The month in the address is the month the Ledger shows too.
  useEffect(() => { if (fromUrl && fromUrl !== periodMonth) setMonth(fromUrl) }, [fromUrl, periodMonth, setMonth])

  const [confirm, setConfirm] = useState(null)
  const [closing, setClosing] = useState(false)
  const [seedingDemo, setSeedingDemo] = useState(false)

  const closedState = state.data?.state === 'closed'
  const name = month ? monthName(month) : ''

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

  async function loadDemoData() {
    setSeedingDemo(true)
    try {
      const s = await api.post('/data/demo')
      toast(`Demo loaded: ${count(s.transactions, 'payment')} across ${count(s.months, 'month')}`, 'success', 5000)
      refreshDemoData()
      reloadLedger()
      monthStates.reload()
      reload()
    } catch (e) {
      toast(couldnt('load demo data', e), 'error')
    } finally {
      setSeedingDemo(false)
    }
  }

  const pick = useCallback(next => navigate(`/month/${next}`), [navigate])

  const vs = comparisonLabel(figures?.comparison)
  const noComparison = comparisonNoteLabel(data?.comparison_note, data?.prev_month)
  const behind = shortAccountsLabel(figures?.period)
  const checklist = state.data?.checklist
  const empty = !insights.loading && !insights.error && !data?.month

  const closedOn = state.data?.closed_at ? closedDay(state.data.closed_at) : null
  const title = month ? (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {monthTitle(month)}
      {closedState && <Pill tone="accent" icon={Lock}>Closed{closedOn ? ` ${closedOn}` : ''}</Pill>}
    </span>
  ) : 'This month'

  return (
    <Page className="space-y-4">
      <PageHeader
        title={title}
        documentTitle={month ? `${monthTitle(month)}` : 'This month'}
        subtitle={figures?.verdict && state.data
          ? <Finding verdict={figures.verdict} vs={vs} period={figures.period} closed={closedState} />
          : null}
        actions={!empty && (
          <>
            <PeriodPicker allowAll={false} shown={data?.month} months={data?.months} onPick={pick} />
            {closedState && (
              <Button as={Link} to={`/month/${month}/summary`} icon={Printer}>Summary</Button>
            )}
            <Button as={Link} to="/statements" icon={FilePlus2}>Add statements</Button>
            {closedState && (
              <ActionMenu label={`Actions for ${name}`} items={[{ label: `Reopen ${name}`, onSelect: () => setConfirm('reopen') }]} />
            )}
          </>
        )}
      />
      {behind && <p className="-mt-2 text-sm text-warning">Not every account is covered to the end of the month: {behind}.</p>}
      {noComparison && !closedState && <p className="-mt-2 text-sm text-muted">{noComparison}</p>}

      {insights.loading ? (
        <Skeleton label="Pulling it together…" lines={4} />
      ) : insights.error ? (
        <InlineError what="your month" error={insights.error} onRetry={reload} />
      ) : empty ? (
        <>
          <Card className="flex flex-col items-center gap-3 px-6 py-10 text-center">
            <h2 className="text-base font-medium text-ink">Welcome! Let's get your money on the map.</h2>
            <p className="max-w-sm text-sm text-muted">Add a bank statement and every payment gets sorted for you.</p>
            <div className="flex flex-wrap items-center justify-center gap-3">
              <Button as={Link} to="/statements" variant="primary">Add your first statement</Button>
              <Button onClick={loadDemoData} loading={seedingDemo}>{seedingDemo ? 'Loading…' : 'Load demo data'}</Button>
            </div>
          </Card>
          <p className="text-center text-sm text-muted">
            No statement handy? The demo fills four months of realistic sample data. Remove it
            anytime from the banner or in Settings, under Data.
          </p>
        </>
      ) : (
        <>
          <VerdictStrip verdict={figures.verdict} vs={vs} closed={closedState} />

          {state.error ? (
            <Card>
              <InlineError what="the checklist for this month" error={state.error} onRetry={state.reload} />
            </Card>
          ) : state.data ? (
            <Checklist month={month} state={state.data} onClose={() => setConfirm('close')} closing={closing} learned={state.data.summary?.learned ?? null} />
          ) : (
            <Skeleton label="Loading the checklist…" lines={4} />
          )}

          <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2">
            <WhereItWentTop categories={figures.categories} breakdown={figures.breakdown} month={data.month} />
            <SpokenFor recurring={figures.recurring} summary={figures.recurring_summary} month={data.month} over={checklist?.month_over.done ?? false} />
          </div>
          {snapshot && <p className="sr-only">These figures are the ones saved when {name} was closed.</p>}
        </>
      )}

      <ConfirmDialog
        open={confirm === 'close'}
        title={`Close ${name}?`}
        description={closeWords(name)}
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
