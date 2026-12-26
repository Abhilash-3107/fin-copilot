import { useEffect, useRef, useState } from 'react'
import { Navigate, useNavigate, useParams } from 'react-router-dom'
import { Button, Drawer, InlineError, Skeleton } from '../components/ui'
import { dotDigits } from '../components/Amount.jsx'
import { askedFirst, isDraft, useChat } from '../contexts/ChatContext.jsx'
import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import { useSideMenu } from '../lib/useSideMenu.js'
import { askPath } from '../lib/useOpenAsk.js'
import { plainDirection } from '../lib/bidi.js'
import { useMediaQuery } from '../lib/useMediaQuery.js'
import ChangePane from '../components/chat/ChangePane.jsx'
import Conversation from '../components/chat/Conversation.jsx'
import RecentChats from '../components/chat/RecentChats.jsx'

// Ask AI on the full screen: #/ask is a new chat, #/ask/:id a kept one.
export default function Ask() {
  const { id } = useParams()
  const { status, statusError, offered, refreshStatus, currentKey, threads, open, newChat } = useChat()
  const { hidden } = usePrivacy()
  const wide = useSideMenu()
  const navigate = useNavigate()
  const [listOpen, setListOpen] = useState(false)
  const roomForPane = useMediaQuery('(min-width: 1100px)')
  // The change in the pane, and whether the keyboard goes there.
  const [reviewing, setReviewing] = useState(null)
  const taken = useRef(false)
  const key = id ?? currentKey
  // A change just asked for opens by itself.
  const latest = askedFirst(threads.get(key))
  useEffect(() => { setReviewing(null) }, [key])
  useEffect(() => { if (latest) setReviewing(latest) }, [latest])
  useEffect(() => {
    if (!taken.current) return
    taken.current = false
    document.querySelector('[data-pane-title]')?.focus()
  }, [reviewing])
  // Where the pane was opened from, and where the keyboard goes back.
  const opener = useRef(null)

  useEffect(() => {
    if (offered && id) open(id)
  }, [offered, id, open])

  // The conversation in hand has an address of its own. Moved to from here, and not by
  // drawing a redirect, so the screen stays as it is and the keyboard in its box.
  useEffect(() => {
    if (offered && !id && !isDraft(currentKey)) navigate(askPath(currentKey), { replace: true })
  }, [offered, id, currentKey, navigate])

  useEffect(() => {
    const before = document.title
    document.title = 'Ask AI - Finance Copilot'
    return () => { document.title = before }
  }, [])

  if (!status) {
    return statusError
      ? <InlineError what="Ask AI" error={statusError} onRetry={refreshStatus} className="m-4" />
      : <Skeleton label="Loading the page" lines={3} className="m-4 max-w-xl" />
  }
  if (!offered) return <Navigate to="/settings/assistant" replace />
  const plain = plainDirection(threads.get(key)?.title || '')
  const title = hidden ? dotDigits(plain) : plain
  const startNew = () => { newChat(); navigate('/ask') }

  const pane = roomForPane
    ? { open: reviewing, show: change => { taken.current = true; opener.current = change; setReviewing(change) } }
    : undefined
  const closePane = () => {
    document.querySelector(`[data-change="${opener.current ?? reviewing}"]`)?.focus()
    setReviewing(null)
  }

  return (
    <div className="flex h-full">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex min-h-14 shrink-0 items-center gap-1 px-4 nav:px-6">
          <h1 className={title ? 'mr-auto min-w-0 truncate text-[0.9375rem] font-medium text-ink' : 'sr-only'}>
            {title ? <bdi>{title}</bdi> : 'New chat'}
          </h1>
          {/* A narrow window has no menu at the side for these. */}
          {!wide && (
            <div className="ml-auto flex shrink-0 gap-1">
              <Button size="sm" variant="ghost" onClick={event => { event.currentTarget.focus(); setListOpen(true) }}>Chats</Button>
              {!isDraft(key) && <Button size="sm" variant="ghost" onClick={startNew}>New chat</Button>}
            </div>
          )}
        </header>
        {/* On a phone the keyboard would cover the screen, so the box waits to be tapped. */}
        <Conversation threadKey={key} pane={pane} focusRequest={wide ? 1 : 0} onNotNow={() => navigate('/month')} />
        <Drawer open={!wide && listOpen} side="bottom" title="Chats" onClose={() => setListOpen(false)}>
          <RecentChats onChoose={() => setListOpen(false)} />
        </Drawer>
      </div>
      {roomForPane && reviewing && (
        <aside aria-label="Changes to review" className="flex w-[23.75rem] shrink-0 flex-col border-l border-rule">
          <ChangePane key={key} threadKey={key} from={reviewing} onOpen={id => { if (id) setReviewing(id) }} onClose={closePane} />
        </aside>
      )}
    </div>
  )
}
