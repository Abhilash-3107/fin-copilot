import { useId, useState } from 'react'
import { Button, Card, Switch } from '../ui'
import { useChat } from '../../contexts/ChatContext.jsx'
import { useToast } from '../../contexts/ToastContext.jsx'
import { couldnt } from '../../lib/errors.js'

// Before the first question to a model somewhere else: where it goes and what is sent. It
// takes the place of the message box.
export default function Consent({ threadKey, waiting, onNotNow }) {
  const { status, saveStatus, agree, setWaiting, notNow } = useChat()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const titleId = useId()
  const switchId = useId()
  const questionId = useId()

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
        Ask AI uses {status.model} at {status.host}. It is sent your question as you type it, and
        what it looks up to answer: the names of your accounts, categories, people and groups, your
        rules, and the names, dates, notes, tags and bank descriptions of transactions.{' '}
        {status.hide_amounts
          ? 'Numbers in those are replaced before sending and filled in here, though a provider that tried could still work some amounts out.'
          : 'Numbers in those are sent as they are.'}
        {' '}It can prepare changes, and nothing changes without your approval.
      </p>
      {waiting != null && (
        <div className="mt-3">
          <label htmlFor={questionId} className="text-sm text-muted">Your question</label>
          <textarea
            id={questionId}
            rows={2}
            maxLength={4000}
            value={waiting}
            onChange={event => setWaiting(threadKey, event.target.value)}
            className="mt-1 block max-h-40 w-full resize-y rounded-control border border-control bg-surface px-3 py-2 text-base text-ink"
          />
        </div>
      )}
      <div className="mt-3 flex items-center justify-between gap-4 border-y border-rule py-3">
        <label htmlFor={switchId} className="text-sm text-ink">Hide amounts from this online model</label>
        <Switch
          id={switchId}
          checked={status.hide_amounts}
          onChange={event => save(() => saveStatus({ hide_amounts: event.target.checked }))}
        />
      </div>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={() => { notNow(threadKey); onNotNow() }}>Not now</Button>
        <Button variant="primary" loading={busy} onClick={() => save(agree)}>Agree and continue</Button>
      </div>
    </Card>
  )
}
