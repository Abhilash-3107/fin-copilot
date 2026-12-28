import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, NavLink, Navigate, useParams, useSearchParams } from 'react-router-dom'
import { X } from 'lucide-react'
import { useSetDevMode } from '../contexts/DevModeContext.jsx'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { useChangeMessage } from '../lib/undo.js'
import { DeveloperInsights } from '../components/RunSummary.jsx'
import ModelSettings from '../components/ModelSettings.jsx'
import DataSettings from '../components/DataSettings.jsx'
import CategorySettings from '../components/CategorySettings.jsx'
import UserRules from '../components/UserRules.jsx'
import ReviewPolicies from '../components/ReviewPolicies.jsx'
import AssistantSettings from '../components/AssistantSettings.jsx'
import AppearanceSettings from '../components/AppearanceSettings.jsx'
import ChangesSettings from '../components/ChangesSettings.jsx'
import {
  Button, Card, DataTable, EmptyState, IconButton, InlineError, Page, PageHeader, Skeleton, Switch,
} from '../components/ui'
import { cx } from '../components/ui/cx.js'
import { useLoad } from '../lib/useLoad.js'
import { txnFilterPath } from '../lib/txnLink.js'
import { couldnt } from '../lib/errors.js'
import { SETTINGS_VIEWS, settingsViewFor } from '../lib/legacyRoutes.jsx'
import { shortName } from '../lib/text.js'

const which = r => (r.direction === 'credit' ? ' (money in)' : '')
const ruleId = r => `${r.counterparty_key}|${r.direction}`

// The payees Unomic categorises without asking, and without an AI model:
// you gave each one a category, and almost always the same one. The list is computed from your
// own choices, so choosing differently for a payee is how you change one.
function RememberedPayees() {
  const toast = useToast()
  const say = useChangeMessage()
  const { data, error, reload, setData: setRules } = useLoad(useCallback(() => api.get('/annotations/learned-rules'), []))
  const rules = data ?? []
  const [dismissing, setDismissing] = useState(null)

  async function dismiss(rule) {
    setDismissing(ruleId(rule))
    try {
      const forgot = await api.delete(
        `/annotations/learned-rules/${encodeURIComponent(rule.counterparty_key)}?direction=${rule.direction}`
      )
      setRules(rs => rs.filter(r => ruleId(r) !== ruleId(rule)))
      say(`Stopped categorising "${shortName(rule.payee)}"${which(rule)} on its own`, forgot?.change_id, { type: 'info' })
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
          {r.direction === 'credit' && <span className="ml-2 text-sm text-muted">money in</span>}
          {r.only_for && <span className="block text-sm text-muted">Only transactions that look like {r.only_for}</span>}
        </span>
      ),
    },
    {
      key: 'category',
      header: 'Category',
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
      // Short, and free to wrap, so the table fits beside the Solon panel at its widest.
      header: 'Chosen',
      align: 'right',
      className: 'text-muted',
      cell: r => `${r.support} of ${r.total} ${r.total === 1 ? 'time' : 'times'}`,
    },
    {
      // Beside the payee on a phone's stacked row.
      key: 'remove',
      header: <span className="sr-only">Remove</span>,
      label: 'Remove',
      align: 'right',
      stackRole: 'end',
      cell: r => (
        <IconButton
          size="sm"
          variant="danger"
          icon={X}
          label={`Stop categorising ${r.payee}${which(r)} on its own`}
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
        Give a payee a category once and Unomic uses it for that payee's transactions
        that wait in Check and for all later ones, no AI needed. The ones already
        categorised stay as they are. If you give the same payee different categories, it asks you
        about new ones until almost all your choices agree. Remove (×) a payee to
        stop using your choices for it. If it has more than one row, they all go; money
        in is kept apart.
      </p>

      {error ? (
        <InlineError what="your remembered payees" error={error} onRetry={reload} />
      ) : data == null ? (
        <Skeleton lines={3} label="Loading your remembered payees" />
      ) : rules.length === 0 ? (
        <EmptyState
          title="No remembered payees yet"
          description="When you categorise a UPI transaction, its payee shows up here."
        />
      ) : (
        <Card padded={false} className="overflow-hidden">
          <DataTable caption="Remembered payees" columns={columns} rows={rules} rowKey={r => `${ruleId(r)}|${r.only_for}`} stackBelow />
        </Card>
      )}
    </section>
  )
}

// The three usual levels: below this, a guess waits in Check.
const LEVELS = [
  { value: 0.95, label: 'Ask me more', hint: 'Fewer mistakes, more to check.' },
  { value: 0.85, label: 'Balanced', hint: 'Asks when it is not fairly sure.' },
  { value: 0.7, label: 'Ask me less', hint: 'Less to check, a few more mistakes.' },
]
const same = (a, b) => Math.abs(a - b) < 1e-9

// When Unomic should ask you: three usual levels, saved as they are chosen, and
// the exact level for anyone who wants it. A stored level that is none of the three is
// shown there as it is; nothing is written until something is chosen. The draft lives in
// Settings, so looking at another view and coming back keeps it.
function WhenToAskYou({ devMode, threshold, value, onChange, onSave }) {
  const toast = useToast()
  const [saving, setSaving] = useState(false)
  const usual = LEVELS.some(level => same(level.value, threshold))
  const dirty = !same(value, threshold)
  const [opened, setOpened] = useState(null)
  const exact = opened ?? (!usual || dirty)

  async function save(level) {
    setSaving(true)
    try {
      await onSave(level)
      toast(`You'll be asked about guesses under ${Math.round(level * 100)}% sure`, 'success')
    } catch (e) {
      toast(couldnt('save', e), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <section aria-labelledby="ask-title">
      <h2 id="ask-title" className="mb-1 text-base font-medium text-ink">When to ask you</h2>
      <p className="mb-1 max-w-xl text-sm text-muted">
        When a guess is not sure enough, the transaction waits for you in Check.
      </p>
      <div role="group" aria-labelledby="ask-title">
        {LEVELS.map(level => (
          <label
            key={level.value}
            className="flex cursor-pointer items-start gap-3 border-b border-rule py-3 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent pointer-coarse:min-h-11"
          >
            <input
              type="radio"
              name="when_to_ask"
              checked={same(level.value, threshold)}
              // Not disabled while saving: that would drop the focus of someone using the keys.
              onChange={() => { if (!saving) { onChange(null); save(level.value) } }}
              className="mt-1 size-4 shrink-0 accent-accent"
            />
            <div>
              <div className="text-base text-ink">{level.label}</div>
              <div className="mt-0.5 text-sm text-muted">{level.hint}</div>
            </div>
          </label>
        ))}
      </div>
      <Button size="sm" variant="ghost" className="mt-2 -ml-3" aria-expanded={exact} onClick={() => setOpened(!exact)}>
        Set the exact level
      </Button>
      {exact && (
        <div className="mt-2">
          <p className="mb-3 max-w-xl text-sm text-muted">
            Guesses less sure than this wait for you. Guesses at or above it are accepted on
            their own.
          </p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <input
              type="range"
              min="0.5" max="0.99" step="0.01"
              value={value}
              onChange={e => onChange(parseFloat(e.target.value))}
              aria-label="Ask you about guesses less sure than this"
              className="min-w-48 flex-1 accent-accent"
            />
            <span className="num w-24 text-right text-base font-medium text-ink">
              {Math.round(value * 100)}% sure
            </span>
            <Button variant={dirty ? 'primary' : 'secondary'} onClick={() => save(value)} disabled={!dirty || saving}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
          {dirty && (
            <p className="mt-2 text-sm text-warning">
              {devMode ? `Preview below reflects ${Math.round(value * 100)}% - not saved yet.` : 'Not saved yet.'}
            </p>
          )}
          {!devMode && (
            <p className="mt-2 max-w-xl text-sm text-muted">
              Turn on Developer mode below to preview which transactions this setting would ask you about.
            </p>
          )}
        </div>
      )}
    </section>
  )
}

// The views are links, each with its own address (#/settings/rules), so a link opens one
// and a reload keeps it. Beside the view on a wide window, above it on a narrow one.
function ViewList() {
  return (
    <nav aria-label="Settings" className="flex flex-wrap gap-1 lg:flex-col lg:flex-nowrap lg:self-start">
      {SETTINGS_VIEWS.map(v => (
        <NavLink
          key={v.id}
          to={`/settings/${v.id}`}
          className={({ isActive }) => cx(
            'inline-flex items-center whitespace-nowrap rounded-control px-3 py-2 text-base transition-colors duration-base pointer-coarse:min-h-11',
            isActive ? 'bg-active text-ink' : 'text-muted hover:text-ink',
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
  if (!known) return <Navigate to={`/settings/${settingsViewFor(view, params.get('tab'))}`} replace />

  return (
    <Page>
      <PageHeader title="Settings" documentTitle={`${SETTINGS_VIEWS.find(v => v.id === view).label} - Settings`} />

      <div className="grid gap-4 lg:grid-cols-[11.25rem_minmax(0,1fr)] lg:gap-6">
        <ViewList />

        <div className="min-w-0">
          {loading ? (
            <Skeleton lines={3} label="Loading your settings" />
          ) : (
            <>
              {view === 'categorising' && (
                <Card className="space-y-6">
                  <ModelSettings />
                  <div className="space-y-6 border-t border-rule pt-6">
                    {configError ? configFailed : (
                      <>
                        <WhenToAskYou
                          devMode={devMode}
                          threshold={threshold}
                          value={draft ?? threshold}
                          onChange={setDraft}
                          onSave={saveThreshold}
                        />
                        <div className="flex items-start justify-between gap-6 border-t border-rule pt-6">
                          <div>
                            <h2 id="dev-title" className="text-base font-medium text-ink">Developer mode</h2>
                            <p id="dev-description" className="mt-1 max-w-xl text-sm text-muted">
                              Show how each transaction was categorised - the similar ones it was compared
                              with, the scores, the model&apos;s explanation, and a summary of recent runs
                              here. This is always recorded, so turning it on also explains earlier ones.
                              Solon then shows tokens, tools and what was sent for each answer. These are
                              recorded only while this is on, and kept with the conversation.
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
                        {devMode && <DeveloperInsights threshold={draft ?? threshold} />}
                      </>
                    )}
                  </div>
                </Card>
              )}

              {view === 'categories' && <CategorySettings />}

              {view === 'rules' && (
                <div className="space-y-8">
                  <UserRules />
                  <ReviewPolicies />
                  <RememberedPayees />
                </div>
              )}

              {view === 'assistant' && <AssistantSettings />}

              {view === 'changes' && <ChangesSettings />}

              {view === 'data' && <DataSettings />}

              {view === 'appearance' && <AppearanceSettings />}
            </>
          )}
        </div>
      </div>
      {version && (
        <p className="mt-8 text-sm text-muted">Unomic v{version}</p>
      )}
    </Page>
  )
}
