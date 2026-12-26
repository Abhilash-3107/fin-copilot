import { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from 'react'
import { Link } from 'react-router-dom'
import { ArrowUp, Plus, Square } from 'lucide-react'
import { useChat } from '../../contexts/ChatContext.jsx'
import { cx } from '../ui/cx.js'
import ModelButton from './ModelButton.jsx'

const ROUND = 'inline-flex size-10 shrink-0 items-center justify-center rounded-full transition-colors duration-base pointer-coarse:size-11'
const QUIET = 'rounded-full text-muted hover:bg-hover hover:text-ink'

// The message box. Enter sends and Shift+Enter makes a new line; while an input method is
// composing, Enter is its own.
const Composer = forwardRef(function Composer({ threadKey, thread }, ref) {
  const { send, stop, setInput, setMode } = useChat()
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

  // Quiet until there is something said: a new chat opens with the keyboard in the box.
  const begun = thread.messages.length > 0 || Boolean(thread.turn)

  return (
    <form
      onSubmit={submit}
      onPointerDown={event => {
        // A press on the box's own ground goes on to the words.
        if (event.target.closest('button, a, textarea, [role="dialog"]')) return
        event.preventDefault()
        box.current.focus()
      }}
      className={cx(
        'relative cursor-text rounded-[1.25rem] border border-control bg-surface px-2.5 pb-2 pt-3.5 text-left transition-colors duration-base',
        begun && 'has-[textarea:focus]:border-accent',
      )}
    >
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
        className="block max-h-[12.5rem] w-full resize-none bg-transparent px-2.5 pb-2.5 text-base leading-normal text-ink outline-none"
      />
      <div className="flex cursor-default items-center gap-0.5">
        <Link to="/add" aria-label="Add a statement" title="Add a statement" className={cx(ROUND, QUIET)}>
          <Plus size={20} aria-hidden="true" />
        </Link>
        <button
          type="button"
          aria-label={`Mode: ${mode}. Click to switch`}
          onClick={() => setMode(threadKey, answers ? 'ask' : 'answer')}
          className={cx('min-h-10 shrink-0 whitespace-nowrap px-3 text-sm pointer-coarse:min-h-11', QUIET)}
        >
          {mode}
        </button>
        <ModelButton />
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
