import { Check, X } from 'lucide-react'
import { Button, Card } from '../ui'
import ApprovalPrompt from '../ApprovalPrompt.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { said } from '../../lib/assistant.js'
import { count } from '../../lib/plural.js'
import { cx } from '../ui/cx.js'
import { useChangeStates } from './useChangeStates.js'

// Decline and Approve stay in reach at the foot of the log or the pane while the rest
// scrolls under them, where the window has the height for it.
const FOOT = cx(
  '[@media(min-height:30rem)]:[&_[data-foot]]:sticky [&_[data-foot]]:z-10',
  '[&_[data-foot]]:-mb-4 [&_[data-foot]]:bg-surface [&_[data-foot]]:pb-4 [&_[data-foot]]:pt-2',
)
// In a narrow column the wider answers stand one under another at full width, and Decline
// and Approve share the last line.
export const NARROW = cx(
  '@max-md:[&_[data-wider]>button]:w-full @max-md:[&_[data-wider]>button]:max-w-none',
  '@max-md:[&_[data-foot]_.justify-end>button]:flex-1',
)

// One made at once, because the person allows it: it stands where the answer does, with
// its Undo.
export function AskedChange({ id }) {
  return (
    <Card as="section" aria-label="Change" data-change-card className={cx('@container p-4!', FOOT, NARROW, '[&_[data-foot]]:-bottom-6')}>
      <ApprovalPrompt change={{ id }} asker={false} />
    </Card>
  )
}

const STATE = {
  pending: ['Waiting'], applied: ['Approved', Check], cancelled: ['Declined', X], reverted: ['Undone'],
  expired: ['Lapsed'], stale: ['Not made'], failed: ['Not made'], gone: ['No longer here'],
}

export function ChangeState({ status }) {
  const [words, Icon] = STATE[status] ?? []
  if (!words) return null
  return (
    <span className={cx('inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-sm', status === 'applied' ? 'text-accent' : 'text-muted')}>
      {Icon && <Icon size={16} aria-hidden="true" />}
      {words}
    </span>
  )
}

/** A change as it is named: as asked while it waits, and as it was made once it is. */
export function nameOf(block, request) {
  if (request?.status === 'pending') return request.request ?? request.summary ?? block.summary
  if (request?.status === 'applied' || request?.status === 'reverted') return request.summary ?? block.summary
  return block.summary
}

/**
 * The changes an answer asked for, a line each. They are answered beside the conversation
 * (`pane`: { open: the change open there, shown, show(id, fromItsLine) }), so there is one
 * prompt for each. Those made at once stand here.
 */
export default function ChangeLines({ blocks, pane, review }) {
  const { hidden } = usePrivacy()
  const made = blocks.filter(b => b.at_once)
  const asked = blocks.filter(b => !b.at_once)
  const state = useChangeStates(asked.map(b => b.id))
  const waiting = asked.filter(b => state(b.id)?.status === 'pending')
  return (
    <>
      {made.length > 0 && (
        <div className="mt-3 space-y-2">
          <p className="text-sm text-muted">Done at once, because you allow this.</p>
          {made.map(block => <AskedChange key={block.id} id={block.id} />)}
        </div>
      )}
      {asked.length > 0 && (
        <div className="mt-4">
          {waiting.length > 0 && <p className="mb-3">Nothing changes until you approve.</p>}
          <ul aria-label="Changes" className="divide-y divide-rule overflow-hidden rounded-panel border border-rule">
            {asked.map(block => (
              <li key={block.id}>
                <button
                  type="button"
                  data-change={block.id}
                  aria-expanded={pane.open === block.id}
                  onClick={() => pane.show(block.id, true)}
                  className="flex min-h-12 w-full items-center gap-4 px-4 py-2.5 text-left transition-colors duration-base -outline-offset-2 hover:bg-hover"
                >
                  <bdi className="mr-auto min-w-0 [overflow-wrap:anywhere]">{said(nameOf(block, state(block.id)), hidden)}</bdi>
                  <ChangeState status={state(block.id)?.status} />
                </button>
              </li>
            ))}
          </ul>
          {/* One button for the conversation, under the last answer that has one waiting. */}
          {review > 0 && waiting.length > 0 && !pane.shown && (
            <Button variant="primary" className="mt-3 w-full @min-[35rem]:w-auto" onClick={() => pane.show(waiting[0].id)}>
              Review {count(review, 'change')}
            </Button>
          )}
        </div>
      )}
    </>
  )
}
