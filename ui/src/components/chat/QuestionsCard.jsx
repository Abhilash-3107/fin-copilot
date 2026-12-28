import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ChevronDown } from 'lucide-react'
import { Button, InlineError, Skeleton } from '../ui'
import Amount, { dotDigits } from '../Amount.jsx'
import CategoryTypeahead from '../CategoryTypeahead.jsx'
import { resetCategoryPickerCache } from '../CategoryPicker.jsx'
import { SEEN_MS } from '../ApprovalPrompt.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { useToast } from '../../contexts/ToastContext.jsx'
import { api } from '../../lib/api.js'
import { formatDate } from '../../lib/dates.js'
import { couldnt } from '../../lib/errors.js'
import { count } from '../../lib/plural.js'
import { announceDecided } from '../../lib/undone.js'
import { useUndo } from '../../lib/undo.js'
import { cx } from '../ui/cx.js'
import CardShell from './CardShell.jsx'
import { waitingIn } from './useQuestions.js'
import { mayTake } from './mayTake.js'

const END = 'end'
const keyOf = group => `${group.key}|${group.direction}`
const labelWords = ({ category, subcategory }) => (subcategory ? `${category} › ${subcategory}` : category)
const same = (a, b) => Boolean(a) && a.category === b.category && (a.subcategory ?? null) === (b.subcategory ?? null)

function When({ group }) {
  const { hidden } = usePrivacy()
  const [open, setOpen] = useState(false)
  const { transactions, direction } = group
  const note = text => text && <span className="text-muted [overflow-wrap:anywhere]"> · <bdi>{hidden ? dotDigits(text) : text}</bdi></span>
  if (transactions.length === 1) {
    const [one] = transactions
    return (
      <p className="text-sm text-muted">
        <Amount value={one.amount} debitCredit={direction} /> · {formatDate(one.date)}{note(one.note)}
      </p>
    )
  }
  return (
    <>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-h-8 items-center gap-1.5 rounded-control text-left text-sm text-muted hover:text-ink pointer-coarse:min-h-11">
        <span>
          {count(transactions.length, 'transaction')}, <Amount value={transactions.reduce((sum, t) => sum + t.amount, 0)} debitCredit={direction} />
        </span>
        <ChevronDown size={16} aria-hidden="true" className={cx(open && 'rotate-180')} />
      </button>
      {open && (
        <ul aria-label="Transactions" className="mt-1 divide-y divide-rule border-y border-rule text-sm">
          {transactions.map(t => (
            <li key={t.id} className="flex items-baseline justify-between gap-3 py-1.5">
              <span className="min-w-0 text-muted">{formatDate(t.date)}{note(t.note)}</span>
              <Amount value={t.amount} debitCredit={direction} />
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

// Any category, searched for or made new.
function OtherCategory({ onPick, onClose }) {
  const toast = useToast()
  const [tree, setTree] = useState([])
  const [chosen, setChosen] = useState(null)
  const input = useRef(null)
  useEffect(() => {
    let live = true
    api.get('/categories').then(found => { if (live) setTree(found) },
      error => toast(couldnt('load the categories', error), 'error'))
    input.current?.focus()
    return () => { live = false }
  }, [toast])

  async function create(parentId, name) {
    try {
      const made = parentId
        ? await api.post('/categories/subcategories', { parent_id: parentId, name })
        : await api.post('/categories', { name })
      resetCategoryPickerCache()
      const next = [...tree, made]
      setTree(next)
      const parent = parentId ? next.find(c => c.id === parentId)?.name : made.name
      const label = { category: parent, subcategory: parentId ? made.name : null }
      setChosen(label.category)
      onPick(label)
      return made
    } catch (error) {
      toast(couldnt(`add "${name}"`, error), 'error', { duration: 0 })
      return null
    }
  }

  return (
    <div className="mt-2">
      <CategoryTypeahead
        inline
        inputRef={input}
        label="Search categories"
        tree={tree}
        chosenCategory={chosen}
        onPick={option => onPick({ category: option.category, subcategory: option.subcategory ?? null })}
        onCreate={create}
        onDone={onClose}
      />
    </div>
  )
}

/**
 * One block of questions, a payee at a time. A pick is the person's own answer, so it is
 * saved at once, as in Check.
 */
export default function Questions({ read, onRetry, folded, onFold, away, detached, changes, questions, onDone, rootRef, focusAsked }) {
  const { hidden } = usePrivacy()
  const undo = useUndo()
  const toast = useToast()
  const [current, setCurrent] = useState(null)
  const [skipped, setSkipped] = useState(() => new Set())
  // What was saved here, until the next reading says it: { key: { label, data } }.
  const [saved, setSaved] = useState({})
  const [notice, setNotice] = useState(null)
  const [failed, setFailed] = useState(null)
  const [busy, setBusy] = useState(null)
  const [other, setOther] = useState(false)
  const sending = useRef(false)
  const title = useRef(null)
  const otherButton = useRef(null)
  const takeTitle = useRef(false)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  // Read when a save ends, which may be long after it was pressed.
  const inSight = !folded && !away
  const watched = useRef(inSight)
  watched.current = inSight

  const data = read?.data
  const groups = (data?.groups ?? []).map(group => {
    const here = saved[keyOf(group)]
    return here && here.data === data ? { ...group, answered: here.label } : group
  })
  const next = (after, without) => {
    const order = [...groups.slice(after + 1), ...groups.slice(0, after + 1)]
    const found = order.find(g => !g.answered && !without.has(keyOf(g)))
    return found ? keyOf(found) : END
  }
  const group = current === END ? null : groups.find(g => keyOf(g) === current)
  const at = group ? groups.indexOf(group) : groups.length
  const key = group ? keyOf(group) : current

  // Where it starts, and where it goes if the payee in sight is no longer there.
  useEffect(() => {
    if (data && (current === null || (current !== END && !group))) setCurrent(next(-1, skipped))
  }, [data, current]) // eslint-disable-line react-hooks/exhaustive-deps

  // A tap meant for the payee before must not answer for this one.
  const shownAt = useRef(0)
  useEffect(() => { if (inSight) shownAt.current = performance.now() }, [key, inSight])

  useEffect(() => { if (focusAsked) takeTitle.current = true }, [focusAsked])
  useEffect(() => {
    if (!takeTitle.current || !inSight || !title.current) return
    takeTitle.current = false
    title.current.focus({ preventScroll: true })
  })

  function go(to) {
    takeTitle.current = mayTake(rootRef.current)
    setOther(false)
    setFailed(null)
    setCurrent(to)
  }

  async function save(label) {
    if (sending.current || !group) return
    sending.current = true
    const mine = keyOf(group)
    const name = hidden ? dotDigits(group.name) : group.name
    const ids = group.transactions.map(t => t.id)
    setBusy(labelWords(label))
    setFailed(null)
    try {
      const done = await api.post('/annotations/bulk-label', { transaction_ids: ids, label })
      const without = new Set(skipped)
      without.delete(mine)
      setSkipped(without)
      setSaved(old => ({ ...old, [mine]: { label, data } }))
      setNotice({ key: mine, label, change: done.change_id })
      const order = [...groups.slice(at + 1), ...groups.slice(0, at)]
      const following = order.find(g => !g.answered && !without.has(keyOf(g)))
      go(following ? keyOf(following) : END)
      announceDecided(ids)
    } catch (error) {
      const words = error.status && error.status < 500 ? error.message : couldnt('save that answer', error)
      setOther(false)
      setFailed({ key: mine, label, name, words })
      // Said where the person is, if they have left it or folded it.
      if (!alive.current || !watched.current) toast(`Not saved: ${name}. ${words}`, 'error', { duration: 0 })
      // The reply may be all that was lost.
      onRetry()
    } finally {
      sending.current = false
      setBusy(null)
    }
  }

  function closeOther() {
    setOther(false)
    if (mayTake(rootRef.current)) otherButton.current?.focus({ preventScroll: true })
  }

  const tooSoon = event => event.detail > 1 || performance.now() - shownAt.current < SEEN_MS
  const pick = (event, label) => { if (!tooSoon(event)) save(label) }

  function skip(event) {
    if (event.detail > 1 || sending.current) return
    setNotice(null)
    if (group.answered) {
      go(at + 1 < groups.length ? keyOf(groups[at + 1]) : next(at, skipped))
      return
    }
    const without = new Set(skipped).add(keyOf(group))
    setSkipped(without)
    go(next(at, without))
  }

  function back(event) {
    if (event.detail > 1 || sending.current) return
    setNotice(null)
    go(keyOf(groups[at - 1]))
  }

  async function undoLast(event) {
    if (event.detail > 1) return
    const last = notice
    const outcome = await undo([last.change])
    if (!outcome.undone.length) return
    setSaved(old => {
      const { [last.key]: _gone, ...rest } = old
      return rest
    })
    setNotice(null)
    go(last.key)
  }

  // A key held down from the last payee presses nothing here.
  const held = event => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
  }

  const waiting = waitingIn({ groups }).length
  // Gone once a reading shows the answer arrived after all: only the reply was lost.
  const failure = failed && !same(groups.find(g => keyOf(g) === failed.key)?.answered, failed.label) ? failed : null
  let summary = data && waiting ? `${count(waiting, 'transaction')} to categorise` : 'Questions from Solon'
  if (changes) summary = `${count(changes, 'change')} and ${count(questions, 'question')}`
  if (failure) summary = `Not saved: ${failure.name}`
  const ended = data && !group && current === END
  const shell = { rootRef, name: 'Questions', titleRef: title, folded, onFold, away, detached, summary }

  if (!data) {
    return (
      <CardShell {...shell} title="Questions" onClose={read?.error ? onDone : undefined}>
        <div className="min-h-0 overflow-y-auto px-5 pb-4">
          {read?.error
            ? <InlineError what="these questions" error={read.error} onRetry={onRetry} />
            : <Skeleton lines={3} label="Loading the questions" />}
        </div>
      </CardShell>
    )
  }

  const line = notice?.label ?? group?.answered
  // The next payee is in sight by now, so what was saved says whose it was.
  const whose = notice && notice.key !== key && groups.find(g => keyOf(g) === notice.key)?.name
  const status = line && (
    <p role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {whose ? <><bdi>{hidden ? dotDigits(whose) : whose}</bdi> saved as </> : 'Saved as '}{labelWords(line)}
      </span>
      {notice?.change && <Button size="sm" variant="ghost" className="h-6! px-1.5! underline underline-offset-2" onClick={undoLast}>Undo</Button>}
    </p>
  )

  if (ended) {
    return (
      <CardShell {...shell} title={waiting ? 'Done for now' : 'All done'} onClose={onDone}>
        <div className="min-h-0 overflow-y-auto px-5 pb-4">
          <p className="text-ink">{count(Math.max(0, data.total - waiting), 'transaction')} categorised{waiting ? `, ${waiting} skipped` : ''}.</p>
          {waiting > 0 && (
            <p className="mt-1 text-sm text-muted">
              The skipped ones stay in Check. <Link to="/check" className="rounded-control text-ink underline underline-offset-2">Open Check</Link>
            </p>
          )}
          <div className="mt-2">{status}</div>
          <div className="mt-3 flex items-center gap-2">
            <Button size="sm" variant="ghost" className="-ml-3" onClick={event => { if (event.detail < 2) { setNotice(null); go(keyOf(groups.at(-1))) } }}>Back</Button>
            <Button variant="primary" className="ml-auto" onClick={event => { if (event.detail < 2) onDone() }}>Done</Button>
          </div>
        </div>
      </CardShell>
    )
  }

  if (!group) return <CardShell {...shell} title="Questions" />

  const name = hidden ? dotDigits(group.name) : group.name
  return (
    <CardShell
      {...shell}
      title={name}
      tools={<span className="num mr-1 whitespace-nowrap text-sm text-muted">{at + 1} of {groups.length}</span>}
      foot={(
        <div className="flex shrink-0 items-center gap-2 border-t border-rule px-5 py-2 [@media(max-height:40rem)]:py-0.5">
          {at > 0 && <Button size="sm" variant="ghost" className="-ml-3" onClick={back}>Back</Button>}
          <Button size="sm" variant="ghost" className="-mr-3 ml-auto" onClick={skip}>{group.answered ? 'Next' : 'Skip'}</Button>
        </div>
      )}
    >
      <div key={key} onKeyDownCapture={held} className="min-h-0 overflow-y-auto px-5 pb-3">
        <When group={group} />
        <p className="mb-2 mt-3 text-ink">What was this for?</p>
        <div className="flex flex-wrap gap-2">
          {group.options.map(option => (
            <Button
              key={labelWords(option)}
              size="sm"
              aria-pressed={same(group.answered, option)}
              className={cx('h-auto! min-h-9 py-1.5 whitespace-normal! text-left pointer-coarse:min-h-11', same(group.answered, option) && 'border-accent!')}
              loading={busy === labelWords(option)}
              onClick={event => pick(event, option)}
            >
              {labelWords(option)}
            </Button>
          ))}
          <Button
            ref={otherButton}
            size="sm"
            variant="ghost"
            className="h-auto! min-h-9 border-rule! py-1.5 text-ink! pointer-coarse:min-h-11"
            aria-expanded={other}
            onClick={event => { if (event.detail < 2) setOther(!other) }}
          >
            {group.options.length ? 'Something else' : 'Choose a category'}
          </Button>
        </div>
        {other && <OtherCategory onPick={save} onClose={closeOther} />}
        {busy && !group.options.some(option => labelWords(option) === busy) && (
          <p role="status" className="mt-3 text-sm text-muted">Saving as {busy}</p>
        )}
        {failure?.key === key && <p role="alert" className="mt-3 text-sm text-negative">{failure.words}</p>}
        {status && <div className="mt-3">{status}</div>}
      </div>
    </CardShell>
  )
}
