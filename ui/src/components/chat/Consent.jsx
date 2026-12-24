import { useId, useState } from 'react'
import { Button, Card, Switch } from '../ui'
import { useChat } from '../../contexts/ChatContext.jsx'
import { useToast } from '../../contexts/ToastContext.jsx'
import { couldnt } from '../../lib/errors.js'

// Before the first question to a model somewhere else: where it goes and what is sent. It
// takes the place of the message box.
export default function Consent({ onNotNow }) {
  const { status, saveStatus, agree } = useChat()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const titleId = useId()
  const switchId = useId()

  async function save(action) {
    if (busy) return
    setBusy(true)
    try {
      await action()
    } catch (e) {
      toast(couldnt('save that', e), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card as="section" aria-labelledby={titleId} className="text-left">
      <h2 id={titleId} className="text-base font-medium text-ink">Before your first question</h2>
      <p className="mt-1 text-sm text-muted [overflow-wrap:anywhere]">
        Ask AI uses {status.model} at {status.host}. To answer, it is sent your question, your
        category and account names, and the payments it finds.{' '}
        {status.hide_amounts ? 'Amounts are hidden from it.' : 'Amounts are sent with them.'}
      </p>
      <div className="mt-3 flex items-center justify-between gap-4 border-y border-rule py-3">
        <label htmlFor={switchId} className="text-sm text-ink">Hide amounts from this online model</label>
        <Switch
          id={switchId}
          checked={status.hide_amounts}
          onChange={event => save(() => saveStatus({ hide_amounts: event.target.checked }))}
        />
      </div>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onNotNow}>Not now</Button>
        <Button variant="primary" loading={busy} onClick={() => save(agree)}>Agree and continue</Button>
      </div>
    </Card>
  )
}
