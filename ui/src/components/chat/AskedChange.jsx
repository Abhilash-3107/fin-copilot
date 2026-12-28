import { Check, X } from 'lucide-react'
import { Card } from '../ui'
import ApprovalPrompt from '../ApprovalPrompt.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { said } from '../../lib/assistant.js'
import { formatDate, formatDateRange } from '../../lib/dates.js'
import { dotDigits, formatRupees } from '../Amount.jsx'
import { count, joinWords } from '../../lib/plural.js'
import { cx } from '../ui/cx.js'
import { useChangeStates } from './useChangeStates.js'
import { answeredIn, isGone, waitingIn } from './useQuestions.js'

// Decline and Approve stay in reach at the foot of the log while the rest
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
  expired: ['Lapsed'], stale: ['Not made'], replaced: ['Replaced'], failed: ['Not made'], gone: ['No longer here'],
}

export function ChangeState({ status, replaced }) {
  const [words, Icon] = STATE[replaced ? 'replaced' : status] ?? []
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

// When its payments were made, and how much they come to.
const dated = rows => {
  const days = rows.map(r => r.date).filter(Boolean).sort()
  if (!days.length) return ''
  return days[0] === days.at(-1) ? formatDate(days[0]) : formatDateRange(days[0], days.at(-1))
}
const summed = rows => {
  if (!rows.length || rows.some(r => r.amount == null)) return ''
  const one = rows.every(r => r.direction === rows[0].direction)
  return formatRupees(rows.reduce((sum, r) => sum + r.amount, 0), one ? { debitCredit: rows[0].direction } : undefined)
}

/**
 * What each of `blocks` is called, by id. Those that would read the same say their date too,
 * and the amount where that is the same, hidden like any other.
 */
export function namesOf(blocks, state, hidden) {
  let names = blocks.map(block => ({ id: block.id, name: nameOf(block, state(block.id)), rows: state(block.id)?.rows ?? [] }))
  for (const more of [dated, summed]) {
    const times = new Map()
    for (const { name } of names) times.set(name, (times.get(name) ?? 0) + 1)
    names = names.map(each => {
      const words = times.get(each.name) > 1 && more(each.rows)
      return words ? { ...each, name: `${each.name}, ${words}` } : each
    })
  }
  return new Map(names.map(each => [each.id, said(each.name, hidden)]))
}

const LINE = cx(
  'flex min-h-12 w-full items-center gap-4 px-4 py-2.5 text-left transition-colors duration-base -outline-offset-2 hover:bg-hover',
  // The one open in the card.
  'aria-expanded:bg-hover aria-expanded:shadow-[inset_2px_0_0_var(--color-accent)]',
)
const LINES = 'divide-y divide-rule overflow-hidden rounded-panel border border-rule'

// How many transactions a block asks about: what is read of it, once it is.
const asks = (block, data) => `${count(data?.total ?? block.transaction_ids.length, 'transaction')} to categorise`

/**
 * What each block of questions is called, by id. Those that would read the same say their
 * payees too, and their days where that is the same.
 */
export function questionNames(blocks, get, hidden) {
  let names = blocks.map(block => {
    const data = get(block.id)?.data
    return { id: block.id, groups: data?.groups ?? [], name: asks(block, data) }
  })
  const payees = groups => {
    const all = [...new Set(groups.map(g => (hidden ? dotDigits(g.name) : g.name)))]
    return all.length > 2 ? `${all[0]} and ${all.length - 1} more` : joinWords(all)
  }
  for (const more of [payees, groups => dated(groups.flatMap(g => g.transactions))]) {
    const times = new Map()
    for (const { name } of names) times.set(name, (times.get(name) ?? 0) + 1)
    names = names.map(each => {
      const words = times.get(each.name) > 1 && more(each.groups)
      return words ? { ...each, name: `${each.name}, ${words}` } : each
    })
  }
  return new Map(names.map(each => [each.id, each.name]))
}

/** A line for one block of questions: how many, and how far along. */
export function QuestionLine({ block, name, read, card }) {
  const data = read?.data
  const nothing = data && data.groups.length === 0
  const gone = isGone(read)
  const left = data ? waitingIn(data).length : null
  const done = data ? answeredIn(data) : 0
  let words = left === null ? null : left === 0 ? 'Done' : done === 0 ? 'Waiting' : `${done} of ${data.total} done`
  if (gone) words = 'No longer here'
  const inside = (
    <>
      <span className="mr-auto min-w-0 [overflow-wrap:anywhere]"><bdi>{nothing ? 'Nothing left to categorise' : name}</bdi></span>
      {words && !nothing && (
        <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-sm text-muted">
          {left === 0 && !gone && <Check size={16} aria-hidden="true" />}
          {words}
        </span>
      )}
    </>
  )
  return (
    <div className={cx('mt-4', LINES)}>
      {nothing || gone
        // There is nothing to open.
        ? <div className="flex min-h-12 items-center gap-4 px-4 py-2.5 text-muted">{inside}</div>
        : (
          <button type="button" data-questions={block.id} aria-expanded={card.open === block.id} onClick={() => card.show(block.id, 'questions')} className={LINE}>
            {inside}
          </button>
        )}
    </div>
  )
}

/**
 * The changes an answer asked for, a line each. They are answered in the card above the
 * message box (`card`: { open: what is in sight there, show(id, kind) }), so there is one
 * prompt for each. Those made at once stand here.
 */
export default function ChangeLines({ blocks, card }) {
  const { hidden } = usePrivacy()
  const made = blocks.filter(b => b.at_once)
  const asked = blocks.filter(b => !b.at_once)
  const state = useChangeStates(asked.map(b => b.id))
  const waiting = asked.filter(b => state(b.id)?.status === 'pending')
  const names = namesOf(asked, state, hidden)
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
          <ul aria-label="Changes" className={LINES}>
            {asked.map(block => (
              <li key={block.id}>
                <button type="button" data-change={block.id} aria-expanded={card.open === block.id} onClick={() => card.show(block.id, 'changes')} className={LINE}>
                  <bdi className="mr-auto min-w-0 [overflow-wrap:anywhere]">{names.get(block.id)}</bdi>
                  <ChangeState status={state(block.id)?.status} replaced={state(block.id)?.replaced} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  )
}
