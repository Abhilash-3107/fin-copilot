import { useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import dayjs from 'dayjs'
import { Button, Card, InlineError, Skeleton, Switch } from './ui'
import ConfirmDialog from './ConfirmDialog.jsx'
import AnswerText from './chat/AnswerText.jsx'
import { dotDigits } from './Amount.jsx'
import { useChat } from '../contexts/ChatContext.jsx'
import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import { api } from '../lib/api.js'
import { couldnt } from '../lib/errors.js'
import { plainDirection } from '../lib/bidi.js'
import { count } from '../lib/plural.js'

// A model that passed the check, named to someone whose model did not.
const PASSED_IT = { model: 'gpt-6-luna', name: 'GPT-6 Luna' }
const ROW = 'flex items-start justify-between gap-6 border-t border-rule pt-4'
const LINK = 'rounded-control font-medium text-accent underline underline-offset-2'

function Missed({ missed }) {
  const { hidden } = usePrivacy()
  const words = text => {
    const plain = plainDirection(text)
    return hidden ? dotDigits(plain) : plain
  }
  return (
    <details className="mt-2">
      <summary className="w-fit cursor-pointer rounded-control py-1 text-sm text-muted pointer-coarse:min-h-11 pointer-coarse:content-center">
        {count(missed.length, 'question')} it missed
      </summary>
      <ul className="mt-2 space-y-3">
        {missed.map((m, i) => (
          <li key={i} className="border-l border-rule pl-4 text-sm [overflow-wrap:anywhere]">
            <p dir="auto" className="font-medium text-ink">{words(m.question)}</p>
            <div className="mt-1 text-ink [--md-behind:var(--surface)]"><AnswerText text={m.answer} figures={[]} /></div>
            <p dir="auto" className="mt-1 text-muted">
              {m.serious && <span className="font-medium text-negative">Serious. </span>}
              {words(m.why)}
            </p>
          </li>
        ))}
      </ul>
    </details>
  )
}

function Result({ check }) {
  return (
    <div>
      <p className="num text-base text-ink">{check.right} of {check.total} right, {check.needed} needed</p>
      {check.serious > 0 && (
        <p className="text-sm text-negative">{count(check.serious, 'serious mistake')}. A model with one does not pass.</p>
      )}
      <p className="text-sm text-muted">Checked {dayjs(check.checked_at).format('D MMMM YYYY')}</p>
      {check.missed?.length > 0 && <Missed missed={check.missed} />}
    </div>
  )
}

function Model({ status }) {
  const { refreshStatus } = useChat()
  // The button pressed gives way to another: the keyboard follows it.
  const follow = useRef(false)
  const stopButton = useRef(null)
  const checkButton = useRef(null)
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const { state, progress, check, hosted } = status
  const checking = state === 'checking'
  useEffect(() => {
    const button = (checking ? stopButton : checkButton).current
    if (follow.current !== (checking ? 'stop' : 'check') || !button) return
    follow.current = false
    button.focus()
  }, [checking, busy])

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

  if (state === 'no_model') {
    return (
      <p className="max-w-xl text-base text-ink">
        <Link to="/settings/categorising" className={LINK}>Add a model to use Ask AI</Link>
      </p>
    )
  }
  return (
    <div className="space-y-3">
      <div aria-live="polite">
        <p className="text-base font-medium text-ink [overflow-wrap:anywhere]">
          {status.model}, {hosted ? `online at ${status.host}` : 'on this computer'}
        </p>
        <p className="max-w-xl text-sm text-muted">{state === 'ready' ? 'Ready to use.' : status.reason}</p>
      </div>
      {state === 'checking' ? (
        <div>
          <div
            role="progressbar"
            aria-label="Checking this model"
            aria-valuemin={0}
            aria-valuemax={progress?.total ?? 0}
            aria-valuenow={progress?.done ?? 0}
            className="h-1.5 max-w-xl overflow-hidden rounded-full bg-raised"
          >
            <div className="h-full bg-accent" style={{ width: `${progress?.total ? (100 * progress.done) / progress.total : 0}%` }} />
          </div>
          <div className="mt-2 flex max-w-xl items-center justify-between gap-3">
            <p className="num text-sm text-muted">{progress?.done ?? 0} of {progress?.total ?? 0} questions</p>
            <Button ref={stopButton} size="sm" onClick={() => { follow.current = 'check'; ask(() => api.delete('/chat/check'), 'stop the check') }}>Stop</Button>
          </div>
        </div>
      ) : (
        <>
          {check && <Result check={check} />}
          {state === 'not_passed' && status.model !== PASSED_IT.model && (
            <p className="max-w-xl text-sm text-ink">
              {PASSED_IT.name} passed this check.{' '}
              <Link to="/settings/categorising" className={LINK}>Change the model</Link>
            </p>
          )}
          <p className="max-w-xl text-sm text-muted">
            The check asks the model 24 questions about made-up transactions, none of yours.
            {hosted && ' Your provider charges a small amount for this, usually a few cents.'}
          </p>
          <Button ref={checkButton} loading={busy} onClick={() => { follow.current = 'stop'; ask(() => api.post('/chat/check'), 'check this model') }}>
            {check ? 'Check again' : 'Check this model'}
          </Button>
        </>
      )}
    </div>
  )
}

function Choices({ status }) {
  const { saveStatus, removeAll, onlyAnswers, setOnlyAnswers } = useChat()
  const toast = useToast()
  const [asking, setAsking] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [refused, setRefused] = useState(null)
  const hideId = useId()
  const saveId = useId()
  const onlyId = useId()

  async function save(json) {
    try {
      await saveStatus(json)
    } catch (e) {
      toast(couldnt('save that', e), 'error')
    }
  }

  async function deleteAll() {
    if (deleting) return
    setDeleting(true)
    try {
      await removeAll()
      setAsking(false)
      toast('All conversations deleted', 'success')
    } catch (e) {
      setRefused(couldnt('delete them', e))
    } finally {
      setDeleting(false)
    }
  }

  const toggle = (id, label, hint, checked, change) => (
    <div className={ROW}>
      <div>
        <label htmlFor={id} className="text-base text-ink">{label}</label>
        <p id={`${id}-hint`} className="mt-0.5 max-w-xl text-sm text-muted">{hint}</p>
      </div>
      <Switch id={id} aria-describedby={`${id}-hint`} checked={checked} onChange={event => change(event.target.checked)} />
    </div>
  )

  return (
    <>
      {status.hosted && toggle(hideId, 'Hide amounts from an online model', 'Amounts it looks up are replaced before sending, and filled in here.', status.hide_amounts, value => save({ hide_amounts: value }))}
      {toggle(saveId, 'Save conversations', 'Keep them here so you can come back to them.', status.save, value => save({ save: value }))}
      {toggle(onlyId, 'Only answers', 'Ask AI answers questions and never prepares a change. Remembered in this browser.', onlyAnswers, setOnlyAnswers)}
      <div className="border-t border-rule pt-4">
        <Button onClick={() => { setRefused(null); setAsking(true) }}>Delete all conversations</Button>
      </div>
      <ConfirmDialog
        open={asking}
        danger
        title="Delete all conversations?"
        description="They are removed for good. Your transactions stay as they are. Restore points made before keep a copy."
        confirmLabel="Delete all"
        confirmDisabled={deleting}
        error={refused}
        onConfirm={deleteAll}
        onCancel={() => setAsking(false)}
      />
    </>
  )
}

// Settings > Assistant: the app's own chat.
export default function AskSettings() {
  const { status, statusError, refreshStatus } = useChat()
  const titleId = useId()

  let body
  if (status) {
    body = (
      <Card className="space-y-4">
        <Model status={status} />
        <Choices status={status} />
      </Card>
    )
  } else if (statusError) {
    body = <InlineError what="your Ask AI settings" error={statusError} onRetry={refreshStatus} />
  } else {
    body = <Skeleton lines={3} label="Loading your Ask AI settings" />
  }

  return (
    <section aria-labelledby={titleId}>
      <h2 id={titleId} className="mb-1 text-base font-medium text-ink">Ask AI</h2>
      <p className="mb-3 max-w-xl text-sm text-muted">Ask about your transactions in your own words.</p>
      {body}
    </section>
  )
}
