import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { CheckCircle2, XCircle, Plug, ChevronDown } from 'lucide-react'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { Button, Field, InlineError, Input, Select, Skeleton } from './ui'
import { cx } from './ui/cx.js'
import { count } from '../lib/plural.js'
import { couldnt } from '../lib/errors.js'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'

// Plain words first: where the model runs. Which model it is, is a choice inside that.
const PROVIDERS = [
  { id: 'openai', label: 'Use your own API key', hint: 'Connect Claude, OpenAI or another service.' },
  { id: 'computer', label: 'On this computer', hint: 'Private. Nothing leaves your computer.' },
  { id: 'none', label: 'None', hint: 'Only your rules and remembered payees are used.' },
]
const ON_THIS_COMPUTER = [
  { id: 'ollama', label: 'Ollama', hint: 'Uses a model you run with Ollama.' },
  { id: 'local', label: 'Built-in download', hint: 'Downloads a model once (about 2.7GB), then works offline in the app.' },
]
const runsHere = provider => ON_THIS_COMPUTER.some(p => p.id === provider)
// Whose key it is. The rest follows from that: the address, and the models to pick from. The
// address decides the request that is sent (finance_copilot/pipeline/llm.py), so list a
// service only once the app has categorised with it. `first` is the model a new user gets.
const SERVICES = [
  {
    id: 'claude',
    name: 'Claude',
    company: 'Anthropic',
    address: 'https://api.anthropic.com/v1',
    keys: 'https://platform.claude.com/keys/api-keys',
    keyLooks: 'sk-ant-…',
    first: 'claude-haiku-5-5',
    models: [
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
      { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
      { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    company: 'OpenAI',
    address: 'https://api.openai.com/v1',
    keys: 'https://platform.openai.com/api-keys',
    keyLooks: 'sk-…',
    first: 'gpt-6-luna',
    models: [
      { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
      { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
    ],
  },
  { id: 'other', name: 'Other', models: [] },
]
const TYPED = 'typed'
const serviceById = id => SERVICES.find(s => s.id === id)
// The service a configuration uses; undefined when none was ever set up.
const serviceOf = cfg => cfg.llm_base_url
  ? SERVICES.find(s => s.address && origin(s.address) === origin(cfg.llm_base_url)) ?? serviceById('other')
  : undefined
const modelIn = (service, id) => service?.models.find(m => m.id === id)
// Scheme, host and port. A saved key belongs to them (finance_copilot/model_config.py).
function origin(address) {
  try { return new URL(address).origin } catch { return address ?? '' }
}
const OLLAMA_ADDRESS = 'http://localhost:11434'

// How transactions are matched with ones you have already categorised. Developer detail,
// so it lives under Advanced.
const MATCH_PROVIDERS = [
  { id: 'local', label: 'Built-in', hint: 'Runs inside the app - nothing to install. Downloads a small model (~100MB) the first time.' },
  { id: 'ollama', label: 'Ollama', hint: 'Uses the nomic-embed-text model in your local Ollama.' },
  { id: 'none', label: 'Off', hint: 'Similar transactions are not matched. Your rules still work.' },
]

const CODE = 'block overflow-x-auto rounded-control border border-border bg-ground px-3 py-2 font-mono text-sm text-ink'

// A choice among a few, drawn as a card with a native radio in it: the whole card is the
// label, so it is as easy to hit as the radio, and a keyboard user has the radio's own keys.
function ChoiceCard({ name, checked, disabled = false, onChange, title, children }) {
  return (
    <label
      className={cx(
        'flex items-start gap-3 border-b border-rule py-3 pointer-coarse:min-h-11',
        'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent',
        disabled ? 'cursor-not-allowed' : 'cursor-pointer',
      )}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="mt-1 size-4 shrink-0 accent-accent"
      />
      <div>
        <div className="text-base text-ink">{title}</div>
        <div className="mt-0.5 text-sm text-muted">{children}</div>
      </div>
    </label>
  )
}

// Local-AI management: shows exactly one of (install hint | download button |
// download progress | ready + remove). The model artifact is managed by
// /api/local-llm; inference switches on via the provider radio above.
function LocalAICard() {
  const toast = useToast()
  const [status, setStatus] = useState(null)
  const [job, setJob] = useState(null)

  const refresh = () => api.get('/local-llm/status').then(setStatus).catch(() => {})
  useEffect(() => { refresh() }, [])

  // Poll the download job once a second until it resolves.
  useEffect(() => {
    if (!job || job.status === 'completed' || job.status === 'failed') return undefined
    const t = setInterval(async () => {
      try {
        const j = await api.get(`/annotations/jobs/${job.job_id ?? job.id}`)
        setJob({ ...j, job_id: j.id })
        if (j.status === 'completed') { toast('Local model ready', 'success'); refresh() }
        if (j.status === 'failed') { toast("Couldn't finish the download. Use Resume download to try again.", 'error'); refresh() }
      } catch { /* transient poll error; keep trying */ }
    }, 1000)
    return () => clearInterval(t)
  }, [job, toast])

  async function startDownload() {
    try {
      const j = await api.post('/local-llm/download', {})
      setJob(j)
    } catch (e) {
      toast(couldnt('start the download', e), 'error', 8000)
    }
  }

  async function cancelDownload() {
    try { await api.post('/local-llm/download/cancel') } catch { /* job resolves via poll */ }
  }

  async function removeModel() {
    try {
      await api.delete('/local-llm/model')
      toast('Model removed', 'info')
      refresh()
    } catch (e) {
      toast(couldnt('remove', e), 'error')
    }
  }

  if (!status) return <p className="text-sm text-muted">Checking the model on this computer…</p>

  const downloading = job && (job.status === 'queued' || job.status === 'running')
  const pct = downloading && job.total ? Math.round((job.processed / job.total) * 100) : 0

  return (
    <div className="space-y-3 rounded-control bg-raised px-4 py-3">
      {!status.extra_installed ? (
        <>
          <p className="text-sm text-ink">The local-llm add-on isn't installed.</p>
          <p className="text-sm text-muted">Restart the app with it included:</p>
          <code className={CODE}>{status.install_hint.uvx}</code>
        </>
      ) : downloading ? (
        <>
          <div className="flex items-center justify-between gap-3">
            <p className="num text-sm text-ink">Downloading model… {pct}%</p>
            <Button size="sm" variant="ghost" onClick={cancelDownload}>Cancel</Button>
          </div>
          <div
            role="progressbar"
            aria-label="Downloading the model"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            className="h-1.5 overflow-hidden rounded-full bg-active"
          >
            <div className="h-full bg-accent transition-[width] duration-slow" style={{ width: `${pct}%` }} />
          </div>
          <p className="text-sm text-muted">
            Safe to keep using the app. If the download is interrupted, it resumes where it left off.
          </p>
        </>
      ) : status.model_present ? (
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-ink">
            Model ready <span className="text-sm text-muted">({status.quant}, {(status.size / 1024 ** 3).toFixed(1)}GB on disk)</span>
          </p>
          <Button size="sm" variant="ghost" onClick={removeModel}>Remove model</Button>
        </div>
      ) : (
        <>
          {!status.preflight.ok && (
            <p className="text-sm text-warning">{status.preflight.problems.join(' ')}</p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={startDownload}>
              {status.download_partial ? 'Resume download' : 'Enable local AI'}
            </Button>
            <span className="text-sm text-muted">
              Downloads {(status.size / 1024 ** 3).toFixed(1)}GB once, into your app data folder.
            </span>
          </div>
        </>
      )}
    </div>
  )
}

// A sentence on what is sorting payments right now, from the saved settings
// and what the server can reach. Plain words first; the controls come after it.
function AiStatus({ saved, health, localReady }) {
  let ok = false
  let text = null
  if (saved.llm_provider === 'none') {
    text = health?.ai_message || 'Only your rules and remembered payees are categorising. Add an AI model for the rest.'
  } else if (saved.llm_provider === 'ollama') {
    if (!health) return null
    ok = health.ollama === 'ok'
    text = ok
      ? `Categorising uses ${saved.ollama_model || 'your Ollama model'} through Ollama on your computer. It is reachable.`
      : health.ai_message || "Ollama isn't reachable right now, so only your rules and remembered payees are categorising."
  } else if (saved.llm_provider === 'local') {
    ok = localReady === true
    text = ok
      ? 'Categorising uses the model on this computer.'
      : "The model on this computer isn't ready yet, so only your rules and remembered payees are categorising."
  } else if (serviceOf(saved)?.company) {
    const service = serviceOf(saved)
    const model = modelIn(service, saved.llm_model)?.label ?? saved.llm_model
    text = saved.llm_api_key_set
      ? `Categorising uses ${model} from ${service.company}. Use Test connection to check that it works.`
      : `${model} needs your ${service.company} API key. Until then, only your rules and remembered payees are categorising.`
  } else {
    text = `Categorising uses ${saved.llm_model || 'your model'} from your own service. Use Test connection to check that it works.`
  }
  return (
    <p
      role="status"
      className="flex items-start gap-2 rounded-control bg-raised px-4 py-3 text-sm text-ink"
    >
      <span
        aria-hidden="true"
        className={cx('mt-1.5 size-2 shrink-0 rounded-full', ok ? 'bg-positive' : 'bg-warning')}
      />
      <span>{text}</span>
    </p>
  )
}

// How many categorised transactions are ready to match against, and the one way to get
// the rest ready. Only categorised ones count: they are the ones that serve as
// examples. Update now is there only when something is missing, and says why
// when it can't run (matching off or unreachable, or a job holding the line).
function MatchingCoverage({ health, reloadKey }) {
  const toast = useToast()
  const jobActive = !!useAnnotationJob()?.job
  const [coverage, setCoverage] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => {
    setError(null)
    return api.get('/embeddings/coverage').then(setCoverage).catch(setError)
  }, [])
  // Again whenever the provider is saved or a job ends: both change the numbers.
  useEffect(() => { load() }, [load, reloadKey, jobActive])

  async function update() {
    setBusy(true)
    try {
      const result = await api.post('/embeddings/generate', {})
      toast(result.embedded ? `${count(result.embedded, 'more transaction')} ready to match` : 'Nothing new to match', 'success')
    } catch (e) {
      toast(couldnt('update matching', e), 'error')
    } finally {
      setBusy(false)
      await load()
    }
  }

  if (error) return <InlineError what="the matching status" error={error} onRetry={load} compact />
  if (coverage == null) return <p className="text-sm text-muted">Loading…</p>
  if (coverage.total === 0) return <p className="text-sm text-muted">No categorised transactions to match yet. Add a statement first.</p>

  const missing = coverage.ready < coverage.total
  const blocked = coverage.unavailable
    || (health?.embeddings === 'unavailable' ? "Ollama isn't reachable right now." : null)
    || (jobActive ? 'Finance Copilot is busy categorising. Try again when it finishes.' : null)
  return (
    <div>
      <p className="num text-sm text-ink">
        {coverage.ready} of {count(coverage.total, 'transaction')} ready to match
      </p>
      {missing && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <Button
            size="sm"
            onClick={update}
            disabled={busy || !!blocked}
            aria-describedby={blocked ? 'update-now-reason' : undefined}
          >
            {busy ? 'Updating…' : 'Update now'}
          </Button>
          {blocked && <span id="update-now-reason" className="text-sm text-muted">{blocked}</span>}
        </div>
      )}
    </div>
  )
}

// Settings › Categorising: which AI categorises your transactions, in plain words first,
// then the provider choice (bring your own model: provider, endpoint, model,
// key) with a test-connection button. What the machinery does behind it sits
// under Advanced.
export default function ModelSettings() {
  const toast = useToast()
  const [cfg, setCfg] = useState(null)
  // The settings as stored, which the status sentence describes; `cfg` also
  // holds what is typed but not saved yet.
  const [saved, setSaved] = useState(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState(null)
  const [health, setHealth] = useState(null)
  const [localReady, setLocalReady] = useState(null)
  const [advanced, setAdvanced] = useState(false)
  // Whose key it is (an id in SERVICES), null until one is picked.
  const [serviceId, setServiceId] = useState(null)
  // The model's name is typed, not picked from the list.
  const [typed, setTyped] = useState(false)
  // The address and model last shown for each service, for going back to it.
  const drafts = useRef({})
  // Set by a save that lacked something, so the empty fields say so.
  const [incomplete, setIncomplete] = useState(false)
  // Which of the two on this computer was last chosen, for going back to it.
  const lastHere = useRef('ollama')
  const [addressOpened, setAddressOpened] = useState(false)
  // Missing field (older server) or health not loaded yet: assume available.
  const builtinAvailable = health?.local_embeddings_available !== false

  const [loadError, setLoadError] = useState(null)
  const loadConfig = useCallback(() => {
    setLoadError(null)
    api.get('/config/llm')
      .then(c => {
        setCfg({ ...c, llm_api_key: '' })
        setSaved(c)
        const service = serviceOf(c)
        setServiceId(service?.id ?? null)
        setTyped(!!service && !modelIn(service, c.llm_model))
      })
      .catch(setLoadError)
      .finally(() => setLoading(false))
    api.get('/health').then(setHealth).catch(() => {})
  }, [])
  useEffect(() => { loadConfig() }, [loadConfig])

  // Whether the model on this computer is there, for the status sentence.
  useEffect(() => {
    if (saved?.llm_provider !== 'local') return
    api.get('/local-llm/status').then(st => setLocalReady(!!st.model_present)).catch(() => setLocalReady(false))
  }, [saved?.llm_provider])

  function set(key, value) {
    setCfg(c => ({ ...c, [key]: value }))
    setResult(null)
  }

  const keepDraft = () => {
    if (serviceId) drafts.current[serviceId] = { llm_base_url: cfg.llm_base_url, llm_model: cfg.llm_model }
  }

  function pickService(id) {
    if (id === serviceId) return
    keepDraft()
    const service = serviceById(id)
    const next = drafts.current[id] ?? { llm_base_url: service.address ?? '', llm_model: service.first ?? '' }
    // A key typed for one service is not carried to the next.
    setCfg(c => ({ ...c, ...next, llm_provider: 'openai', llm_api_key: '' }))
    setServiceId(id)
    setTyped(!modelIn(service, next.llm_model))
    setIncomplete(false)
    setResult(null)
  }

  function choose(id) {
    if (id === choice) return
    if (online) keepDraft()
    // With no key of one's own in use, the saved service stays as it is, and its key with it.
    const service = id === 'openai' && drafts.current[serviceId]
      ? drafts.current[serviceId]
      : { llm_base_url: saved.llm_base_url, llm_model: saved.llm_model }
    const llm_provider = id === 'computer' ? lastHere.current : id
    setCfg(c => ({ ...c, ...service, llm_provider, llm_api_key: '' }))
    setIncomplete(false)
    setResult(null)
  }

  function pickModel(value) {
    setTyped(value === TYPED)
    set('llm_model', value === TYPED ? '' : value)
  }

  // Resolves true once the config is persisted; false when the save failed
  // (already toasted), so callers that depend on it can stop.
  async function save() {
    const lacking = Object.values(errors).some(Boolean)
    setIncomplete(lacking)
    if (lacking) return false
    setSaving(true)
    try {
      const payload = {
        llm_provider: cfg.llm_provider,
        ollama_url: cfg.ollama_url,
        ollama_model: cfg.ollama_model,
        llm_base_url: cfg.llm_base_url,
        llm_model: cfg.llm_model,
        embedding_provider: cfg.embedding_provider,
      }
      // Only send the key when the user typed a new one (blank = keep existing).
      if (cfg.llm_api_key) payload.llm_api_key = cfg.llm_api_key
      const updated = await api.put('/config/llm', payload)
      setCfg({ ...updated, llm_api_key: '' })
      setSaved(updated)
      api.get('/health').then(setHealth).catch(() => {})
      toast('AI settings saved', 'success')
      // Matching a different way means every transaction must be
      // matched again before matching works. Start it right away, in the
      // background; matching (not the app) is paused while it runs.
      if (updated.embedding_model_changed) {
        try {
          await api.post('/embeddings/reembed')
          toast('Updating matching in the background. Similar transactions can be matched again when it finishes.', 'info', 8000)
        } catch (e) {
          toast(couldnt('start updating matching', e), 'error')
        }
      }
      return true
    } catch (e) {
      toast(couldnt('save', e), 'error')
      return false
    } finally {
      setSaving(false)
    }
  }

  async function test() {
    setTesting(true)
    setResult(null)
    try {
      // Test hits the *saved* config, so persist first. If that failed, a probe
      // would validate the previous config and could show a misleading green.
      if (!(await save())) {
        setResult({ ok: false, detail: 'Settings were not saved, so nothing was tested.' })
        return
      }
      const r = await api.post('/config/llm/test')
      setResult(r)
    } catch (e) {
      setResult({ ok: false, detail: couldnt('test the connection', e) })
    } finally {
      setTesting(false)
    }
  }

  const keySaved = !!saved?.llm_api_key_set && origin(cfg?.llm_base_url) === origin(saved.llm_base_url)
  const choice = runsHere(cfg?.llm_provider) ? 'computer' : cfg?.llm_provider
  const online = choice === 'openai'
  const service = online ? serviceById(serviceId) : undefined
  const errors = {
    service: online && !service && 'Choose whose key you have.',
    key: service?.company && !keySaved && !cfg.llm_api_key && `Enter your ${service.company} API key.`,
    model: service && !cfg.llm_model?.trim() && 'Enter the name of the model.',
    address: service && !cfg.llm_base_url?.trim() && 'Enter the endpoint.',
  }
  const errorFor = field => (incomplete && errors[field]) || undefined

  if (loadError) return <InlineError what="your model settings" error={loadError} onRetry={loadConfig} />
  if (loading || !cfg) return <Skeleton lines={3} />

  const provider = cfg.llm_provider
  if (runsHere(provider)) lastHere.current = provider
  // The usual Ollama address is nothing to read; another one, or an Ollama that does not
  // answer, is when the address matters.
  const showAddress = addressOpened
    || (!!saved?.ollama_url && saved.ollama_url !== OLLAMA_ADDRESS)
    || health?.ollama === 'unavailable'
  // One filled button on the screen, and only when there is something to save.
  const dirty = !!cfg.llm_api_key || Object.keys(saved ?? {}).some(key => key !== 'llm_api_key' && cfg[key] !== saved[key])

  return (
    <div className="space-y-6">
      <section aria-labelledby="ai-model-title">
        <h2 id="ai-model-title" className="mb-1 text-base font-medium text-ink">Which AI does the categorising</h2>
        <p className="mb-3 max-w-xl text-sm text-muted">
          Your rules and remembered payees categorise what they can. A model, if you connect
          one, takes the rest.
        </p>
        {saved && <div className="mb-3"><AiStatus saved={saved} health={health} localReady={localReady} /></div>}
        <div role="group" aria-labelledby="ai-model-title">
          {PROVIDERS.map(p => {
            const here = p.id === 'computer'
            const checked = choice === p.id
            return (
              <Fragment key={p.id}>
                <ChoiceCard
                  name="provider"
                  checked={checked}
                  onChange={() => choose(p.id)}
                  title={p.label}
                >
                  {p.hint}
                </ChoiceCard>
                {checked && p.id === 'openai' && (
                  <div className="border-b border-rule pb-4 pl-7 pt-3">
                    <div className="max-w-xl space-y-4">
                      <div>
                        <div role="group" aria-labelledby="service-title" aria-describedby={errorFor('service') && 'service-error'}>
                          <p id="service-title" className="mb-1.5 text-sm font-medium text-ink">Provider</p>
                          <div className="flex flex-wrap gap-2">
                            {SERVICES.map(s => (
                              <label
                                key={s.id}
                                className={cx(
                                  'inline-flex min-h-9 cursor-pointer items-center rounded-control border px-4 text-base transition-colors duration-base pointer-coarse:min-h-11',
                                  'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent',
                                  serviceId === s.id ? 'border-accent bg-active font-medium text-ink' : 'border-border text-ink hover:bg-hover',
                                )}
                              >
                                <input type="radio" name="service" checked={serviceId === s.id} onChange={() => pickService(s.id)} className="sr-only" />
                                {s.name}
                              </label>
                            ))}
                          </div>
                        </div>
                        {errorFor('service') && <p id="service-error" className="mt-1.5 text-sm text-negative">{errorFor('service')}</p>}
                      </div>
                      {service && (
                        <>
                          <div className="space-y-1.5">
                            <Field
                              label="API key"
                              hint={keySaved ? 'A key is saved. Leave this blank to keep it.'
                                : saved?.llm_api_key_set ? 'The saved key belongs to another service. Saving this one removes it.'
                                : undefined}
                              error={errorFor('key')}
                            >
                              <Input
                                type="password"
                                autoComplete="off"
                                value={cfg.llm_api_key ?? ''}
                                onChange={e => set('llm_api_key', e.target.value)}
                                placeholder={keySaved ? '••••••••' : service.keyLooks}
                              />
                            </Field>
                            {service.keys && !keySaved && (
                              <p className="text-sm text-muted">
                                <a href={service.keys} target="_blank" rel="noreferrer" className="text-accent underline underline-offset-2">Get a key from {service.company}</a>
                              </p>
                            )}
                          </div>
                          {service.models.length > 0 && (
                            <Field label="Model">
                              <Select value={typed ? TYPED : cfg.llm_model} onChange={e => pickModel(e.target.value)}>
                                {service.models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
                                <option value={TYPED}>Type a model name…</option>
                              </Select>
                            </Field>
                          )}
                          {typed && (
                            <Field label="Model name" hint="Exactly as the service writes it." error={errorFor('model')}>
                              <Input value={cfg.llm_model ?? ''} onChange={e => set('llm_model', e.target.value)} />
                            </Field>
                          )}
                          <Field
                            label="Endpoint"
                            hint={service.address
                              ? 'Filled in for you. Change it only if you use your own.'
                              : 'The address of any OpenAI-compatible service, such as OpenRouter or LM Studio.'}
                            error={errorFor('address')}
                          >
                            <Input
                              value={cfg.llm_base_url ?? ''}
                              onChange={e => set('llm_base_url', e.target.value)}
                              placeholder={service.address ?? 'https://openrouter.ai/api/v1'}
                            />
                          </Field>
                          <p className="text-sm text-muted">
                            Transaction details are sent to {service.address && origin(service.address) === origin(cfg.llm_base_url) ? service.company : 'the service at this endpoint'}.
                          </p>
                        </>
                      )}
                    </div>
                  </div>
                )}
                {here && checked && (
                  <div className="border-b border-rule pb-3 pl-7">
                    <div role="group" aria-label="On this computer">
                      {ON_THIS_COMPUTER.map(kind => (
                        <ChoiceCard
                          key={kind.id}
                          name="on_this_computer"
                          checked={provider === kind.id}
                          onChange={() => set('llm_provider', kind.id)}
                          title={kind.label}
                        >
                          {kind.hint}
                        </ChoiceCard>
                      ))}
                    </div>
                    {provider === 'ollama' && (
                      <div className="mt-3 max-w-xl space-y-3">
                        <Field label="Model">
                          <Input value={cfg.ollama_model ?? ''} onChange={e => set('ollama_model', e.target.value)} placeholder="qwen3.5:4b" />
                        </Field>
                        {showAddress ? (
                          <Field label="Ollama address">
                            <Input autoFocus={addressOpened} value={cfg.ollama_url ?? ''} onChange={e => set('ollama_url', e.target.value)} placeholder={OLLAMA_ADDRESS} />
                          </Field>
                        ) : (
                          <Button size="sm" variant="ghost" className="-ml-3" onClick={() => setAddressOpened(true)}>Change the Ollama address</Button>
                        )}
                      </div>
                    )}
                    {provider === 'local' && <div className="mt-3 max-w-xl"><LocalAICard /></div>}
                  </div>
                )}
              </Fragment>
            )
          })}
        </div>
      </section>

      {/* Advanced: the machinery behind sorting. */}
      <div className="rounded-panel border border-border">
        <button
          type="button"
          onClick={() => setAdvanced(a => !a)}
          aria-expanded={advanced}
          aria-controls="advanced-model-settings"
          className="flex w-full items-center justify-between rounded-panel px-4 py-3 text-sm text-ink transition-colors duration-base hover:bg-hover pointer-coarse:min-h-11"
        >
          Advanced
          <ChevronDown size={16} aria-hidden="true" className={cx('text-muted transition-transform duration-base', advanced && 'rotate-180')} />
        </button>
        {advanced && (
          <div id="advanced-model-settings" className="space-y-5 border-t border-border px-4 py-4">
            <div>
              <h3 className="mb-1 text-sm font-medium text-ink">Matching similar transactions</h3>
              <p className="text-sm text-muted">
                Finance Copilot compares a new transaction with ones you already categorised, so it
                can categorise similar ones on its own. All of it stays on your computer.
              </p>
            </div>

            {health && !health.ai_message && health.embeddings === 'unavailable' && (
              <p className="rounded-control border border-border bg-surface px-3 py-2 text-sm text-muted">
                {health.embedding_provider === 'local'
                  ? <>Matching similar transactions is paused: the built-in matcher isn't available on
                      this Python version. Switch to Ollama below, or run{' '}
                      <code className="font-mono text-ink">uvx --python 3.14 finance-copilot</code>.</>
                  : builtinAvailable
                    ? <>Matching similar transactions is paused because Ollama isn't reachable. Switch
                        to Built-in below to run it inside the app instead.</>
                    : <>Matching similar transactions is paused because Ollama isn't reachable.</>}
              </p>
            )}

            <div>
              <h3 className="mb-1 text-sm font-medium text-ink">How transactions are matched</h3>
              <p className="mb-2 text-sm text-muted">
                Changing this updates matching for every transaction. It runs in the background
                and matching pauses until it's done.
              </p>
              <div>
                {MATCH_PROVIDERS.map(p => {
                  const disabled = p.id === 'local' && !builtinAvailable
                  return (
                    <ChoiceCard
                      key={p.id}
                      name="embedding_provider"
                      checked={cfg.embedding_provider === p.id}
                      disabled={disabled}
                      onChange={() => set('embedding_provider', p.id)}
                      title={p.label}
                    >
                      {disabled
                        ? <>Not available on this Python version. Run <code className="font-mono text-ink">uvx --python 3.14 finance-copilot</code> to use it.</>
                        : p.hint}
                    </ChoiceCard>
                  )
                })}
              </div>
            </div>

            <div>
              <h3 className="mb-1 text-sm font-medium text-ink">Ready to match</h3>
              <MatchingCoverage health={health} reloadKey={saved?.embedding_provider} />
            </div>
          </div>
        )}
      </div>

      {/* Test result banner */}
      {result && (
        <div
          role={result.ok ? 'status' : 'alert'}
          className={cx(
            'flex items-start gap-2 rounded-panel border bg-surface px-3 py-2.5 text-sm',
            result.ok ? 'border-positive text-positive' : 'border-negative text-negative',
          )}
        >
          {result.ok ? <CheckCircle2 size={16} aria-hidden="true" className="mt-0.5 shrink-0" /> : <XCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0" />}
          <span>{result.detail}</span>
        </div>
      )}

      <div className="flex flex-wrap gap-3 pt-1">
        <Button variant={dirty ? 'primary' : 'secondary'} onClick={save} loading={saving}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
        <Button icon={Plug} onClick={test} loading={testing} disabled={provider === 'none'}>
          {testing ? 'Testing…' : 'Test connection'}
        </Button>
      </div>
    </div>
  )
}
