import { useState } from 'react'
import { Button, Card } from '../ui'
import ApprovalPrompt from '../ApprovalPrompt.jsx'
import { useApprovals } from '../../contexts/ApprovalsContext.jsx'
import { useChat } from '../../contexts/ChatContext.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { said } from '../../lib/assistant.js'
import { cx } from '../ui/cx.js'

// The buttons stay in reach at the foot of the log or the pane (both end 24px below their
// content) while the rows scroll under them, where the window has the height for it.
const FOOT = cx(
  '[@media(min-height:30rem)]:[&_[data-foot]]:sticky [&_[data-foot]]:-bottom-6 [&_[data-foot]]:z-10',
  '[&_[data-foot]]:-mb-4 [&_[data-foot]]:bg-surface [&_[data-foot]]:pb-4 [&_[data-foot]]:pt-2',
)
// In a narrow column the answers stand one under another at full width, not ragged, and the
// two short ones, Decline and Approve, share the last line.
const NARROW = cx(
  '@max-md:[&_[data-foot]_.justify-end>button]:w-full @max-md:[&_[data-foot]_.justify-end>button]:max-w-none',
  '@max-md:[&_[data-foot]_.justify-end>[data-autofocus]]:order-1 @max-md:[&_[data-foot]_.justify-end>[data-autofocus]]:w-auto!',
  '@max-md:[&_[data-foot]_.justify-end>[data-autofocus]]:flex-1',
  '@max-md:[&_[data-foot]_.justify-end>button:last-child]:order-2 @max-md:[&_[data-foot]_.justify-end>button:last-child]:w-auto!',
  '@max-md:[&_[data-foot]_.justify-end>button:last-child]:flex-1',
)

// A change asked for in a conversation, with the person's answer. Approved here, the
// conversation goes on from it; "Suggest something else" declines it and says their words.
export function AskedChange({ threadKey, id }) {
  const { goOn, suggest } = useChat()
  // Read again after it was declined from here.
  const [version, setVersion] = useState(0)
  return (
    <Card as="section" aria-label="Change" data-change-card className={cx('@container p-4!', FOOT, NARROW)}>
      <ApprovalPrompt
        key={version}
        change={{ id }}
        asker={false}
        onDecided={({ status }) => { if (status === 'applied') goOn(threadKey, id) }}
        onSuggest={async text => {
          // The field goes with the words: the keyboard goes on to the message box.
          document.querySelector('[data-composer]')?.focus()
          await suggest(threadKey, id, text)
          setVersion(n => n + 1)
        }}
      />
    </Card>
  )
}

/**
 * A change where the answer that asked for it stands. One that waits is answered here, or
 * with `pane` ({ open, show }) in the pane at the side, so there is one prompt for it.
 */
export default function ChangeBlock({ block, threadKey, pane }) {
  const { waiting } = useApprovals()
  const { hidden } = usePrivacy()
  if (block.at_once) {
    return (
      <div className="mt-3">
        <p className="mb-2 text-sm text-muted">Done at once, because you allow this.</p>
        <AskedChange threadKey={threadKey} id={block.id} />
      </div>
    )
  }
  if (!pane) return <div className="mt-3"><AskedChange threadKey={threadKey} id={block.id} /></div>
  const waits = waiting.find(w => w.id === block.id)
  // Which one it is, after it is decided too.
  const what = waits?.request ?? waits?.summary ?? block.summary
  return (
    <div className="mt-2">
      {waits && <p>Nothing changes until you approve.</p>}
      <button
        type="button"
        data-change={block.id}
        aria-expanded={pane.open === block.id}
        onClick={() => pane.show(block.id)}
        className={cx(
          'mt-3 flex min-h-14 w-full items-center justify-between gap-4 rounded-panel border border-rule px-4 py-3 text-left',
          'transition-colors duration-base hover:bg-hover',
        )}
      >
        <span className="shrink-0 font-medium">{waits ? 'Review the change' : 'See the change'}</span>
        {what && <bdi className="min-w-0 truncate text-sm text-muted">{said(what, hidden)}</bdi>}
      </button>
    </div>
  )
}

// The pane at the side of the full screen.
export function ChangePane({ threadKey, id, onClose }) {
  const { waiting } = useApprovals()
  const waits = waiting.find(w => w.id === id)
  return (
    <aside aria-label="Change to review" className="flex w-[23.75rem] shrink-0 flex-col gap-3 overflow-y-auto border-l border-rule px-4 pb-6 pt-3">
      <div className="flex shrink-0 items-center gap-2">
        <h2 tabIndex={-1} data-pane-title className="mr-auto rounded-control text-[0.9375rem] font-medium text-ink">
          {waits ? 'Change to review' : 'Change'}
        </h2>
        <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
      </div>
      <AskedChange key={id} threadKey={threadKey} id={id} />
      {waits?.can_leave_out && <p className="text-sm text-muted">Untick anything you want to leave as it is.</p>}
    </aside>
  )
}
