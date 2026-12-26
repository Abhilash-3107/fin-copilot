import { useEffect, useRef, useState } from 'react'
import { Link, useMatch, useNavigate } from 'react-router-dom'
import { Trash2 } from 'lucide-react'
import { IconButton, InlineError } from '../ui'
import ConfirmDialog from '../ConfirmDialog.jsx'
import { dotDigits } from '../Amount.jsx'
import { useChat } from '../../contexts/ChatContext.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { plainDirection } from '../../lib/bidi.js'
import { chatTitle } from '../../lib/chatTitle.js'
import { couldnt } from '../../lib/errors.js'

const ROW = 'flex min-h-11 items-center rounded-control px-3 text-left text-sm text-muted transition-colors duration-base hover:text-ink'

// New chat and the conversations kept, newest first. `onChoose` hears of either being
// chosen, for a sheet that then closes.
export default function RecentChats({ className, onChoose }) {
  const { conversations, conversationsError, loadConversations, currentKey, newChat, remove, threads } = useChat()
  const { hidden } = usePrivacy()
  const navigate = useNavigate()
  const onAsk = useMatch('/ask/:id?')
  const [asking, setAsking] = useState(null)
  const [removing, setRemoving] = useState(false)
  const [refused, setRefused] = useState(null)
  // The deleted row takes its button with it: the keyboard goes back to the list.
  const list = useRef(null)
  const [removed, setRemoved] = useState(0)
  useEffect(() => {
    if (removed) list.current?.focus()
  }, [removed])
  const title = c => {
    // One that began with a greeting is named after its first question, where that is known.
    const plain = plainDirection(chatTitle(c.title, threads.get(c.id)?.messages)) || 'Untitled'
    return hidden ? dotDigits(plain) : plain
  }

  async function confirm() {
    if (removing) return
    setRemoving(true)
    try {
      const onScreen = Boolean(onAsk) && (onAsk.params.id ?? currentKey) === asking.id
      await remove(asking.id)
      // The one on screen is gone: its address goes with it, and the new chat takes the keyboard.
      if (onScreen) navigate('/ask', { replace: true })
      else setRemoved(n => n + 1)
      setAsking(null)
    } catch (e) {
      setRefused(couldnt('delete it', e))
    } finally {
      setRemoving(false)
    }
  }

  return (
    <div data-testid="recent" className={className}>
      <button ref={list} type="button" className={`${ROW} w-full`} onClick={() => { newChat(); navigate('/ask'); onChoose?.() }}>
        New chat
      </button>
      {conversationsError && (
        <InlineError what="your conversations" error={conversationsError} onRetry={loadConversations} compact className="px-3" />
      )}
      {!conversationsError && conversations.length === 0 && <p className="px-3 pt-3 text-sm text-muted">Your chats will be kept here.</p>}
      {conversations.length > 0 && (
        <>
          <h2 className="px-3 pb-1 pt-3 text-sm font-medium text-muted">Recent</h2>
          <ul className="flex flex-col gap-0.5">
            {conversations.map(c => (
              <li key={c.id} className="group relative flex items-center rounded-control has-[[aria-current]]:bg-active">
                <Link
                  to={`/ask/${c.id}`}
                  onClick={onChoose}
                  aria-current={c.id === currentKey ? 'true' : undefined}
                  // The title has the whole row until its delete button shows.
                  className={`${ROW} min-w-0 flex-1 group-focus-within:pr-10 group-hover:pr-10 aria-[current]:text-ink pointer-coarse:pr-10`}
                >
                  <bdi className="truncate">{title(c)}</bdi>
                </Link>
                <IconButton
                  size="sm"
                  variant="danger"
                  icon={Trash2}
                  label={`Delete ${title(c)}`}
                  onClick={event => { event.currentTarget.focus(); setRefused(null); setAsking(c) }}
                  className="absolute! right-1 opacity-0 focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
                />
              </li>
            ))}
          </ul>
        </>
      )}
      <ConfirmDialog
        open={asking != null}
        danger
        title="Delete this conversation?"
        description={asking ? `"${title(asking)}" is removed for good. Your transactions stay as they are.` : ''}
        confirmLabel="Delete"
        confirmDisabled={removing}
        error={refused}
        onConfirm={confirm}
        onCancel={() => setAsking(null)}
      />
    </div>
  )
}
