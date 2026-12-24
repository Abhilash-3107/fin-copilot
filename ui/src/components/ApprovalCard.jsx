import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Dialog } from './ui'
import ApprovalPrompt from './ApprovalPrompt.jsx'
import { useApprovals } from '../contexts/ApprovalsContext.jsx'
import { changesOf, useChat } from '../contexts/ChatContext.jsx'
import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import { said } from '../lib/assistant.js'

// The toast stack and the page leave this much room, so the card covers neither.
const SPACE = '--approval-space'
const STAYS_MS = 10000

/**
 * Says over any screen that something waits for the person, and opens it. It never takes
 * the focus and answers nothing itself: asking goes on while the person types.
 * `floating` puts it in the corner; without it, it is a strip in the page's column (a phone).
 */
export default function ApprovalCard({ floating = false }) {
  const { waiting: all } = useApprovals()
  const { onScreen, threads } = useChat()
  // The conversation on the screen says its own changes, and one it is just asking for.
  const here = onScreen ? threads.get(onScreen) : undefined
  const drawn = new Set(here?.messages.flatMap(m => changesOf(m).map(c => c.id)))
  const waiting = all.filter(w => !(here && w.origin === 'chat' && w.conversation_id === onScreen
    && (here.turn?.running || here.running || drawn.has(w.id))))
  const { hidden } = usePrivacy()
  const [collapsed, setCollapsed] = useState(false)
  // The one being looked at: it does not move on when the queue does.
  const [reviewing, setReviewing] = useState(null)
  // Where the keyboard goes after the person collapses or opens the card.
  const next = useRef(null)
  // While an answer is on its way the dialog stays, but not for ever.
  const [sending, setSending] = useState(false)
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    setWaited(false)
    if (!sending) return undefined
    const timer = setTimeout(() => setWaited(true), STAYS_MS)
    return () => clearTimeout(timer)
  }, [sending])
  const stays = sending && !waited
  function close() {
    if (stays) return
    setSending(false)
    setReviewing(null)
  }
  const small = useRef(null)
  const review = useRef(null)
  const count = waiting.length
  const first = waiting[0]

  useEffect(() => {
    if (!next.current) return
    const target = next.current === 'small' ? small.current : review.current
    next.current = null
    target?.focus()
  }, [collapsed])

  const observer = useRef(null)
  const measure = useCallback(node => {
    observer.current?.disconnect()
    const root = document.documentElement
    if (!node) {
      root.style.removeProperty(SPACE)
      return
    }
    const set = () => root.style.setProperty(SPACE, `${node.offsetHeight + (floating ? 16 : 0)}px`)
    set()
    if (typeof ResizeObserver !== 'undefined') {
      observer.current = new ResizeObserver(set)
      observer.current.observe(node)
    }
  }, [floating])

  // The dialog gives the keyboard back to Review; with nothing left to review there is none.
  const wasReviewing = useRef(false)
  useEffect(() => {
    if (wasReviewing.current && !reviewing && document.activeElement === document.body) {
      document.getElementById('main')?.focus({ preventScroll: true })
    }
    wasReviewing.current = Boolean(reviewing)
  }, [reviewing])

  const who = first?.actor
  const summary = first ? said(first.request ?? first.summary, hidden) : ''

  // The prompt's link to Settings leaves the screen under its dialog.
  useEffect(() => {
    if (!reviewing) return undefined
    const leave = () => setReviewing(null)
    window.addEventListener('hashchange', leave)
    return () => window.removeEventListener('hashchange', leave)
  }, [reviewing])

  return (
    <>
      <p className="sr-only" aria-live="polite" data-testid="approval-announcement">
        {first ? `${who} is waiting for you: ${summary}${count > 1 ? `. ${count} waiting.` : ''}` : ''}
      </p>
      {first && (collapsed ? (
        <div
          ref={measure}
          data-print-hide
          className={floating ? 'fixed bottom-4 right-4 z-drawer' : 'flex shrink-0 justify-end px-4 py-1'}
        >
          <Button
            ref={small}
            size="sm"
            className={floating ? 'border-border! shadow-popover' : undefined}
            onClick={() => { next.current = 'review'; setCollapsed(false) }}
          >
            {count} waiting for you
          </Button>
        </div>
      ) : (
        <section
          ref={measure}
          data-print-hide
          aria-label="Waiting for your approval"
          className={floating
            ? 'fixed bottom-4 right-4 z-drawer w-[22rem] rounded-panel border border-border bg-surface p-4 shadow-popover'
            : 'shrink-0 border-t border-rule bg-surface px-4 py-3'}
        >
          <div className="flex items-baseline justify-between gap-3 text-sm text-muted">
            <p>{who} is waiting for you</p>
            {count > 1 && <p className="num shrink-0">1 of {count}</p>}
          </div>
          <p dir="auto" className="mt-1 line-clamp-2 text-base text-ink [overflow-wrap:anywhere]">{summary}</p>
          <div className="mt-2 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => { next.current = 'small'; setCollapsed(true) }}>Not now</Button>
            <Button
              ref={review}
              size="sm"
              // Not every browser focuses a clicked button, and focus returns to what had it.
              onClick={event => { event.currentTarget.focus(); setReviewing(first.id) }}
            >
              Review
            </Button>
          </div>
        </section>
      ))}
      <Dialog open={reviewing != null} title="Waiting for you" size="lg" closable={!stays} onClose={close}>
        {reviewing != null && <ApprovalPrompt change={{ id: reviewing }} onSending={setSending} />}
      </Dialog>
    </>
  )
}
