import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { MessageSquare } from 'lucide-react'
import { Button, InlineError, Skeleton } from '../ui'
import { dotDigits } from '../Amount.jsx'
import { useChat } from '../../contexts/ChatContext.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { cx } from '../ui/cx.js'
import AnswerText from './AnswerText.jsx'
import Composer from './Composer.jsx'
import Consent from './Consent.jsx'
import Message from './Message.jsx'
import Steps from './Steps.jsx'
import { useAnnouncement } from './useAnnouncement.js'

// They have to make sense for any ledger: no payee or month of one.
export const EXAMPLES = [
  'Where does most of the money go?',
  'Which payments repeat every month?',
  'Who gets paid most often?',
  'How does the latest month compare with the one before?',
]

// How near the end still counts as being there.
const AT_END = 40

// The answer being written, or what became of it.
function Turn({ turn, said, onRetry }) {
  const { hidden } = usePrivacy()
  const current = turn.steps.findLast(s => s.state === 'started')
  const done = turn.steps.filter(s => s !== current).map(s => ({ label: s.label, failed: s.state === 'failed' }))
  return (
    <div>
      <Steps steps={done} />
      {turn.text && <AnswerText text={turn.text} figures={null} />}
      {turn.running && (current || !turn.text) && (
        <div className={cx('flex items-start gap-2.5 text-muted', turn.text && 'mt-3')}>
          <MessageSquare size={20} aria-hidden="true" className="mt-0.5 shrink-0 text-accent motion-safe:animate-pulse" />
          <div>
            <p>Looking through your transactions</p>
            {current && <p className="text-sm">{hidden ? dotDigits(current.label) : current.label}</p>}
          </div>
        </div>
      )}
      {turn.error && (turn.error !== said || turn.canRetry) && (
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          {turn.error !== said && <p className="text-negative [overflow-wrap:anywhere]">{hidden ? dotDigits(turn.error) : turn.error}</p>}
          {turn.canRetry && <Button size="sm" onClick={onRetry}>Try again</Button>}
        </div>
      )}
    </div>
  )
}

// The server gives an answer this long at most, so a question older than that with no
// answer is not getting one.
const ELSEWHERE_MS = 200_000
const LOOK_AGAIN_MS = 3000

// Whether the last question is being answered somewhere else, such as another tab. It is
// looked for again until the answer is there.
function useElsewhere({ messages, turn }, look) {
  const last = messages.at(-1)
  const waiting = !turn && last?.role === 'user' && Date.now() - Date.parse(last.created_at) < ELSEWHERE_MS
  const latest = useRef(look)
  latest.current = look
  const [, setLooked] = useState(0)
  useEffect(() => {
    if (!waiting) return undefined
    const timer = setInterval(() => { latest.current(); setLooked(n => n + 1) }, LOOK_AGAIN_MS)
    return () => clearInterval(timer)
  }, [waiting])
  return waiting
}

function Examples({ onPick, wide }) {
  return (
    <ul aria-label="Examples" className={cx('grid gap-2 text-left', wide && 'sm:grid-cols-2')}>
      {EXAMPLES.map(example => (
        <li key={example} className="flex">
          <button
            type="button"
            onClick={() => onPick(example)}
            className="min-h-11 w-full rounded-[0.625rem] border border-rule px-3.5 py-2.5 text-left text-sm text-muted transition-colors duration-base hover:bg-hover hover:text-ink"
          >
            {example}
          </button>
        </li>
      ))}
    </ul>
  )
}

// One conversation with its message box: the body of the full screen and of the side panel
// (`panel`). `focusRequest` puts the keyboard in the box each time it changes.
export default function Conversation({ threadKey, panel = false, focusRequest, onNotNow }) {
  const { status, threads, send, retry, open, reload } = useChat()
  const thread = threads.get(threadKey)
  if (!thread) return <div className="px-4"><Skeleton lines={3} label="Loading the conversation" /></div>
  return (
    <Open
      thread={thread}
      threadKey={threadKey}
      panel={panel}
      focusRequest={focusRequest}
      onNotNow={onNotNow}
      consent={Boolean(status?.consent_needed)}
      send={send}
      retry={retry}
      refresh={reload}
      reload={() => open(threadKey)}
    />
  )
}

function Open({ thread, threadKey, panel, focusRequest, onNotNow, consent, send, retry, refresh, reload }) {
  const box = useRef(null)
  const scroll = useRef(null)
  const atEnd = useRef(true)
  const observers = useRef(null)
  const announcement = useAnnouncement(thread)
  const { messages, turn } = thread
  const elsewhere = useElsewhere(thread, () => refresh(threadKey))
  const started = messages.length > 0 || Boolean(turn)
  const asked = messages.reduce((n, m) => n + (m.role === 'user' ? 1 : 0), 0)

  useEffect(() => {
    if (focusRequest) box.current?.focus()
  }, [focusRequest, consent, thread.uid, started])

  // A new question, or another conversation, is shown from its end.
  useLayoutEffect(() => { atEnd.current = true }, [asked, thread.uid])
  useLayoutEffect(() => {
    const el = scroll.current
    if (el && atEnd.current) el.scrollTop = el.scrollHeight
  }, [messages, turn, thread.uid])

  // The room changes under it too: a banner arriving, the box growing, a font loading.
  const stayAtEnd = useCallback(el => {
    scroll.current = el
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => { if (atEnd.current) el.scrollTop = el.scrollHeight })
    observer.observe(el)
    observer.observe(el.firstElementChild)
    observers.current?.disconnect()
    observers.current = observer
  }, [])
  useEffect(() => () => observers.current?.disconnect(), [])

  function onScroll(event) {
    const el = event.currentTarget
    atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight <= AT_END
  }

  const gutter = panel ? 'px-4' : 'px-3 sm:px-6'
  const column = panel ? 'w-full' : 'mx-auto w-full max-w-[45rem]'
  const composer = consent
    ? <Consent threadKey={threadKey} waiting={thread.waiting} onNotNow={onNotNow} />
    : <Composer ref={box} threadKey={threadKey} thread={thread} canAdd={!panel} />

  let body
  if (thread.loadError) {
    body = (
      <div className={cx('flex-1 pt-4', gutter)}>
        {thread.loadError.status === 404
          ? <p className={cx('text-muted', column)}>This conversation is no longer here.</p>
          : <InlineError what="this conversation" error={thread.loadError} onRetry={reload} className={column} />}
      </div>
    )
  } else if (!thread.loaded) {
    body = <div className={cx('flex-1 pt-4', gutter)}><Skeleton lines={3} label="Loading the conversation" className={column} /></div>
  } else if (!started && !panel) {
    body = (
      <div className={cx('flex min-h-0 flex-1 flex-col overflow-y-auto pb-6', gutter)}>
        <div className={cx('mt-auto mb-auto text-center', column)}>
          <MessageSquare size={34} strokeWidth={1.8} aria-hidden="true" className="mx-auto text-accent" />
          <h2 className="mb-6 mt-3.5 text-[1.5625rem] font-medium tracking-[-0.015em] text-ink sm:text-[1.875rem]">
            What would you like to know?
          </h2>
          {composer}
          {!consent && <div className="mt-4"><Examples wide onPick={text => send(text, threadKey)} /></div>}
        </div>
      </div>
    )
  } else {
    body = (
      <>
        <div
          ref={stayAtEnd}
          onScroll={onScroll}
          data-testid="chat-log"
          className={cx('relative min-h-0 flex-1 overflow-y-auto pb-6 pt-2', gutter)}
        >
          <div className={cx('flex flex-col gap-6', column)}>
            {!started && !consent && (
              <>
                <p className="text-muted">Ask about your transactions.</p>
                <Examples onPick={text => send(text, threadKey)} />
              </>
            )}
            {messages.map(message => <Message key={message.id} message={message} />)}
            {elsewhere && (
              <p className="flex items-center gap-2.5 text-muted">
                <MessageSquare size={20} aria-hidden="true" className="shrink-0 text-accent motion-safe:animate-pulse" />
                An answer to this is still being written.
              </p>
            )}
            {turn && (
              <Turn
                turn={turn}
                // The kept answer above may say it already.
                said={messages.at(-1)?.stopped}
                // The button goes, so the keyboard goes to the box.
                onRetry={() => { retry(threadKey); box.current?.focus() }}
              />
            )}
          </div>
        </div>
        <div className={cx('shrink-0 pb-3', gutter, !panel && 'sm:pb-6')}>
          <div className={column}>{composer}</div>
        </div>
      </>
    )
  }

  return (
    <>
      {body}
      <p className="sr-only" aria-live="polite" data-testid="chat-announcement">{announcement}</p>
    </>
  )
}
