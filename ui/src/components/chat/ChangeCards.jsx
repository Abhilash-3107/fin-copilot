import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button, IconButton } from '../ui'
import ApprovalPrompt, { SEEN_MS } from '../ApprovalPrompt.jsx'
import { changesOf, useChat } from '../../contexts/ChatContext.jsx'
import { useApprovals } from '../../contexts/ApprovalsContext.jsx'
import { useToast } from '../../contexts/ToastContext.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { said } from '../../lib/assistant.js'
import { count } from '../../lib/plural.js'
import { cx } from '../ui/cx.js'
import { NARROW, namesOf } from './AskedChange.jsx'
import { useChangeStates } from './useChangeStates.js'
import BatchReport, { declineById } from './BatchReport.jsx'
import CardShell from './CardShell.jsx'

// Decline and Approve stay in sight at the foot of the card while the rest scrolls under
// them, where the window has the height for it.
const FOOT = cx(
  '[@media(min-height:30rem)]:[&_[data-foot]]:sticky [&_[data-foot]]:-bottom-3 [&_[data-foot]]:z-10',
  '[&_[data-foot]]:-mb-3 [&_[data-foot]]:border-t [&_[data-foot]]:border-rule [&_[data-foot]]:bg-surface [&_[data-foot]]:pb-3 [&_[data-foot]]:pt-2',
)

const DONE = ['applied', 'cancelled', 'reverted']

// The changes of the answer a line was pressed in, any other that still waits in this
// conversation, and those already listed (`kept`), in the order they were asked.
function listed(messages, from, waiting, kept) {
  const waits = new Set(waiting.map(w => w.id))
  return messages.flatMap(message => {
    const asked = changesOf(message).filter(c => !c.at_once)
    return asked.some(c => c.id === from) ? asked : asked.filter(c => waits.has(c.id) || kept.has(c.id))
  })
}

function Change({ block, shown, active, threadKey, onDecided, handle, onSelection, onShown }) {
  const { suggest, outdated } = useChat()
  // Read again after it was declined from here.
  const [version, setVersion] = useState(0)
  return (
    <section aria-label="Change" data-change-card hidden={!shown}>
      <ApprovalPrompt
        key={version}
        change={{ id: block.id }}
        asker={false}
        titled={false}
        folded
        active={active}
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
    </section>
  )
}

/**
 * The changes that wait in a conversation, one at a time, each decided on its own. "Approve
 * all" sends one decision for each, and only once every one of them has been on screen.
 *
 * - picked: { id, at } of the line last pressed, which also shows one already decided.
 * - onVisible(bool), onOpen(id | null): whether there is a card, and the change in sight.
 */
export default function ChangeCards({ threadKey, picked, folded, onFold, away, onVisible, onOpen }) {
  const { threads, decidedChange } = useChat()
  const { waiting, refresh } = useApprovals()
  const toast = useToast()
  const { hidden } = usePrivacy()
  const messages = threads.get(threadKey)?.messages ?? []
  const [from, setFrom] = useState(null)
  // A decided change the person opened stays until they close it.
  const [pinned, setPinned] = useState(false)
  const [current, setCurrent] = useState(null)
  // One that has been answered here stays in sight.
  const kept = useRef(new Set())
  const blocks = listed(messages, from, waiting, kept.current)
  for (const block of blocks) kept.current.add(block.id)
  const state = useChangeStates(blocks.map(b => b.id))
  const pending = blocks.filter(b => state(b.id)?.status === 'pending')
  const block = blocks.find(b => b.id === current) ?? pending[0] ?? blocks[0]
  // `opened` is mounted; `read` has had its content put on screen.
  const [opened, setOpened] = useState(() => new Set())
  const [read, setRead] = useState(() => new Set())
  const [nothing, setNothing] = useState(() => new Set())
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState(null)
  const handles = useRef(new Map())
  const root = useRef(null)
  const title = useRef(null)
  const takeTitle = useRef(false)

  useEffect(() => {
    if (!block) return
    if (current !== block.id) setCurrent(block.id)
    if (!opened.has(block.id)) setOpened(old => new Set(old).add(block.id))
  }, [block?.id, current, opened]) // eslint-disable-line react-hooks/exhaustive-deps

  // A change just asked for is the one in sight.
  const last = messages.at(-1)
  const asked = changesOf(last).find(c => !c.at_once && waiting.some(w => w.id === c.id))?.id
  useEffect(() => { if (asked) setCurrent(asked) }, [asked && last.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // A line in the conversation was pressed: its change, and the keyboard to it.
  useEffect(() => {
    if (!picked) return
    setFrom(picked.id)
    setCurrent(picked.id)
    if (!waiting.some(w => w.id === picked.id)) setPinned(true)
    takeTitle.current = true
  }, [picked?.at]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!takeTitle.current || folded || away || !block || block.id !== current) return
    takeTitle.current = false
    title.current?.focus({ preventScroll: true })
  })

  const handleOf = id => {
    if (!handles.current.has(id)) handles.current.set(id, { current: null })
    return handles.current.get(id)
  }

  function show(id) {
    setCurrent(id)
    onFold(false)
  }

  // The card goes, and the keyboard back to the line it came from.
  function close() {
    if (root.current?.contains(document.activeElement)) {
      document.querySelector(`[data-change="${block.id}"]`)?.focus({ preventScroll: true })
    }
    kept.current.clear()
    setFrom(null)
    setPinned(false)
    setCurrent(null)
    setReport(null)
    setOpened(new Set())
  }

  // After one is answered, the next that waits takes its place and the keyboard.
  function decided(id, words) {
    // The card may go, and what it says of a standing permission with it: said again.
    if (words && pending.every(b => b.id === id)) toast(said(words, hidden), 'success')
    decidedChange(threadKey)
    if (busy) return
    const next = pending.find(b => b.id !== id)
    if (next) {
      takeTitle.current = true
      setCurrent(next.id)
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
  useEffect(() => { if (ready && !folded && !away) readyAt.current = performance.now() }, [ready, folded, away])

  // Once all that waited is answered the card goes by itself, and each line opens its change
  // again, with its Undo. Not where one was not made, or a report is to be read.
  const answered = blocks.length > 0 && blocks.every(b => DONE.includes(state(b.id)?.status))
  useEffect(() => {
    if (answered && pending.length === 0 && !pinned && !busy && !report) close()
  }, [answered, pending.length, pinned, busy, report]) // eslint-disable-line react-hooks/exhaustive-deps

  const visible = blocks.length > 0
  useEffect(() => { onVisible(visible) }, [visible]) // eslint-disable-line react-hooks/exhaustive-deps
  const open = visible && !folded && !away ? block.id : null
  useEffect(() => { onOpen(open) }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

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
    } else {
      title.current?.focus({ preventScroll: true })
    }
  }

  if (!visible) return null
  const names = namesOf(blocks, state, hidden)
  const at = blocks.indexOf(block)
  const step = by => show(blocks[(at + by + blocks.length) % blocks.length].id)
  // Nothing in it waits, and each has said how it stands.
  const over = pending.length === 0 && blocks.every(b => state(b.id))
  return (
    <CardShell
      rootRef={root}
      name="Changes to review"
      title={names.get(block.id)}
      titleRef={title}
      summary={pending.length > 1 ? `${count(pending.length, 'change')} to review` : names.get(block.id)}
      folded={folded}
      onFold={onFold}
      onClose={over ? close : undefined}
      away={away}
      pager={blocks.length > 1 && (
        <div className="-ml-2 flex items-center gap-2">
          <IconButton size="sm" icon={ChevronLeft} label="Previous change" onClick={() => step(-1)} />
          <span className="num whitespace-nowrap text-sm text-muted">{at + 1} of {blocks.length}</span>
          <IconButton size="sm" icon={ChevronRight} label="Next change" onClick={() => step(1)} />
        </div>
      )}
      foot={(pending.length > 1 || report) && (
        <div className="shrink-0 border-t border-rule px-5 py-3">
          {report && <BatchReport report={report} request={state(report.stopped.id)} onFound={() => { refresh(); decidedChange(threadKey) }} />}
          {pending.length > 1 && !allSeen && <p className="mb-2 text-sm text-muted">Look at each change to approve them together.</p>}
          {pending.length > 1 && (
            <div className="flex justify-end gap-2">
              <Button size="sm" className="max-sm:flex-1" disabled={busy} onClick={() => every(false)}>Decline all</Button>
              <Button size="sm" className="max-sm:flex-1" disabled={busy || !ready} onClick={() => every(true)}>Approve all {pending.length}</Button>
            </div>
          )}
        </div>
      )}
    >
      <div className={cx('@container min-h-0 overflow-y-auto px-5 pb-3', FOOT, NARROW)}>
        {waiting.some(w => w.id === block.id && w.can_leave_out) && (
          <p className="mb-1 text-sm text-muted">Untick anything you want to leave as it is.</p>
        )}
        {blocks.filter(b => b.id === block.id || opened.has(b.id)).map(b => (
          <Change
            key={b.id}
            block={b}
            shown={b.id === block.id}
            active={b.id === open}
            threadKey={threadKey}
            onDecided={decided}
            handle={handleOf(b.id)}
            onSelection={none => put(setNothing, b.id, none)}
            onShown={seen => put(setRead, b.id, seen)}
          />
        ))}
      </div>
    </CardShell>
  )
}
