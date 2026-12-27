import { useEffect, useId, useRef, useState } from 'react'
import { Button, Card } from '../ui'
import ApprovalPrompt, { SEEN_MS } from '../ApprovalPrompt.jsx'
import { changesOf, useChat } from '../../contexts/ChatContext.jsx'
import { useApprovals } from '../../contexts/ApprovalsContext.jsx'
import { useToast } from '../../contexts/ToastContext.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { said } from '../../lib/assistant.js'
import { count } from '../../lib/plural.js'
import { cx } from '../ui/cx.js'
import { ChangeState, NARROW, namesOf } from './AskedChange.jsx'
import { useChangeStates } from './useChangeStates.js'
import BatchReport, { declineById } from './BatchReport.jsx'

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

function Change({ block, name, request, expanded, mounted, onToggle, threadKey, onDecided, handle, onSelection, onShown, headRef }) {
  const { suggest, outdated } = useChat()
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
          <bdi className="mr-auto min-w-0 [overflow-wrap:anywhere]">{name}</bdi>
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
            onShown={onShown}
            onDecided={ended => onDecided(block.id, ended?.said)}
            onSuggest={outdated ? undefined : async text => {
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
 * sends one decision for each, and only once every one of them has been opened and read.
 */
export default function ChangePane({ threadKey, from, at, toHead = false, sheet = false, onClose, onOpen }) {
  const { threads, decidedChange } = useChat()
  const { waiting, refresh } = useApprovals()
  const toast = useToast()
  const { hidden } = usePrivacy()
  const messages = threads.get(threadKey)?.messages ?? []
  // One that has been answered here stays in sight.
  const kept = useRef(new Set())
  const blocks = listed(messages, from, waiting, kept.current)
  for (const block of blocks) kept.current.add(block.id)
  const state = useChangeStates(blocks.map(b => b.id))
  const pending = blocks.filter(b => state(b.id)?.status === 'pending')
  const [open, setOpen] = useState(from)
  // `opened` is mounted; `read` has had its content put on screen.
  const [opened, setOpened] = useState(() => new Set([from]))
  const [read, setRead] = useState(() => new Set())
  const [nothing, setNothing] = useState(() => new Set())
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState(null)
  const handles = useRef(new Map())
  const heads = useRef(new Map())
  const title = useRef(null)

  // Asked for from the conversation, the same one again too. A line takes the keyboard to
  // its change.
  useEffect(() => {
    show(from)
    if (toHead) heads.current.get(from)?.focus()
  }, [from, at]) // eslint-disable-line react-hooks/exhaustive-deps
  function show(id) {
    setOpen(id)
    if (id) setOpened(old => (old.has(id) ? old : new Set(old).add(id)))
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

  function decided(id, words) {
    // A sheet about to go takes what it says of a standing permission with it: said again.
    if (sheet && words && pending.every(b => b.id === id)) toast(said(words, hidden), 'success')
    decidedChange(threadKey)
    if (busy) return
    const next = pending.find(b => b.id !== id)
    if (next) {
      goTo.current = next.id
      show(next.id)
    }
  }

  const put = (set, id, on) => set(old => {
    if (old.has(id) === on) return old
    const next = new Set(old)
    if (on) next.add(id)
    else next.delete(id)
    return next
  })

  const allSeen = pending.every(b => read.has(b.id))
  const ready = allSeen && !pending.some(b => nothing.has(b.id))
  // A button that has just come alive answers nothing until it has been seen.
  const readyAt = useRef(0)
  useEffect(() => { if (ready) readyAt.current = performance.now() }, [ready])

  // The sheet lies over the conversation: it goes once all that waited in it is answered,
  // and each line there opens its change again, with its Undo. Not where one was not made,
  // or a report is to be read.
  const waited = useRef(false)
  if (pending.length > 0) waited.current = true
  const answered = blocks.length > 0 && blocks.every(b => ['applied', 'cancelled', 'reverted'].includes(state(b.id)?.status))
  useEffect(() => {
    if (!sheet || !waited.current || !answered || busy || report) return
    waited.current = false
    onClose()
  }, [answered, busy]) // eslint-disable-line react-hooks/exhaustive-deps

  // One decision for each, and none after the first that is not taken. A no needs only the
  // id, so one that was never opened is declined without it.
  async function every(approve) {
    if (busy || (approve && (!ready || performance.now() - readyAt.current < SEEN_MS))) return
    const whole = namesOf(blocks, state, false)
    const these = pending.map(b => ({ id: b.id, name: whole.get(b.id) }))
    setBusy(true)
    setReport(null)
    const done = []
    let stopped
    for (const one of these) {
      const card = handleOf(one.id).current
      let outcome
      if (card) outcome = await card.decide(approve)
      else if (!approve) {
        outcome = await declineById(one.id)
        if (outcome.ok) {
          refresh()
          decidedChange(threadKey)
        }
      }
      if (!outcome?.ok) {
        stopped = { ...one, why: outcome?.why ?? 'It could not be read.', unheard: outcome?.unheard, unread: outcome?.unread }
        break
      }
      done.push(one.name)
    }
    setBusy(false)
    if (stopped) {
      setReport({ approve, done, stopped, left: these.slice(done.length + 1).map(t => t.name) })
      show(stopped.id)
    } else if (sheet) {
      onClose()
    } else {
      title.current?.focus()
    }
  }

  const names = namesOf(blocks, state, hidden)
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
            name={names.get(block.id)}
            request={state(block.id)}
            expanded={open === block.id}
            mounted={opened.has(block.id)}
            onToggle={() => show(open === block.id ? null : block.id)}
            threadKey={threadKey}
            onDecided={decided}
            handle={handleOf(block.id)}
            onSelection={none => put(setNothing, block.id, none)}
            onShown={shown => put(setRead, block.id, shown)}
            headRef={el => { if (el) heads.current.set(block.id, el) }}
          />
        ))}
        {waiting.some(w => w.id === open && w.can_leave_out) && (
          <p className="text-sm text-muted">Untick anything you want to leave as it is.</p>
        )}
      </div>
      {(pending.length > 1 || report) && (
        <div className="shrink-0 border-t border-rule px-4 py-3">
          {report && <BatchReport report={report} request={state(report.stopped.id)} onFound={() => { refresh(); decidedChange(threadKey) }} />}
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
