import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Button, Card } from '../ui'
import { useChat } from '../../contexts/ChatContext.jsx'
import { useToast } from '../../contexts/ToastContext.jsx'
import { api } from '../../lib/api.js'
import { couldnt } from '../../lib/errors.js'
import CheckProgress from './CheckProgress.jsx'

// Where the message box was, after an update that asks for the model to be checked again.
// The check starts at a press and nothing else: it can cost money.
export default function CheckAgain() {
  const { status, refreshStatus } = useChat()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const checking = status.state === 'checking'

  async function ask(action, what) {
    if (busy) return
    setBusy(true)
    try {
      await action()
    } catch (e) {
      toast(couldnt(what, e), 'error')
    } finally {
      refreshStatus()
      setBusy(false)
    }
  }

  return (
    <Card as="section" aria-label="Check this model again" className="space-y-3 text-left">
      <p aria-live="polite" className="text-ink [overflow-wrap:anywhere]">{status.reason}</p>
      {checking
        ? <CheckProgress progress={status.progress} className="" onStop={() => ask(() => api.delete('/chat/check'), 'stop the check')} />
        : (
          <>
            <p className="text-sm text-muted">
              The check asks the model 24 questions about made-up transactions, none of yours.
              {status.hosted && ' Your provider charges a small amount for this, usually a few cents.'}
            </p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <Button variant="primary" disabled={busy} onClick={() => ask(() => api.post('/chat/check'), 'start the check')}>Check this model</Button>
              <Link to="/settings/assistant" className="inline-flex min-h-9 items-center rounded-control text-sm font-medium text-accent hover:underline pointer-coarse:min-h-11">Open Settings</Link>
            </div>
          </>
        )}
    </Card>
  )
}
