import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { X, SlidersHorizontal, Cpu, GraduationCap, BookOpen, Database, FolderTree } from 'lucide-react'
import { useSetDevMode } from '../contexts/DevModeContext.jsx'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { DeveloperInsights } from '../components/RunSummary.jsx'
import ModelSettings from '../components/ModelSettings.jsx'
import DataSettings from '../components/DataSettings.jsx'
import CategorySettings from '../components/CategorySettings.jsx'
import UserRules from '../components/UserRules.jsx'
import ReviewPolicies from '../components/ReviewPolicies.jsx'
import {
  Button, Card, DataTable, EmptyState, IconButton, InlineError, Page, PageHeader, Skeleton, Switch,
} from '../components/ui'
import { cx } from '../components/ui/cx.js'
import { useLoad } from '../lib/useLoad.js'
import { txnFilterPath } from '../lib/txnLink.js'
import { couldnt } from '../lib/errors.js'

const ruleId = r => `${r.counterparty_key}|${r.direction}`

// The payees Finance Copilot sorts without asking, and without an AI model:
// each one was sorted the same way, by you, enough times. The list is computed
// from your own sorting, so sorting a payee differently is how you change one.
function RememberedPayees() {
  const toast = useToast()
  const { data, error, reload, setData: setRules } = useLoad(useCallback(() => api.get('/annotations/learned-rules'), []))
  const rules = data ?? []
  const [dismissing, setDismissing] = useState(null)

  async function dismiss(rule) {
    setDismissing(ruleId(rule))
    try {
      await api.delete(
        `/annotations/learned-rules/${encodeURIComponent(rule.counterparty_key)}?direction=${rule.direction}`
      )
      setRules(rs => rs.filter(r => ruleId(r) !== ruleId(rule)))
      const which = rule.direction === 'credit' ? ' (money in)' : ''
      toast(`Stopped sorting "${rule.payee}"${which} on its own`, 'info')
    } catch (e) {
      toast(couldnt('stop that', e), 'error')
    } finally {
      setDismissing(null)
    }
  }

  const columns = [
    {
      key: 'payee',
      header: 'Payee',
      stackRole: 'title',
      cell: r => (
        <span>
          <Link to={txnFilterPath({ payeeKeys: [r.counterparty_key] })} className="rounded-control hover:underline">
            {r.payee}
          </Link>
          {r.direction === 'credit' && <span className="ml-2 text-xs text-muted">money in</span>}
        </span>
      ),
    },
    {
      key: 'category',
      header: 'Category',
      className: 'whitespace-nowrap',
      // One element, so a phone's stacked row keeps "Housing › Rent" together.
      cell: r => (
        <span>
          {r.category}
          {r.subcategory && <span className="text-muted"> › {r.subcategory}</span>}
        </span>
      ),
    },
    {
      key: 'support',
      header: 'Sorted this way',
      align: 'right',
      className: 'whitespace-nowrap text-muted',
      cell: r => `${r.support} of ${r.total} ${r.total === 1 ? 'time' : 'times'}`,
    },
    {
      // Beside the payee on a phone's stacked row.
      key: 'remove',
      header: 'Remove',
      align: 'right',
      stackRole: 'end',
      cell: r => (
        <IconButton
          size="sm"
          variant="danger"
          icon={X}
          label={`Stop sorting ${r.payee} on its own`}
          onClick={() => dismiss(r)}
          disabled={dismissing === ruleId(r)}
        />
      ),
    },
  ]

  return (
    <section aria-labelledby="remembered-title">
      <h2 id="remembered-title" className="mb-1 text-base font-medium text-ink">Remembered payees</h2>
      <p className="mb-3 max-w-xl text-sm text-muted">
        When you sort a payee the same way enough times, Finance Copilot sorts its
        payments for you, no AI needed. This list follows your sorting: sort a payee
        differently to change one. Remove (×) one to stop it - useful once you've added
        that person to People and they're handled there.
      </p>

      {error ? (
        <InlineError what="your remembered payees" error={error} onRetry={reload} />
      ) : data == null ? (
        <Skeleton lines={3} label="Loading your remembered payees" />
      ) : rules.length === 0 ? (
        <EmptyState
          title="No remembered payees yet"
          description="As you sort payments in Teach Me, payees you sort the same way again and again will show up here."
        />
      ) : (
        <Card padded={false} className="overflow-hidden">
          <DataTable caption="Remembered payees" columns={columns} rows={rules} rowKey={ruleId} stackBelow />
        </Card>
      )}
    </section>
  )
}

// Teach Me tab: when Finance Copilot should ask you. Moving the slider
// repreviews the run summary at the candidate value (developer mode) before saving.
function WhenToAskYou({ devMode, threshold, onSave }) {
  const toast = useToast()
  const [value, setValue] = useState(threshold)
  const [saving, setSaving] = useState(false)
  useEffect(() => { setValue(threshold) }, [threshold])

  const dirty = Math.abs(value - threshold) > 1e-9

  async function save() {
    setSaving(true)
    try {
      await onSave(value)
      toast(`You'll be asked about guesses under ${Math.round(value * 100)}% sure`, 'success')
    } catch (e) {
      toast(couldnt('save', e), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-8">
      <section aria-labelledby="ask-title">
        <h2 id="ask-title" className="mb-1 text-base font-medium text-ink">When to ask you</h2>
        <p className="mb-4 max-w-xl text-sm text-muted">
          When a guess is less sure than this, the payment waits for you in Teach Me.
          Guesses at or above it are accepted on their own. Raise it to be asked more
          often, lower it to be asked less.
        </p>
        <Card>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <input
              type="range"
              min="0.5" max="0.99" step="0.01"
              value={value}
              onChange={e => setValue(parseFloat(e.target.value))}
              aria-label="Ask you about guesses less sure than this"
              className="min-w-48 flex-1 accent-primary"
            />
            <span className="num w-24 text-right text-base font-medium text-ink">
              {Math.round(value * 100)}% sure
            </span>
            <Button variant="primary" onClick={save} disabled={!dirty || saving}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
          {dirty && (
            <p className="mt-2 text-xs text-warning">
              {devMode ? `Preview below reflects ${Math.round(value * 100)}% - not saved yet.` : 'Not saved yet.'}
            </p>
          )}
        </Card>
      </section>

      {devMode ? (
        <DeveloperInsights threshold={value} />
      ) : (
        <p className="max-w-xl text-sm text-muted">
          Turn on Developer mode (General tab) to preview which payments this setting
          would ask you about.
        </p>
      )}
    </div>
  )
}

// The Teach Me tab was called Insights: old links and bookmarks still open it.
const RENAMED_TABS = { insights: 'teach' }

const TABS = [
  { id: 'general', label: 'General', icon: SlidersHorizontal },
  { id: 'ai', label: 'AI & Model', icon: Cpu },
  { id: 'teach', label: 'Teach Me', icon: GraduationCap },
  { id: 'categories', label: 'Categories', icon: FolderTree },
  { id: 'rules', label: 'Rules', icon: BookOpen },
  { id: 'data', label: 'Data', icon: Database },
]

// The tab row is a tablist: one tab stop (the selected tab), the arrow keys move between
// the tabs, Home and End jump to the ends, and Enter or Space opens the one with focus.
// A tab that fetches is not opened by passing over it, so the arrows only move focus.
function Tabs({ active, onSelect }) {
  const refs = useRef({})
  function onKeyDown(event) {
    const at = TABS.findIndex(t => t.id === document.activeElement?.dataset.tab)
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: TABS.length - 1 }[event.key]
    if (to === undefined || at < 0) return
    event.preventDefault()
    refs.current[TABS[(to + TABS.length) % TABS.length].id]?.focus()
  }
  return (
    <div role="tablist" aria-label="Settings" onKeyDown={onKeyDown} className="mb-6 flex gap-1 overflow-x-auto border-b border-border">
      {TABS.map(t => {
        const Icon = t.icon
        const selected = active === t.id
        return (
          <button
            key={t.id}
            ref={node => { refs.current[t.id] = node }}
            type="button"
            role="tab"
            id={`settings-tab-${t.id}`}
            data-tab={t.id}
            aria-selected={selected}
            aria-controls="settings-panel"
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(t.id)}
            className={cx(
              '-mb-px inline-flex items-center gap-1.5 whitespace-nowrap rounded-t-control border-b-2 px-3 py-2 text-sm transition-colors duration-base pointer-coarse:min-h-11',
              selected ? 'border-ink text-ink' : 'border-transparent text-muted hover:text-ink',
            )}
          >
            <Icon size={16} aria-hidden="true" />
            {t.label}
          </button>
        )
      })}
    </div>
  )
}

export default function Settings() {
  const toast = useToast()
  // The tab lives in the URL (#/settings?tab=ai) so a link can open it and a
  // reload keeps it. General is the default and leaves the URL bare.
  const [params, setParams] = useSearchParams()
  const requested = params.get('tab')
  const wanted = Object.hasOwn(RENAMED_TABS, requested) ? RENAMED_TABS[requested] : requested
  const tab = TABS.some(t => t.id === wanted) ? wanted : 'general'
  const setTab = id => setParams(id === 'general' ? {} : { tab: id }, { replace: true })
  // Rewrite an old tab id in the address, so a reload or a copied link keeps the new one.
  useEffect(() => {
    if (Object.hasOwn(RENAMED_TABS, requested)) setParams({ tab: RENAMED_TABS[requested] }, { replace: true })
  }, [requested, setParams])
  const [devMode, setDevMode] = useState(false)
  const shareDevMode = useSetDevMode()
  const [threshold, setThreshold] = useState(0.85)
  const [loading, setLoading] = useState(true)
  // General and Teach Me show these values: when they did not load, saying so
  // beats showing defaults that look like the saved settings.
  const [configError, setConfigError] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [version, setVersion] = useState(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    api.get('/health').then(h => setVersion(h.version)).catch(() => {})
    setConfigError(null)
    api.get('/config')
      .then(cfg => {
        setDevMode(!!cfg.dev_mode)
        if (typeof cfg.confidence_threshold === 'number') setThreshold(cfg.confidence_threshold)
      })
      .catch(setConfigError)
      .finally(() => setLoading(false))
    return () => { mounted.current = false }
  }, [attempt])

  const configFailed = (
    <InlineError what="your settings" error={configError} onRetry={() => setAttempt(n => n + 1)} />
  )

  async function setDev(next) {
    setSaving(true)
    try {
      const cfg = await api.put('/config', { dev_mode: next })
      setDevMode(!!cfg.dev_mode)
      shareDevMode(!!cfg.dev_mode)
      toast(next ? 'Developer mode on' : 'Developer mode off', 'success')
    } catch (e) {
      toast(couldnt('save', e), 'error')
    } finally {
      setSaving(false)
    }
  }

  async function saveThreshold(value) {
    const cfg = await api.put('/config', { confidence_threshold: value })
    if (typeof cfg.confidence_threshold === 'number') setThreshold(cfg.confidence_threshold)
  }

  return (
    <Page>
      <PageHeader title="Settings" subtitle="Choose how payments get sorted, and look after your data." />

      <Tabs active={tab} onSelect={setTab} />

      <div role="tabpanel" id="settings-panel" aria-labelledby={`settings-tab-${tab}`}>
        {loading ? (
          <Skeleton lines={3} label="Loading your settings" />
        ) : (
          <>
            {tab === 'general' && configError && configFailed}
            {tab === 'general' && !configError && (
              <Card>
                <div className="flex items-start justify-between gap-6">
                  <div>
                    <h2 id="dev-title" className="text-sm font-medium text-ink">Developer mode</h2>
                    <p id="dev-description" className="mt-1 text-sm text-muted">
                      Show how each payment was sorted - the similar payments it was compared
                      with, the scores, the model's explanation, and a summary of recent runs
                      in the Teach Me tab. This is always recorded, so turning it on also
                      explains payments sorted earlier.
                    </p>
                  </div>
                  <Switch
                    aria-labelledby="dev-title"
                    aria-describedby="dev-description"
                    checked={devMode}
                    disabled={saving}
                    onChange={event => setDev(event.target.checked)}
                  />
                </div>
              </Card>
            )}

            {tab === 'ai' && <ModelSettings />}

            {tab === 'teach' && configError && configFailed}
            {tab === 'teach' && !configError && (
              <WhenToAskYou devMode={devMode} threshold={threshold} onSave={saveThreshold} />
            )}

            {tab === 'categories' && <CategorySettings />}

            {tab === 'rules' && (
              <div className="space-y-8">
                <UserRules />
                <ReviewPolicies />
                <RememberedPayees />
              </div>
            )}

            {tab === 'data' && <DataSettings />}
          </>
        )}
      </div>
      {version && (
        <p className="mt-8 text-xs text-muted">Finance Copilot v{version}</p>
      )}
    </Page>
  )
}
