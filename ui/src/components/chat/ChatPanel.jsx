import { lazy, Suspense } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { X } from 'lucide-react'
import { Button, IconButton, Skeleton } from '../ui'
import { isDraft, useChat } from '../../contexts/ChatContext.jsx'
import PanelEdge, { usePanelWidth } from './PanelEdge.jsx'
import { useSideMenu } from '../../lib/useSideMenu.js'
import { askPath } from '../../lib/useOpenAsk.js'

// The conversation, and what draws an answer with it, is loaded with the chat and not with the
// first page.
const Conversation = lazy(() => import('./Conversation.jsx'))

// Ask Solon beside another screen, on a wide window. Below 1240px it lies over the page's right
// edge (under the approval card), above that it takes its own column.
export default function ChatPanel() {
  const { offered, panelOpen, panelAsked, closePanel, currentKey, newChat } = useChat()
  const wide = useSideMenu()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const size = usePanelWidth()
  if (!offered || !panelOpen || !wide || /^\/ask(\/|$)/.test(pathname)) return null

  function onKeyDown(event) {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    event.stopPropagation()
    closePanel()
  }

  return (
    <aside
      aria-label="Ask Solon"
      data-chat-panel
      data-print-hide
      onKeyDown={onKeyDown}
      // The approval card sits in the corner, over the panel's foot: the box stays above it.
      style={{ width: size.width, paddingBottom: 'var(--approval-space, 0px)' }}
      className="relative flex shrink-0 flex-col border-l border-rule bg-ground max-[77.5rem]:fixed max-[77.5rem]:inset-y-0 max-[77.5rem]:right-0 max-[77.5rem]:z-dropdown max-[77.5rem]:shadow-dialog"
    >
      <PanelEdge {...size} />
      <div className="flex min-h-14 shrink-0 items-center gap-1 pl-5 pr-3">
        <h2 className="mr-auto text-[0.9375rem] font-medium text-ink">Ask Solon</h2>
        {!isDraft(currentKey) && <Button size="sm" variant="ghost" onClick={newChat}>New chat</Button>}
        <Button size="sm" variant="ghost" onClick={() => { closePanel({ keepFocus: true }); navigate(askPath(currentKey)) }}>
          Open full
        </Button>
        <IconButton size="sm" icon={X} label="Close" onClick={() => closePanel()} />
      </div>
      <Suspense fallback={<div className="flex-1 px-4"><Skeleton lines={3} label="Loading Solon" /></div>}>
        <Conversation threadKey={currentKey} panel focusRequest={panelAsked} onNotNow={() => closePanel()} />
      </Suspense>
    </aside>
  )
}
