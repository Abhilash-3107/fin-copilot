import { useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ChevronDown } from 'lucide-react'
import Popover from './Popover.jsx'
import { useDevMode } from '../../contexts/DevModeContext.jsx'
import { modelName } from '../../lib/modelName.js'
import { useChat } from '../../contexts/ChatContext.jsx'
import { cx } from '../ui/cx.js'

export const PILL = 'inline-flex h-10 min-w-0 items-center gap-1 rounded-full px-3 text-sm text-muted transition-colors duration-base hover:bg-hover hover:text-ink aria-expanded:bg-hover aria-expanded:text-ink pointer-coarse:h-11'
const LINK = 'inline-flex min-h-9 items-center rounded-control font-medium text-accent hover:underline pointer-coarse:min-h-11'

/** Where the model runs, in words. */
export function where(status) {
  if (!status.hosted) return 'On this computer'
  return status.host === 'api.openai.com' ? 'Online, by OpenAI' : `Online, at ${status.host}`
}

// The model's name: what it is, where it runs, and what it is sent.
export default function ModelButton() {
  const { status } = useChat()
  const devMode = useDevMode()
  const [open, setOpen] = useState(null)
  const trigger = useRef(null)
  if (!status?.model) return null
  const close = () => setOpen(null)
  const name = modelName(status.model)
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-label={`Model: ${name}`}
        aria-haspopup="dialog"
        aria-expanded={Boolean(open)}
        onClick={() => setOpen(open ? null : 'model')}
        className={PILL}
      >
        <span className="truncate">{name}</span>
        <ChevronDown size={16} aria-hidden="true" className="shrink-0" />
      </button>
      {open === 'model' && (
        <Popover key="model" label="Model" trigger={trigger} onClose={close} className="left-0 w-64 max-w-full px-4 pb-1.5 pt-3.5 @min-[35rem]:left-11">
          <p className="font-medium [overflow-wrap:anywhere]">{name}</p>
          {devMode && name !== status.model && <p className="font-mono text-sm text-muted [overflow-wrap:anywhere]">{status.model}</p>}
          <p className="text-sm text-muted [overflow-wrap:anywhere]">{where(status)}</p>
          <button type="button" className={cx(LINK, 'text-sm')} onClick={() => setOpen('sent')}>What is sent</button>
        </Popover>
      )}
      {open === 'sent' && (
        <Popover key="sent" label="What is sent" trigger={trigger} onClose={close} className="left-0 w-[22.5rem] max-w-full space-y-2 px-4 pb-2.5 pt-3.5 text-sm @min-[35rem]:left-11">
          <p className="font-medium [overflow-wrap:anywhere]">What is sent to {name}</p>
          {status.hosted ? (
            <>
              <p>
                Your question, and what is looked up to answer it: names, dates, notes and bank
                descriptions of transactions, and your accounts, categories, groups and people.
              </p>
              <p>
                {status.hide_amounts
                  ? 'Amounts are replaced with placeholders and filled in on this computer.'
                  : 'Amounts are sent as they are.'}
              </p>
            </>
          ) : <p>Nothing leaves this computer: the model runs here.</p>}
          <Link to="/settings/assistant" className={LINK}>Open Settings</Link>
        </Popover>
      )}
    </>
  )
}
