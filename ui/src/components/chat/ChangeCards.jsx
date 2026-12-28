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
import { namesOf } from './AskedChange.jsx'
import { useChangeStates } from './useChangeStates.js'
import BatchReport from './BatchReport.jsx'
import { isConfirmation } from '../GroupedRows.jsx'
import { useMediaQuery } from '../../lib/useMediaQuery.js'
import { mayTake } from './mayTake.js'
import CardShell from './CardShell.jsx'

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

function Change({ block, shown, active, framed, threadKey, onDecided, handle, onSelection, onShown }) {
  const { suggest, outdated } = useChat()
  // Read again after it was declined from here.
  const [version, setVersion] = useState(0)
  return (
    <section aria-label="Change" data-change-card hidden={!shown} className={shown ? 'flex min-h-0 flex-col' : undefined}>
      <ApprovalPrompt
        key={version}
        change={{ id: block.id }}
        asker={false}
        titled={false}
        framed={framed}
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
 * all" sends one decision for each, and is there only once every one of them has been seen.
 *
 * - picked: { id, at } of the line last pressed, which also shows one already decided.
 * - onState({ visible, pending }), onOpen(id | null): whether there is a card and how many wait
 *   in it, and the change in sight.
 * - questions: how many questions wait behind them, said on the folded line.
 * - onNext(): the last change is answered and questions follow: the keyboard goes to them.
 */
export default function ChangeCards({ threadKey, picked, folded, onFold, away, detached, questions, onNext, onState, onOpen }) {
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
  const all = listed(messages, from, waiting, kept.current)
  for (const block of all) kept.current.add(block.id)
  const state = useChangeStates(all.map(b => b.id))
  // One that a later request replaced is not among those to go through. Its line opens it.
  const blocks = all.filter(b => !state(b.id)?.replaced || (pinned && b.id === from))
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
  // What the pager came to, for a screen reader: the keyboard stays on its arrow.
  const [announced, setAnnounced] = useState('')
  // With the width and the height for it, "Suggest something else" has a place at the foot.
  const roomy = useMediaQuery('(min-width: 40rem) and (min-height: 35.0625rem)')
  // On a short window the rows come first, and what the card means is said after them.
  const short = useMediaQuery('(max-height: 35rem)')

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

  // The card goes, and the keyboard on to the questions behind it, or back to its line.
  function close() {
    if (root.current?.contains(document.activeElement)) {
      if (questions > 0) onNext()
      else document.querySelector(`[data-change="${block.id}"]`)?.focus({ preventScroll: true })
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
      takeTitle.current = mayTake(root.current)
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
  const answered = blocks.length > 0 && blocks.every(b => DONE.includes(state(b.id)?.status) || state(b.id)?.replaced)
  useEffect(() => {
    if (answered && pending.length === 0 && !pinned && !busy && !report) close()
  }, [answered, pending.length, pinned, busy, report]) // eslint-disable-line react-hooks/exhaustive-deps

  const visible = blocks.length > 0
  useEffect(() => { onState({ visible, pending: pending.length }) }, [visible, pending.length]) // eslint-disable-line react-hooks/exhaustive-deps
  const open = visible && !folded && !away ? block.id : null
  useEffect(() => { onOpen(open) }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  // One decision for each, and none after the first that is not taken.
  async function every(approve) {
    if (busy || (approve && (!ready || performance.now() - readyAt.current < SEEN_MS))) return
    const whole = namesOf(blocks, state, false)
    const these = pending.map(b => ({ id: b.id, name: whole.get(b.id) }))
    setBusy(true)
    setReport(null)
    const done = []
    let stopped
    // Each has been seen, so each has its prompt.
    for (const one of these) {
      const outcome = await handleOf(one.id).current?.decide(approve)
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
    } else if (mayTake(root.current)) {
      title.current?.focus({ preventScroll: true })
    }
  }

  if (!visible) return null
  const names = namesOf(blocks, state, hidden)
  const at = blocks.indexOf(block)
  const step = by => {
    const to = blocks[(at + by + blocks.length) % blocks.length].id
    setAnnounced(names.get(to))
    show(to)
  }
  // Nothing in it waits, and each has said how it stands.
  const over = pending.length === 0 && blocks.every(b => state(b.id))
  const words = [
    pending.length > 1 && count(pending.length, 'change'),
    questions > 0 && pending.length === 1 && '1 change',
    questions > 0 && count(questions, 'question'),
  ].filter(Boolean)
  const summary = words.length > 1 ? words.join(' and ') : pending.length > 1 ? `${words[0]} to review` : names.get(block.id)

  // What stands at the head of what scrolls, and beside the buttons at the foot.
  const rows = state(block.id)?.rows
  const unticks = waiting.some(w => w.id === block.id && w.can_leave_out)
  const note = isConfirmation(rows) && state(block.id)?.status === 'pending'
    ? `Saves these categories as checked by you.${unticks ? ' Untick any that are wrong.' : ''}`
    : unticks && 'Untick anything you want to leave as it is.'
  const meaning = note && <p className={short ? 'mt-2 text-sm text-muted' : 'mb-1 text-sm text-muted'}>{note}</p>
  const framedFor = id => ({
    before: !short && meaning,
    after: short && meaning,
    footAbove: report && (
      <div className="max-h-24 overflow-y-auto">
        <BatchReport report={report} request={state(report.stopped.id)} onFound={() => { refresh(); decidedChange(threadKey) }} />
      </div>
    ),
    footStart: id === block.id && pending.length > 1 && allSeen && (
      <>
        <Button variant="ghost" className="px-3!" disabled={busy || !ready} onClick={() => every(true)}>Approve all {pending.length}</Button>
        <Button variant="ghost" className="px-3!" disabled={busy} onClick={() => every(false)}>Decline all</Button>
      </>
    ),
    suggestAtFoot: roomy,
  })
  return (
    <CardShell
      rootRef={root}
      name="Changes to review"
      title={names.get(block.id)}
      titleRef={title}
      summary={summary}
      folded={folded}
      onFold={onFold}
      onClose={over ? close : undefined}
      away={away}
      detached={detached}
      pager={blocks.length > 1 && (
        <div className="-ml-2 flex items-center gap-2">
          <IconButton size="sm" icon={ChevronLeft} label="Previous change" onClick={() => step(-1)} />
          <span className="num whitespace-nowrap text-sm text-muted">{at + 1} of {blocks.length}</span>
          <IconButton size="sm" icon={ChevronRight} label="Next change" onClick={() => step(1)} />
        </div>
      )}
    >
      <p className="sr-only" aria-live="polite" data-testid="card-said">{announced}</p>
      {blocks.filter(b => b.id === block.id || opened.has(b.id)).map(b => (
        <Change
          key={b.id}
          block={b}
          shown={b.id === block.id}
          active={b.id === open}
          framed={framedFor(b.id)}
          threadKey={threadKey}
          onDecided={decided}
          handle={handleOf(b.id)}
          onSelection={none => put(setNothing, b.id, none)}
          onShown={seen => put(setRead, b.id, seen)}
        />
      ))}
    </CardShell>
  )
}
