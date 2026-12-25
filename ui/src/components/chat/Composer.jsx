import { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from 'react'
import { Link } from 'react-router-dom'
import { ArrowUp, Plus, Square } from 'lucide-react'
import { useChat } from '../../contexts/ChatContext.jsx'
import { cx } from '../ui/cx.js'

const ROUND = 'inline-flex size-11 shrink-0 items-center justify-center rounded-full transition-colors duration-base'
const QUIET = 'rounded-full text-muted hover:bg-hover hover:text-ink'

// The message box. Enter sends and Shift+Enter makes a new line; while an input method is
// composing, Enter is its own. `canAdd` offers the way to add a statement.
const Composer = forwardRef(function Composer({ threadKey, thread, canAdd = false }, ref) {
  const { status, send, stop, setInput, setMode } = useChat()
  const box = useRef(null)
  useImperativeHandle(ref, () => box.current)
  const running = Boolean(thread.turn?.running)
  const value = thread.input
  const answers = thread.mode === 'answer'
  const mode = answers ? 'Only answers' : 'Asks before changes'

  useLayoutEffect(() => {
    const el = box.current
    el.style.height = 'auto'
    if (el.scrollHeight) el.style.height = `${el.scrollHeight}px`
  }, [value])

  function submit(event) {
    event?.preventDefault()
    if (!running && value.trim()) send(value, threadKey)
  }

  function onKeyDown(event) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    submit()
  }

  return (
    <form onSubmit={submit} className="rounded-[1.125rem] border border-control bg-surface px-3 pb-2 pt-3 text-left has-[textarea:focus]:border-accent">
      <textarea
        ref={box}
        data-composer
        rows={1}
        value={value}
        maxLength={4000}
        aria-label="Your message"
        placeholder={thread.messages.length ? 'Ask a follow-up' : answers ? 'Ask about your money' : 'Ask about your money, or ask for a change'}
        onChange={event => setInput(threadKey, event.target.value)}
        onKeyDown={onKeyDown}
        // The box around it draws the focus: its border turns to the accent.
        className="block max-h-40 w-full resize-none bg-transparent px-2 pb-2 text-base leading-normal text-ink outline-none"
      />
      <div className="flex items-center gap-1">
        {canAdd && (
          <Link to="/add" aria-label="Add a statement" title="Add a statement" className={cx(ROUND, QUIET)}>
            <Plus size={20} aria-hidden="true" />
          </Link>
        )}
        <button
          type="button"
          aria-label={`Mode: ${mode}. Click to switch`}
          onClick={() => setMode(threadKey, answers ? 'ask' : 'answer')}
          className={cx('min-h-11 shrink-0 whitespace-nowrap px-3 text-sm', QUIET)}
        >
          {mode}
        </button>
        {/* A phone has no room for it beside the mode; Settings says it. */}
        <Link to="/settings/assistant" className={cx('inline-flex min-h-11 min-w-0 items-center px-3 text-sm max-sm:hidden', QUIET)}>
          <span className="truncate">{status?.hosted ? status.host : 'On this computer'}</span>
        </Link>
        {running ? (
          <button
            key="stop"
            type="button"
            aria-label="Stop"
            onClick={() => { stop(threadKey); box.current.focus() }}
            className={cx(ROUND, 'ml-auto bg-raised text-ink hover:bg-hover')}
          >
            <Square size={16} fill="currentColor" aria-hidden="true" />
          </button>
        ) : (
          <button
            key="send"
            type="submit"
            aria-label="Send"
            disabled={!value.trim()}
            className={cx(ROUND, 'ml-auto bg-accent text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:bg-raised disabled:text-muted')}
          >
            <ArrowUp size={20} aria-hidden="true" />
          </button>
        )}
      </div>
    </form>
  )
})

export default Composer
