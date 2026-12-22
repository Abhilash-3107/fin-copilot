import { useEffect, useState } from 'react'
import { Lock } from 'lucide-react'
import { api, getApiToken, setApiToken } from '../lib/api.js'
import { Button, Card, Field, Input } from './ui'

// Opt-in token gate (4.9). When the server has an api_token configured it
// reports auth_required on /api/health (which is itself unauthenticated). If we
// don't yet hold a working token, block the app on a single password prompt and
// verify the entry against a real authenticated call before letting through.
// When no token is configured, this renders children immediately.
export default function TokenGate({ children }) {
  const [state, setState] = useState('checking') // 'checking' | 'ok' | 'locked'
  const [value, setValue] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  async function verify() {
    // /api/config is authenticated; a 200 means our stored token works.
    try {
      await api.get('/config')
      return true
    } catch {
      return false
    }
  }

  useEffect(() => {
    let alive = true
    ;(async () => {
      let health
      try {
        health = await api.get('/health')
      } catch {
        // Health is unauthenticated; a failure here is a server problem, not an
        // auth one - let the app render and surface its own errors.
        if (alive) setState('ok')
        return
      }
      if (!health?.auth_required) {
        if (alive) setState('ok')
        return
      }
      const ok = getApiToken() ? await verify() : false
      if (alive) setState(ok ? 'ok' : 'locked')
    })()
    return () => { alive = false }
  }, [])

  async function submit(e) {
    e.preventDefault()
    setSubmitting(true)
    setError('')
    setApiToken(value.trim())
    const ok = await verify()
    setSubmitting(false)
    if (ok) {
      setState('ok')
    } else {
      setApiToken('')
      setError('That token was not accepted.')
    }
  }

  if (state === 'checking') {
    return <div role="status" className="flex min-h-dvh items-center justify-center bg-ground text-sm text-muted">Loading…</div>
  }

  if (state === 'locked') {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-ground px-4">
        <Card as="form" onSubmit={submit} className="w-full max-w-sm space-y-4">
          <div className="flex items-center gap-2 text-ink">
            <Lock size={16} aria-hidden="true" className="text-muted" />
            <h1 className="text-base font-medium">Access token required</h1>
          </div>
          <p className="text-sm text-muted">
            This copy is protected with a shared token. Enter it to continue - it
            is stored only in this browser.
          </p>
          <Field label="Access token" error={error}>
            <Input
              type="password"
              autoFocus
              value={value}
              onChange={e => setValue(e.target.value)}
              autoComplete="current-password"
            />
          </Field>
          <Button type="submit" variant="primary" className="w-full" disabled={submitting || !value.trim()}>
            {submitting ? 'Checking…' : 'Unlock'}
          </Button>
        </Card>
      </main>
    )
  }

  return children
}
