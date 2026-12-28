import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button, Dialog } from './ui'
import ApprovalPrompt from './ApprovalPrompt.jsx'
import { useApprovals } from '../contexts/ApprovalsContext.jsx'
import { changesOf, useChat } from '../contexts/ChatContext.jsx'
import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import { said } from '../lib/assistant.js'

// The toast stack and the page leave this much room, so the card covers neither.
const SPACE = '--approval-space'
const STAYS_MS = 10000

// On Solon's full screen the page leaves this much instead, where it is set.
const ROOM = '--approval-room'
const GAP = 16
const CARD_REM = 22
// The message box, or what stands in its place: as wide as the conversation's column.
const COLUMN = 'form:has([data-composer]), [data-check-again], [data-consent]'

/**
 * On Solon's full screen (`on`): what fits beside the conversation's column, which is
 * measured, and how far from the window's right edge it goes. `card`: the whole card fits.
 * `fits`: the notice does, so no room is kept for it. `look` measures again.
 */
function useSide(on, small) {
  const [side, setSide] = useState({ card: false, fits: true, right: GAP })
  const look = useCallback(() => {
    const main = document.getElementById('main')
    const column = main?.querySelector(COLUMN)
    if (!column) return  // still loading: it stays as it was
    // A change's own pane may stand to the right of the log.
    const area = (main.querySelector('[data-testid="chat-log"]') ?? main).getBoundingClientRect()
    // From the widths, since a scroll bar moves the column.
    const free = (area.width - column.getBoundingClientRect().width) / 2 - 2 * GAP
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
    const card = free >= CARD_REM * rem
    const fits = card || !small.current || free >= small.current.offsetWidth
    const right = fits ? document.documentElement.clientWidth - area.right + GAP : GAP
    setSide(was => (was.card === card && was.fits === fits && was.right === right ? was : { card, fits, right }))
  }, [small])

  // Before it is painted, whatever changed.
  useLayoutEffect(() => { if (on) look() })
  useEffect(() => {
    const main = document.getElementById('main')
    if (!on || !main || typeof ResizeObserver === 'undefined') return undefined
    const resized = new ResizeObserver(look)
    resized.observe(main)
    const redrawn = new MutationObserver(look)
    redrawn.observe(main, { childList: true, subtree: true })
    return () => { resized.disconnect(); redrawn.disconnect() }
  }, [on, look])

  const clear = on && side.fits
  useLayoutEffect(() => {
    if (!clear) return undefined
    const { style } = document.documentElement
    style.setProperty(ROOM, '0px')
    return () => style.removeProperty(ROOM)
  }, [clear])
  return side
}

/**
 * Says over any screen that something waits for the person, and opens it. It never takes
 * the focus and answers nothing itself: asking goes on while the person types.
 * `floating` puts it in the corner; without it, it is a strip in the page's column (a phone).
 * `chat`: Solon has the full screen. The message box stays where it is, so the card shows only
 * where it fits beside the conversation, and otherwise the small button, which opens the
 * request itself.
 */
export default function ApprovalCard({ floating = false, chat = false }) {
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
  const next = useRef(false)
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
  const side = useSide(chat && Boolean(first), small)
  const noCard = chat && !side.card
  const folded = collapsed || noCard
  // A window made narrower or wider swaps the two, and the keyboard goes along.
  const focused = useRef(false)

  useEffect(() => {
    if (!next.current && !focused.current) return
    next.current = false
    ;(folded ? small : review).current?.focus()
  }, [folded])
  useEffect(() => { if (!first) focused.current = false }, [first])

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
  const holds = {
    ref: measure,
    onFocus: () => { focused.current = true },
    onBlur: () => { focused.current = false },
    style: { width: floating && !folded ? `${CARD_REM}rem` : undefined, right: chat ? side.right : undefined },
    'data-print-hide': true,
  }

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
      {first && (folded ? (
        <div
          {...holds}
          className={floating ? 'fixed bottom-4 right-4 z-drawer' : 'flex shrink-0 justify-end px-4 py-1'}
        >
          <Button
            ref={small}
            size="sm"
            className={floating ? 'border-border! shadow-popover' : undefined}
            onClick={event => {
              if (noCard) {
                event.currentTarget.focus()
                setReviewing(first.id)
              } else {
                next.current = true
                setCollapsed(false)
              }
            }}
          >
            {count} waiting for you
          </Button>
        </div>
      ) : (
        <section
          {...holds}
          aria-label="Waiting for your approval"
          className={floating
            ? 'fixed bottom-4 right-4 z-drawer rounded-panel border border-border bg-surface p-4 shadow-popover'
            : 'shrink-0 border-t border-rule bg-surface px-4 py-3'}
        >
          <div className="flex items-baseline justify-between gap-3 text-sm text-muted">
            <p>{who} is waiting for you</p>
            {count > 1 && <p className="num shrink-0">1 of {count}</p>}
          </div>
          <p dir="auto" className="mt-1 line-clamp-2 text-base text-ink [overflow-wrap:anywhere]">{summary}</p>
          <div className="mt-2 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => { next.current = true; setCollapsed(true) }}>Not now</Button>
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
