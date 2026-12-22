import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, NavLink, Navigate, useParams, useSearchParams } from 'react-router-dom'
import { X } from 'lucide-react'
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
import { SETTINGS_VIEWS, settingsViewForTab } from '../lib/legacyRoutes.jsx'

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
          description="As you sort payments, payees you sort the same way again and again will show up here."
        />
      ) : (
        <Card padded={false} className="overflow-hidden">
          <DataTable caption="Remembered payees" columns={columns} rows={rules} rowKey={ruleId} stackBelow />
        </Card>
      )}
    </section>
  )
}

// Sorting view: when Finance Copilot should ask you. Moving the slider
// repreviews the run summary at the candidate value (developer mode) before saving.
// The draft lives in Settings, so looking at another view and coming back keeps it.
function WhenToAskYou({ devMode, threshold, value, onChange, onSave }) {
  const toast = useToast()
  const [saving, setSaving] = useState(false)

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
          When a guess is less sure than this, the payment waits for you in To sort.
          Guesses at or above it are accepted on their own. Raise it to be asked more
          often, lower it to be asked less.
        </p>
        <Card>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <input
              type="range"
              min="0.5" max="0.99" step="0.01"
              value={value}
              onChange={e => onChange(parseFloat(e.target.value))}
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
          Turn on Developer mode (Settings, Developer) to preview which payments this setting
          would ask you about.
        </p>
      )}
    </div>
  )
}

// The views are links, each with its own address (#/settings/rules), so a link opens one
// and a reload keeps it. On a phone the row scrolls sideways and keeps the current view in
// sight; the current view's underline sits on the row's rule.
function ViewList({ view }) {
  const list = useRef(null)
  useEffect(() => {
    list.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [view])
  return (
    <nav ref={list} aria-label="Settings" className="mb-6 flex overflow-x-auto border-b border-border">
      {SETTINGS_VIEWS.map(v => (
        <NavLink
          key={v.id}
          to={`/settings/${v.id}`}
          className={({ isActive }) => cx(
            '-mb-px inline-flex shrink-0 items-center whitespace-nowrap rounded-t-control border-b-2 px-3 py-2 text-sm transition-colors duration-base pointer-coarse:min-h-11',
            isActive ? 'border-ink text-ink' : 'border-transparent text-muted hover:text-ink',
          )}
        >
          {v.label}
        </NavLink>
      ))}
    </nav>
  )
}

export default function Settings() {
  const toast = useToast()
  const { view } = useParams()
  const [params] = useSearchParams()
  const known = SETTINGS_VIEWS.some(v => v.id === view)
  const [devMode, setDevMode] = useState(false)
  const shareDevMode = useSetDevMode()
  const [threshold, setThreshold] = useState(0.85)
  // What the slider shows: the saved value until it is moved. It survives a change of view.
  const [draft, setDraft] = useState(null)
  const [loading, setLoading] = useState(true)
  // Sorting and Developer show these values: when they did not load, saying so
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
    setDraft(null)
  }

  // No view, an unknown one or an old ?tab= link: the right view, replacing the address. This
  // component stays mounted through it, so an unsaved draft is not lost on the way.
  if (!known) return <Navigate to={`/settings/${settingsViewForTab(view ? null : params.get('tab'))}`} replace />

  return (
    <Page>
      <PageHeader title="Settings" documentTitle={`${SETTINGS_VIEWS.find(v => v.id === view).label} - Settings`} subtitle="Choose how payments get sorted, and look after your data." />

      <ViewList view={view} />

      <div>
        {loading ? (
          <Skeleton lines={3} label="Loading your settings" />
        ) : (
          <>
            {view === 'developer' && configError && configFailed}
            {view === 'developer' && !configError && (
              <Card>
                <div className="flex items-start justify-between gap-6">
                  <div>
                    <h2 id="dev-title" className="text-sm font-medium text-ink">Developer mode</h2>
                    <p id="dev-description" className="mt-1 text-sm text-muted">
                      Show how each payment was sorted - the similar payments it was compared
                      with, the scores, the model's explanation, and a summary of recent runs
                      in Settings, Sorting. This is always recorded, so turning it on also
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

            {view === 'model' && <ModelSettings />}

            {view === 'sorting' && configError && configFailed}
            {view === 'sorting' && !configError && (
              <WhenToAskYou
                devMode={devMode}
                threshold={threshold}
                value={draft ?? threshold}
                onChange={setDraft}
                onSave={saveThreshold}
              />
            )}

            {view === 'categories' && <CategorySettings />}

            {view === 'rules' && (
              <div className="space-y-8">
                <UserRules />
                <ReviewPolicies />
                <RememberedPayees />
              </div>
            )}

            {view === 'data' && <DataSettings />}
          </>
        )}
      </div>
      {version && (
        <p className="mt-8 text-xs text-muted">Finance Copilot v{version}</p>
      )}
    </Page>
  )
}
