import { useEffect, useId, useRef, useState } from 'react'
import { Button, Card } from '../ui'
import ApprovalPrompt, { SEEN_MS } from '../ApprovalPrompt.jsx'
import { changesOf, useChat } from '../../contexts/ChatContext.jsx'
import { useApprovals } from '../../contexts/ApprovalsContext.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { said } from '../../lib/assistant.js'
import { count } from '../../lib/plural.js'
import { cx } from '../ui/cx.js'
import { ChangeState, NARROW, nameOf } from './AskedChange.jsx'
import { useChangeStates } from './useChangeStates.js'

const FOOT = cx(
  '[@media(min-height:30rem)]:[&_[data-foot]]:sticky [&_[data-foot]]:-bottom-4 [&_[data-foot]]:z-10',
  '[&_[data-foot]]:-mb-4 [&_[data-foot]]:bg-surface [&_[data-foot]]:pb-4 [&_[data-foot]]:pt-2',
)

// The changes of the answer the pane was opened from, any other that still waits in this
// conversation, and those already listed (`kept`), in the order they were asked.
function listed(messages, from, waiting, kept) {
  const waits = new Set(waiting.map(w => w.id))
  return messages.flatMap(message => {
    const asked = changesOf(message).filter(c => !c.at_once)
    return asked.some(c => c.id === from) ? asked : asked.filter(c => waits.has(c.id) || kept.has(c.id))
  })
}

function Change({ block, request, expanded, mounted, onToggle, threadKey, onDecided, handle, onSelection, headRef }) {
  const { suggest } = useChat()
  const { hidden } = usePrivacy()
  const titleId = useId()
  // Read again after it was declined from here.
  const [version, setVersion] = useState(0)
  const status = request?.status
  return (
    <Card as="section" aria-label="Change" data-change-card className="p-0!">
      <h3 id={titleId}>
        <button
          ref={headRef}
          type="button"
          data-head={block.id}
          aria-expanded={expanded}
          onClick={onToggle}
          className={cx(
            'flex min-h-13 w-full items-center gap-3 rounded-panel px-4 py-3 text-left font-medium -outline-offset-2',
            !expanded && 'hover:bg-hover',
          )}
        >
          <bdi className="mr-auto min-w-0 [overflow-wrap:anywhere]">{said(nameOf(block, request), hidden)}</bdi>
          {!(expanded && status === 'pending') && <ChangeState status={status} />}
        </button>
      </h3>
      {mounted && (
        <div hidden={!expanded} className={cx('@container px-4 pb-4', FOOT, NARROW)}>
          <ApprovalPrompt
            key={version}
            change={{ id: block.id }}
            asker={false}
            titled={false}
            folded
            active={expanded}
            handle={handle}
            onSelection={onSelection}
            onDecided={({ status: ended }) => onDecided(block.id, ended)}
            onSuggest={async text => {
              // The field goes with the words: the keyboard goes on to the message box.
              document.querySelector('[data-composer]')?.focus()
              await suggest(threadKey, block.id, text)
              setVersion(n => n + 1)
            }}
          />
        </div>
      )}
    </Card>
  )
}

/**
 * Where changes are answered: beside the conversation on a wide screen, over it as a sheet
 * (`sheet`) otherwise. One is open at a time, and each is decided on its own. "Approve all"
 * sends one decision for each, and only once every one of them has been opened.
 */
export default function ChangePane({ threadKey, from, sheet = false, onClose, onOpen }) {
  const { threads, decidedChange } = useChat()
  const { waiting } = useApprovals()
  const messages = threads.get(threadKey)?.messages ?? []
  // One that has been answered here stays in sight.
  const kept = useRef(new Set())
  const blocks = listed(messages, from, waiting, kept.current)
  for (const block of blocks) kept.current.add(block.id)
  const state = useChangeStates(blocks.map(b => b.id))
  const pending = blocks.filter(b => state(b.id)?.status === 'pending')
  const [open, setOpen] = useState(from)
  const [seen, setSeen] = useState(() => new Set([from]))
  const [nothing, setNothing] = useState(() => new Set())
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState(null)
  const handles = useRef(new Map())
  const heads = useRef(new Map())
  const title = useRef(null)

  // Asked for another one from the conversation.
  useEffect(() => { show(from) }, [from]) // eslint-disable-line react-hooks/exhaustive-deps
  function show(id) {
    setOpen(id)
    if (id) setSeen(old => (old.has(id) ? old : new Set(old).add(id)))
    onOpen?.(id)
  }

  const handleOf = id => {
    if (!handles.current.has(id)) handles.current.set(id, { current: null })
    return handles.current.get(id)
  }

  // After one is answered, the next that waits is opened and takes the keyboard.
  const goTo = useRef(null)
  useEffect(() => {
    if (!goTo.current) return
    heads.current.get(goTo.current)?.focus()
    goTo.current = null
  }, [open])

  function decided(id, status) {
    decidedChange(threadKey, id, status)
    if (busy) return
    const next = pending.find(b => b.id !== id)
    if (next) {
      goTo.current = next.id
      show(next.id)
    }
  }

  const allSeen = pending.every(b => seen.has(b.id))
  const ready = allSeen && !pending.some(b => nothing.has(b.id))
  // A button that has just come alive answers nothing until it has been seen.
  const readyAt = useRef(0)
  useEffect(() => { if (ready) readyAt.current = performance.now() }, [ready])

  // One decision for each, and none after the first that is not taken.
  async function every(approve) {
    if (busy || (approve && (!ready || performance.now() - readyAt.current < SEEN_MS))) return
    const these = pending.map(b => ({ id: b.id, name: said(nameOf(b, state(b.id)), false) }))
    setBusy(true)
    setReport(null)
    const done = []
    let stopped
    for (const one of these) {
      const outcome = await handleOf(one.id).current?.decide(approve)
      if (!outcome?.ok) {
        stopped = { ...one, why: outcome?.why ?? 'It could not be read.' }
        break
      }
      done.push(one.name)
    }
    setBusy(false)
    if (stopped) {
      const left = these.slice(done.length + 1).map(t => t.name)
      setReport([
        done.length > 0 && `${approve ? 'Approved' : 'Declined'}: ${done.join(', ')}.`,
        `Not ${approve ? 'approved' : 'declined'}: ${stopped.name}. ${stopped.why}`,
        left.length > 0 && `Not tried: ${left.join(', ')}.`,
      ].filter(Boolean).join(' '))
      show(stopped.id)
    } else if (sheet) {
      onClose()
    } else {
      title.current?.focus()
    }
  }

  const { hidden } = usePrivacy()
  const heading = pending.length ? `${count(pending.length, 'change')} to review` : 'Changes'
  return (
    <>
      <div className={cx('flex min-h-14 shrink-0 items-center gap-2 pl-5 pr-3')}>
        <h2 ref={title} tabIndex={-1} data-pane-title className="mr-auto rounded-control text-[0.9375rem] font-medium text-ink">{heading}</h2>
        <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 pb-4 pt-1">
        {blocks.map(block => (
          <Change
            key={block.id}
            block={block}
            request={state(block.id)}
            expanded={open === block.id}
            mounted={seen.has(block.id)}
            onToggle={() => show(open === block.id ? null : block.id)}
            threadKey={threadKey}
            onDecided={decided}
            handle={handleOf(block.id)}
            onSelection={none => setNothing(old => {
              const next = new Set(old)
              if (none) next.add(block.id)
              else next.delete(block.id)
              return next
            })}
            headRef={el => { if (el) heads.current.set(block.id, el) }}
          />
        ))}
        {waiting.some(w => w.id === open && w.can_leave_out) && (
          <p className="text-sm text-muted">Untick anything you want to leave as it is.</p>
        )}
      </div>
      {(pending.length > 1 || report) && (
        <div className="shrink-0 border-t border-rule px-4 py-3">
          {report && <p role="alert" className="mb-2 text-sm text-ink [overflow-wrap:anywhere]">{said(report, hidden)}</p>}
          {pending.length > 1 && !allSeen && <p className="mb-2 text-sm text-muted">Open each change to approve them together.</p>}
          {pending.length > 1 && (
            <div className="flex gap-2">
              <Button className="flex-1" disabled={busy} onClick={() => every(false)}>Decline all</Button>
              <Button className="flex-1" disabled={busy || !ready} onClick={() => every(true)}>Approve all {pending.length}</Button>
            </div>
          )}
        </div>
      )}
    </>
  )
}
