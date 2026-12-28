import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, MessageSquare } from 'lucide-react'
import { Button, IconButton, InlineError, Skeleton } from '../ui'
import { askedLast, changesOf, useChat } from '../../contexts/ChatContext.jsx'
import { cx } from '../ui/cx.js'
import Composer from './Composer.jsx'
import Consent from './Consent.jsx'
import Message from './Message.jsx'
import Turn from './Turn.jsx'
import CheckAgain from './CheckAgain.jsx'
import AnswerCard, { questionsOf } from './AnswerCard.jsx'
import { useQuestions } from './useQuestions.js'
import { questionNames } from './AskedChange.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { useAnnouncement } from './useAnnouncement.js'

// They have to make sense for any ledger: no payee or month of one. The last asks for a
// change, where the conversation can ask for one.
const QUESTIONS = [
  'Where does most of the money go?',
  'Which payments repeat every month?',
  'How does the latest month compare with the one before?',
]
export const examples = mode => [...QUESTIONS, mode === 'answer' ? 'Who gets paid most often?' : 'Make a group called Holiday']

// How near the end still counts as being there.
const AT_END = 40

// How far below the end of what is written the log may be and still offer the way there.
const AWAY = 60

const LOOK_AGAIN_MS = 3000

// Whether an answer is being written somewhere else, such as another tab. It is looked for
// again until it is there.
function useElsewhere({ running, turn }, look) {
  const waiting = !turn && running
  const latest = useRef(look)
  latest.current = look
  useEffect(() => {
    if (!waiting) return undefined
    const timer = setInterval(() => latest.current(), LOOK_AGAIN_MS)
    return () => clearInterval(timer)
  }, [waiting])
  return waiting
}

// A list in a narrow column, above the box. With room (`wide`), a few rounded ones under it.
function Examples({ onPick, wide, mode }) {
  return (
    <ul aria-label="Examples" className={cx('text-left', wide && '@min-[35rem]:flex @min-[35rem]:flex-wrap @min-[35rem]:justify-center @min-[35rem]:gap-2')}>
      {examples(mode).map(example => (
        <li key={example} className={cx('border-b border-rule', wide && '@min-[35rem]:border-0')}>
          <button
            type="button"
            onClick={() => onPick(example)}
            className={cx(
              'min-h-11 w-full px-1 py-2 text-left text-sm text-muted transition-colors duration-base hover:bg-hover hover:text-ink',
              wide && '@min-[35rem]:rounded-full @min-[35rem]:border @min-[35rem]:border-rule @min-[35rem]:px-4',
            )}
          >
            {example}
          </button>
        </li>
      ))}
    </ul>
  )
}

const HERO = 'text-[1.5625rem] font-medium tracking-[-0.015em] text-ink @min-[35rem]:text-[1.875rem]'

// Before the first question. The name alone does not say that an AI answers, so this does.
function Welcome({ className }) {
  return (
    <div className={className}>
      <h2 className={HERO}>What would you like to know?</h2>
      <p className="mt-2 text-balance text-base text-muted">Solon is your AI assistant for getting your personal finances in order.</p>
    </div>
  )
}

// One conversation with its message box: the body of the full screen and of the side panel
// (`panel`). `focusRequest` puts the keyboard in the box each time it changes.
export default function Conversation({ threadKey, panel = false, focusRequest, onNotNow }) {
  const { status, outdated, threads, send, retry, goOn, open, reload, setOnScreen } = useChat()
  const thread = threads.get(threadKey)
  const drawn = Boolean(thread?.loaded && !thread.loadError)
  useEffect(() => {
    if (!drawn) return undefined
    setOnScreen(threadKey)
    return () => setOnScreen(null)
  }, [drawn, threadKey, setOnScreen])
  if (!thread) return <div className="px-4"><Skeleton lines={3} label="Loading the conversation" /></div>
  return (
    <Open
      thread={thread}
      threadKey={threadKey}
      panel={panel}
      focusRequest={focusRequest}
      onNotNow={onNotNow}
      consent={Boolean(status?.consent_needed)}
      outdated={outdated}
      send={send}
      retry={retry}
      goOn={goOn}
      refresh={reload}
      reload={() => open(threadKey)}
    />
  )
}

function Open({
  thread, threadKey, panel, focusRequest, onNotNow, consent, outdated, send, retry, goOn, refresh, reload,
}) {
  const box = useRef(null)
  const scroll = useRef(null)
  const atEnd = useRef(true)
  // Where this put the log, to tell its own scrolling from the person's.
  const put = useRef(null)
  // Where the log was at the last look, to tell which way it went.
  const last = useRef(0)
  const spacer = useRef(null)
  // The log's height and its content's at the last look: a scroll that comes with a change of
  // either is the browser's doing.
  const sizes = useRef('')
  // Whether an answer has been written here since the last question: room is then kept
  // under it, so the answer fills space that is already there.
  const roomy = useRef(false)
  const [away, setAway] = useState(false)
  const observers = useRef(null)
  const announcement = useAnnouncement(thread)
  const { messages, turn } = thread
  const { onlyAnswers } = useChat()
  const mode = onlyAnswers ? 'answer' : 'ask'
  const elsewhere = useElsewhere(thread, () => refresh(threadKey))
  // Asked, and no answer is coming: the server ended on the way.
  const unanswered = !turn && !thread.running && messages.at(-1)?.role === 'user'
  const started = messages.length > 0 || Boolean(turn)
  const asked = messages.reduce((n, m) => n + (m.role === 'user' ? 1 : 0), 0)
  const { hidden } = usePrivacy()
  const blocks = thread.loaded ? messages.flatMap(questionsOf) : []
  const questions = useQuestions(threadKey, blocks.map(b => b.id))
  const names = questionNames(blocks, questions.get, hidden)
  // The line last pressed, and what the card has in sight.
  const [picked, setPicked] = useState(null)
  const [inSight, setInSight] = useState(null)
  const presses = useRef(0)
  const card = { open: inSight, show: (id, kind) => setPicked({ uid: thread.uid, id, kind, at: ++presses.current }) }

  useEffect(() => {
    if (focusRequest) box.current?.focus()
  }, [focusRequest, consent, thread.uid, started])

  // The room left under the latest question, so that it can stand at the top.
  const makeRoom = useCallback(el => {
    const room = spacer.current
    if (!room) return
    const asked = el.querySelectorAll('[data-asked]')
    const question = roomy.current && asked[asked.length - 1]
    const height = question ? Math.max(0, el.clientHeight - 32 - (room.offsetTop - question.offsetTop)) : 0
    room.style.height = `${height}px`
  }, [])

  const look = useCallback(el => {
    const below = el.scrollHeight - (spacer.current?.offsetHeight ?? 0) - el.scrollTop - el.clientHeight
    setAway(!atEnd.current && below > AWAY)
  }, [])

  // Kept at the end.
  const follow = useCallback(el => {
    makeRoom(el)
    sizes.current = `${el.clientHeight} ${el.scrollHeight}`
    if (!atEnd.current) {
      look(el)
      return
    }
    // The browser stops it at the end.
    el.scrollTop = el.scrollHeight
    put.current = el.scrollTop
    last.current = el.scrollTop
    setAway(false)
  }, [makeRoom, look])
  const grew = useCallback(() => { if (scroll.current) follow(scroll.current) }, [follow])

  // A new question, or another conversation, is shown from its end.
  useLayoutEffect(() => { atEnd.current = true }, [asked, thread.uid])
  useLayoutEffect(() => { roomy.current = false }, [thread.uid])
  const writing = Boolean(turn?.running)
  useLayoutEffect(() => { if (writing) roomy.current = true }, [writing, asked])
  useLayoutEffect(() => {
    if (scroll.current) follow(scroll.current)
  }, [messages, turn, thread.uid, follow])

  // The room changes under it too: a banner arriving, the box growing, a font loading.
  const stayAtEnd = useCallback(el => {
    scroll.current = el
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => follow(el))
    observer.observe(el)
    observer.observe(el.firstElementChild)
    observers.current?.disconnect()
    observers.current = observer
  }, [follow])
  useEffect(() => () => observers.current?.disconnect(), [])

  function onScroll(event) {
    const el = event.currentTarget
    const up = el.scrollTop < last.current - 2
    last.current = el.scrollTop
    if (sizes.current !== `${el.clientHeight} ${el.scrollHeight}`) {
      follow(el)
      return
    }
    if (put.current != null && Math.abs(el.scrollTop - put.current) <= 1) return
    // Content that got shorter: the browser brought the log back to its new end.
    if (put.current > el.scrollTop && el.scrollTop >= el.scrollHeight - el.clientHeight - 1) {
      put.current = el.scrollTop
      return
    }
    put.current = null
    // Any step up stops it following; it follows again once at the end.
    atEnd.current = !up && el.scrollHeight - el.scrollTop - el.clientHeight <= AT_END
    look(el)
  }

  function jump() {
    atEnd.current = true
    follow(scroll.current)
    if (!window.matchMedia?.('(pointer: coarse)').matches) box.current?.focus()
  }

  // The button goes, so the keyboard goes to the box.
  const again = useCallback(() => {
    retry(threadKey)
    box.current?.focus()
  }, [retry, threadKey])

  // A whole answer is not asked for again where one to the same question asked for a change.
  const holdsChange = messages.slice(messages.findLastIndex(m => m.role === 'user') + 1).some(m => changesOf(m).length > 0)

  const gutter = panel ? 'px-4' : 'px-3 sm:px-6'
  const column = panel ? 'w-full' : 'mx-auto w-full max-w-[45rem]'
  // Nothing is asked of a model that waits to be checked again.
  let composer = consent
    ? <Consent threadKey={threadKey} waiting={thread.waiting} onNotNow={onNotNow} />
    : <Composer ref={box} threadKey={threadKey} thread={thread} />
  if (outdated) composer = <CheckAgain />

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
        {/* In a narrow window the box stays at the foot, with the examples above it. */}
        <div className={cx('mb-auto mt-auto flex shrink-0 flex-col text-center @max-[35rem]:min-h-full', column)}>
          {!outdated && <Welcome className="mb-6 @max-[35rem]:mb-auto @max-[35rem]:mt-auto @max-[35rem]:py-6" />}
          <div className={cx('@max-[35rem]:order-2', outdated && '@max-[35rem]:mt-auto')}>{composer}</div>
          {!consent && !outdated && <div className="mt-4 @max-[35rem]:mb-3 @max-[35rem]:mt-0"><Examples wide mode={mode} onPick={text => send(text, threadKey)} /></div>}
        </div>
      </div>
    )
  } else {
    body = (
      <>
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          ref={stayAtEnd}
          onScroll={onScroll}
          data-testid="chat-log"
          className={cx('relative min-w-0 flex-1 overflow-y-auto pb-6 pt-2 [overflow-anchor:none] [@media(max-height:40rem)]:py-0', gutter)}
        >
          <div className={cx('flex flex-col gap-6', column, !started && !consent && 'min-h-full')}>
            {!started && !consent && !outdated && (
              <>
                <Welcome className="mb-auto mt-auto text-center" />
                <Examples mode={mode} onPick={text => send(text, threadKey)} />
              </>
            )}
            {messages.map((message, i) => {
              const latest = i === messages.length - 1 && !turn && !thread.running
              return <Message key={message.id} message={message} card={card} questions={questions} names={names} latest={latest} onRetry={latest && !outdated && (message.stopped || !holdsChange) ? again : undefined} />
            })}
            {elsewhere && (
              <p className="flex items-center gap-2.5 text-muted">
                <MessageSquare size={20} aria-hidden="true" className="shrink-0 text-accent motion-safe:animate-pulse" />
                An answer is still being written.
              </p>
            )}
            {unanswered && !outdated && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <p className="text-muted">This question was not answered.</p>
                <Button size="sm" onClick={() => { retry(threadKey); box.current?.focus() }}>Try again</Button>
              </div>
            )}
            {!turn && !thread.running && !outdated && thread.goOn && thread.goOn === askedLast(thread) && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <p className="text-muted">
                  {changesOf(messages.at(-1)).filter(c => !c.at_once).length > 1
                    ? 'The changes above have been decided.'
                    : 'The change above was approved.'}
                </p>
                <Button size="sm" onClick={() => { goOn(threadKey, thread.goOn); box.current?.focus() }}>Continue</Button>
              </div>
            )}
            {turn && (
              <Turn
                threadKey={threadKey}
                turn={turn}
                // The kept answer above may say it already.
                said={messages.at(-1)?.stopped}
                under={messages.at(-1)?.role === 'assistant'}
                onRetry={outdated ? undefined : again}
                onGrow={grew}
              />
            )}
            <div ref={spacer} aria-hidden="true" className="-mt-6" />
          </div>
        </div>
        {away && (
          <IconButton
            icon={ArrowDown}
            label="Jump to latest"
            onClick={jump}
            className="absolute! bottom-2.5 left-1/2 -translate-x-1/2 rounded-full! border border-rule bg-raised! text-ink shadow-popover"
          />
        )}
        </div>
        {/* What Solon asks of the person sits on the box, and the log gives up the room for it. */}
        {/* On a short window the log gives way first, to nothing if need be. */}
        <div className={cx('flex max-h-[max(55%,20rem)] max-sm:max-h-[max(65%,20rem)] [@media(max-height:40rem)]:max-h-full! [@media(max-height:40rem)]:pt-1 min-h-0 flex-col', (consent || outdated) && 'shrink-0', gutter)}>
          <div className={cx('flex min-h-0 flex-col', column)}>
            <AnswerCard
              key={thread.uid}
              uid={thread.uid}
              threadKey={threadKey}
              messages={messages}
              questions={questions}
              picked={picked?.uid === thread.uid ? picked : null}
              detached={consent || outdated}
              onOpen={setInSight}
            />
          </div>
        </div>
        {/* What stands in for the box may be tall: it scrolls, so that a folded card stays in reach. */}
        <div className={cx(consent || outdated ? 'min-h-0 overflow-y-auto' : 'shrink-0', 'pb-3 [@media(max-height:40rem)]:pb-1.5', gutter, !panel && 'sm:pb-6 sm:[@media(max-height:40rem)]:pb-1.5')}>
          <div className={column}>{composer}</div>
        </div>
      </>
    )
  }

  return (
    // With a card on it, the box loses the corners where they meet, and the two are outlined
    // as one while the words are being typed.
    <div
      className={cx(
        '@container relative flex min-h-0 flex-1 flex-col [&:has([data-answer-card]:not([hidden]))_[data-composer-box]]:rounded-t-none',
        started && '[&:has(textarea[data-composer]:focus)_[data-answer-card]]:border-accent',
        // On a short window the box is one line while a card stands on it, for the rows' sake.
        '[@media(max-height:35rem)]:[&:has([data-answer-card]:not([hidden]):not([data-folded]))_[data-composer-box]]:flex [@media(max-height:35rem)]:[&:has([data-answer-card]:not([hidden]):not([data-folded]))_[data-composer-box]]:items-center [@media(max-height:35rem)]:[&:has([data-answer-card]:not([hidden]):not([data-folded]))_[data-composer-box]]:py-1 [@media(max-height:35rem)]:[&:has([data-answer-card]:not([hidden]):not([data-folded]))_textarea[data-composer]]:min-w-0 [@media(max-height:35rem)]:[&:has([data-answer-card]:not([hidden]):not([data-folded]))_textarea[data-composer]]:flex-1 [@media(max-height:35rem)]:[&:has([data-answer-card]:not([hidden]):not([data-folded]))_textarea[data-composer]]:pb-0',
      )}
    >
      {body}
      <p className="sr-only" aria-live="polite" data-testid="chat-announcement">{announcement}</p>
    </div>
  )
}
