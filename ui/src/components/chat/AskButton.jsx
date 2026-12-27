import { Button } from '../ui'
import { useChat } from '../../contexts/ChatContext.jsx'
import { useOpenAsk } from '../../lib/useOpenAsk.js'

function Ask() {
  const { panelOpen, closePanel } = useChat()
  const openAsk = useOpenAsk()
  return (
    <Button
      aria-expanded={panelOpen}
      // Not every browser focuses a clicked button, and focus returns to what had it.
      onClick={event => {
        event.currentTarget.focus()
        if (panelOpen) closePanel()
        else openAsk()
      }}
      data-print-hide
      className="print:hidden"
    >
      Ask Solon
    </Button>
  )
}

// Only when chat can be used: nothing of it is shown otherwise.
export default function AskButton() {
  return useChat().offered ? <Ask /> : null
}
