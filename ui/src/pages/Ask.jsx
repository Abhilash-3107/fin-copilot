import { useEffect, useState } from 'react'
import { Navigate, useNavigate, useParams } from 'react-router-dom'
import { Button, Drawer, InlineError, Skeleton } from '../components/ui'
import { dotDigits } from '../components/Amount.jsx'
import { isDraft, useChat } from '../contexts/ChatContext.jsx'
import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import { useSideMenu } from '../lib/useSideMenu.js'
import { askPath } from '../lib/useOpenAsk.js'
import { plainDirection } from '../lib/bidi.js'
import Conversation from '../components/chat/Conversation.jsx'
import RecentChats from '../components/chat/RecentChats.jsx'

// Ask Solon on the full screen: #/ask is a new chat, #/ask/:id a kept one.
export default function Ask() {
  const { id } = useParams()
  const { status, statusError, offered, refreshStatus, currentKey, threads, open, newChat } = useChat()
  const { hidden } = usePrivacy()
  const wide = useSideMenu()
  const navigate = useNavigate()
  const [listOpen, setListOpen] = useState(false)
  const key = id ?? currentKey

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
    document.title = 'Ask Solon - Unomic'
    return () => { document.title = before }
  }, [])

  if (!status) {
    return statusError
      ? <InlineError what="Solon" error={statusError} onRetry={refreshStatus} className="m-4" />
      : <Skeleton label="Loading the page" lines={3} className="m-4 max-w-xl" />
  }
  if (!offered) return <Navigate to="/settings/assistant" replace />
  const plain = plainDirection(threads.get(key)?.title || '')
  const title = hidden ? dotDigits(plain) : plain
  const startNew = () => { newChat(); navigate('/ask') }

  return (
    // On a short window the card takes the heading's room.
    <div className="flex h-full [@media(max-height:40rem)]:[&:has([data-answer-card]:not([hidden]):not([data-folded]))_header]:hidden">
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
        <Conversation threadKey={key} focusRequest={wide ? 1 : 0} onNotNow={() => navigate('/month')} />
        <Drawer open={!wide && listOpen} side="bottom" title="Chats" onClose={() => setListOpen(false)}>
          <RecentChats onChoose={() => setListOpen(false)} />
        </Drawer>
      </div>
    </div>
  )
}
