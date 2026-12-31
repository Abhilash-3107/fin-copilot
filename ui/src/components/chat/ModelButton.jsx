import { useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ChevronDown } from 'lucide-react'
import Popover from './Popover.jsx'
import { modelName } from '../../lib/modelName.js'
import { useChat } from '../../contexts/ChatContext.jsx'

export const PILL = 'inline-flex h-10 min-w-0 items-center gap-1 rounded-full px-3 text-sm text-muted transition-colors duration-base hover:bg-hover hover:text-ink aria-expanded:bg-hover aria-expanded:text-ink pointer-coarse:h-11'
const LINK = 'inline-flex min-h-9 items-center rounded-control font-medium text-accent hover:underline pointer-coarse:min-h-11'

// The button says how it answers, whichever model that is; a click names the model.
export default function ModelButton() {
  const { status } = useChat()
  const [open, setOpen] = useState(false)
  const trigger = useRef(null)
  if (!status?.model) return null
  const close = () => setOpen(false)
  // Beside another page, the chat stays when the link is followed.
  const follow = () => { close(); trigger.current?.focus() }
  const name = modelName(status.model)
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-label="Model: Fast"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={PILL}
      >
        <span className="truncate">Fast</span>
        <ChevronDown size={16} aria-hidden="true" className="shrink-0" />
      </button>
      {open && (
        <Popover label="Model" trigger={trigger} onClose={close} under className="left-0 w-44 max-w-full px-3.5 pb-1 pt-2.5 text-[0.8125rem] @min-[35rem]:left-11">
          <p className="text-muted [overflow-wrap:anywhere]">{name}</p>
          <Link to="/settings/assistant" onClick={follow} className={LINK}>Open Settings</Link>
        </Popover>
      )}
    </>
  )
}
