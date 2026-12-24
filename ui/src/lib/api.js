const BASE = '/api'
const TOKEN_KEY = 'fc_api_token'

// A FastAPI 422 sends `detail` as a list of {loc, msg} items, not a string.
// Turn whatever arrived into one sentence a person can read.
export function describeDetail(detail) {
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail)) {
    return detail
      .map(item => {
        if (typeof item === 'string') return item
        const msg = String(item?.msg ?? '').replace(/^Value error, /, '')
        const field = Array.isArray(item?.loc) ? item.loc.filter(p => p !== 'body' && p !== 'query').join('.') : ''
        return field && msg ? `${field}: ${msg}` : msg
      })
      .filter(Boolean)
      .join('. ')
  }
  if (detail && typeof detail === 'object') return describeDetail(detail.detail ?? detail.message ?? '')
  return detail == null ? '' : String(detail)
}

export class ApiError extends Error {
  // `body` is the whole JSON answer when there was one: a few refusals carry
  // more than a sentence (an upload that needs an answer says what it needs).
  constructor(status, message, body = null) {
    super(describeDetail(message))
    this.status = status
    this.name = 'ApiError'
    this.body = body
  }
}

// Optional shared-secret token for a deliberate LAN bind (4.9). Persisted in
// localStorage and sent on every request; empty means no auth, the default.
export function getApiToken() {
  try { return localStorage.getItem(TOKEN_KEY) || '' } catch { return '' }
}
export function setApiToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch { /* storage unavailable; token just won't persist */ }
}

// What a refused request is thrown as.
async function refusal(res) {
  const text = await res.text()
  let detail = text
  let body = null
  try {
    const parsed = JSON.parse(text)
    detail = parsed.detail ?? text
    body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch (_) {}
  // A write into a closed month means this screen's idea of the month is stale: tell the screens
  // that keep month states, so a drawer locks at once instead of failing again.
  if (res.status === 409 && body?.code === 'month_closed' && typeof window !== 'undefined') {
    window.dispatchEvent(new Event('fc:month-closed'))
  }
  return new ApiError(res.status, detail, body)
}

// A POST whose answer is read as it arrives: the response itself, once it is not a refusal.
export async function apiStream(path, json, signal) {
  const headers = { 'Content-Type': 'application/json' }
  const token = getApiToken()
  if (token) headers['Authorization'] = `Bearer ${token}`
  const res = await fetch(BASE + path, { method: 'POST', headers, body: JSON.stringify(json), signal })
  if (!res.ok) throw await refusal(res)
  return res
}

export async function apiFetch(path, options = {}) {
  const { json, ...rest } = options
  const headers = { ...rest.headers }

  if (json !== undefined) {
    headers['Content-Type'] = 'application/json'
    rest.body = JSON.stringify(json)
  }

  const token = getApiToken()
  if (token) headers['Authorization'] = `Bearer ${token}`

  const res = await fetch(BASE + path, { ...rest, headers })
  if (!res.ok) throw await refusal(res)

  const contentType = res.headers.get('content-type') ?? ''
  if (res.status === 204 || !contentType.includes('application/json')) {
    return null
  }
  return res.json()
}

// Fetch a file through the token-aware client and save it, so downloads work
// under token auth (a plain <a href> can't set the Authorization header).
export async function downloadFile(path, fallbackName = 'download') {
  const token = getApiToken()
  const headers = token ? { Authorization: `Bearer ${token}` } : {}
  const res = await fetch(BASE + path, { headers })
  if (!res.ok) throw new ApiError(res.status, await res.text())
  const disposition = res.headers.get('content-disposition') ?? ''
  const match = disposition.match(/filename=([^;]+)/)
  const name = match ? match[1].trim().replace(/"/g, '') : fallbackName
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

export const api = {
  get:    (path)           => apiFetch(path),
  post:   (path, json)     => apiFetch(path, { method: 'POST',   json }),
  put:    (path, json)     => apiFetch(path, { method: 'PUT',    json }),
  patch:  (path, json)     => apiFetch(path, { method: 'PATCH',  json }),
  delete: (path)           => apiFetch(path, { method: 'DELETE' }),
  // For multipart/form-data - do NOT set Content-Type; browser sets boundary automatically
  upload: (path, formData) => apiFetch(path, { method: 'POST', body: formData }),
}

// Poll an existing job id until it finishes.
// onProgress receives the job row ({status, processed, total, ...}) on each poll.
// Resolves with the AutoAnnotateResult; rejects if the job fails.
//
// A failed poll is not a failed job: the worker keeps running server-side, so a
// transient error (a 5xx, a dropped connection) is retried. Only a 4xx (job
// gone, auth) or MAX_POLL_FAILURES consecutive errors give up.
export const MAX_POLL_FAILURES = 5

export async function pollAnnotationJob(jobId, onProgress, pollMs = 1000) {
  let failures = 0
  for (;;) {
    await new Promise(r => setTimeout(r, pollMs))
    let job
    try {
      job = await api.get(`/annotations/jobs/${jobId}`)
    } catch (err) {
      const clientError = err instanceof ApiError && err.status >= 400 && err.status < 500
      if (clientError || ++failures >= MAX_POLL_FAILURES) throw err
      continue
    }
    failures = 0
    onProgress?.(job)
    if (job.status === 'completed') return job.result
    if (job.status === 'failed') throw new ApiError(500, job.error || 'Categorising did not finish')
  }
}

// Another background job holds the server's single job slot.
export class JobBusyError extends Error {
  constructor(kind) {
    const what = {
      annotate: 'Categorising is already running',
      reembed: 'Matching is being updated',
      model_download: 'A model download is in progress',
    }[kind] ?? 'Another background job is running'
    super(`${what} - try again when it finishes`)
    this.name = 'JobBusyError'
    // A conflict, not a dropped connection: the reason is worth showing as written.
    this.status = 409
  }
}

// Start a background auto-annotate job and poll until it finishes.
//
// The server runs one job at a time and re-attaches a second request to the
// one in flight. That's the same run only if it's an annotate job for the same
// scope; anything else (a re-embed, another statement's run) would hand back
// someone else's result as this run's, so it's reported as busy instead.
export async function runAnnotationJob(body, onProgress, pollMs = 1000) {
  const started = await api.post('/annotations/auto-annotate/jobs', body)
  const sameRun =
    started.kind === 'annotate' &&
    (started.statement_id ?? null) === (body.statement_id ?? null) &&
    !body.transaction_ids
  if (started.attached && !sameRun) throw new JobBusyError(started.kind)
  return pollAnnotationJob(started.job_id, onProgress, pollMs)
}

// Return the currently in-flight annotation job, or null. Used to re-attach the
// progress card after a page reload (the server keeps working; React state was lost).
export async function getActiveAnnotationJob() {
  const jobs = await api.get('/annotations/jobs?active=1')
  return jobs[0] ?? null
}
