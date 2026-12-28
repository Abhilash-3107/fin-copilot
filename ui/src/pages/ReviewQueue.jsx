import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { checkPath, monthName, MONTH_PATTERN } from '../lib/months.js'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, ListChecks, Sparkles, Undo2 } from 'lucide-react'
import dayjs from 'dayjs'
import { api } from '../lib/api.js'
import { annotationSummary } from '../lib/annotationSummary.js'
import { useDevMode } from '../contexts/DevModeContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import Amount, { formatRupees } from '../components/Amount.jsx'
import SortCard from '../components/SortCard.jsx'
import QueuePanel from '../components/QueuePanel.jsx'
import Steps from '../components/Steps.jsx'
import BatchList from '../components/check/BatchList.jsx'
import CheckSide from '../components/check/CheckSide.jsx'
import { pickerTitle } from '../components/MonthPicker.jsx'
import { Button, Card, Checkbox, Dialog, Drawer, InlineError, Page, PageHeader, Select } from '../components/ui'
import { groupName, payeeName } from '../components/PayeeHeading.jsx'
import { resetCategoryPickerCache } from '../components/CategoryPicker.jsx'
import { labelOf } from '../lib/categoryOptions.js'
import { count, joinWords } from '../lib/plural.js'
import { isDialogOpen } from '../lib/useDialog.js'
import { TEACH_ME_KEYS } from '../lib/shortcuts.js'
import { couldnt } from '../lib/errors.js'
import { useMediaQuery } from '../lib/useMediaQuery.js'
import { undoChanges, undoWords, useChangeMessage } from '../lib/undo.js'
import { UNDONE_EVENT, useOnUndone } from '../lib/undone.js'
import { NOT_AGAIN } from '../lib/words.js'
import { checkGroups, isRealCategory, sameAnswer } from '../lib/checkGroups.js'
import { shortName } from '../lib/text.js'

// Module-level category cache
let _catCache = null

function PropagateDialog({ propagate, onApply, onDismiss, applying }) {
  const { label, items } = propagate
  const devMode = useDevMode()
  const [selected, setSelected] = useState(() => new Set(items.map(i => i.transaction_id)))
  const canApply = !applying && selected.size > 0

  function toggle(id) {
    setSelected(s => {
      const next = new Set(s)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  // Escape is "No thanks"; Enter applies to what is ticked.
  return (
    <Dialog
      open
      size="lg"
      title={`Apply "${label}" to similar transactions?`}
      onClose={onDismiss}
      onConfirm={() => { if (canApply) onApply([...selected]) }}
      footer={(
        <>
          <Button onClick={onDismiss}>No thanks</Button>
          <Button variant="primary" onClick={() => onApply([...selected])} disabled={!canApply}>
            {applying ? 'Applying…' : `Apply to ${count(selected.size, 'transaction')}`}
          </Button>
        </>
      )}
    >
      <p className="mb-3 text-sm text-muted">
        These look like the same payee and were categorised for you. Untick any that are different.
      </p>
      <div className="grid gap-3">
        {items.map(it => (
          <Checkbox
            key={it.transaction_id}
            checked={selected.has(it.transaction_id)}
            onChange={() => toggle(it.transaction_id)}
            label={(
              <span className="block min-w-0">
                <span className="block truncate text-ink">{it.payee}</span>
                <span className="text-sm text-muted">
                  {dayjs(it.txn_date).format('DD MMM')} · <Amount value={it.amount} debitCredit={it.debit_credit} /> · currently {it.category}
                  {devMode && it.similarity != null && ` · ${Math.round(it.similarity * 100)}% similar`}
                </span>
              </span>
            )}
          />
        ))}
      </div>
    </Dialog>
  )
}

// The amount ceiling a suggested policy starts with; editable in Settings > Rules.
const POLICY_DEFAULT_MAX = 500

// What the server says is waiting: payments with no real category, guesses to
// check, and payments the user set aside (of which set_aside_unsorted have no
// real category either).
const NO_COUNTS = { unsorted: 0, guesses: 0, set_aside: 0, set_aside_unsorted: 0, months: {} }

// What this visit did, under the finish when something is still set aside.
function statsLine(stats) {
  return [
    `${stats.confirmed} confirmed`,
    `${stats.edited} corrected`,
    stats.paired > 0 && `${stats.paired} paired`,
    stats.sorted > 0 && `${stats.sorted} categorised by hand`,
    `${stats.skipped} set aside`,
  ].filter(Boolean).join(' · ')
}
// More than this waiting when Check opens: by payee. Fewer: one at a time.
const ONE_AT_A_TIME_UP_TO = 5

const tagsOf = item => (Array.isArray(item.tags) ? item.tags : (item.tags ? item.tags.split(',').filter(Boolean) : []))
const sameLabel = (category, subcategory, item) => category === (item.category ?? '') && (subcategory || '') === (item.subcategory ?? '')
const ruleId = rule => `${rule.counterparty_key}|${rule.direction}`
// Keys of an id-keyed map, minus these ids (ids are numbers or strings; object keys are always strings).
function without(map, ids) {
  const drop = new Set(ids.map(String))
  return Object.fromEntries(Object.entries(map).filter(([id]) => !drop.has(id)))
}

// A key typed into a field is text, not a shortcut. The group checkbox is the
// one field that leaves the shortcuts live.
function isTyping(target) {
  const tag = target.tagName
  return (tag === 'INPUT' && target.type !== 'checkbox') || tag === 'SELECT' || tag === 'TEXTAREA' || target.isContentEditable
}

function sortedMessage(group, category, subcategory, alsoSorted) {
  const where = labelOf({ category, subcategory })
  const base = group.length > 1
    ? `Categorised as ${where}, and ${group.length - 1} more from ${shortName(groupName(group[0]))}`
    : `Categorised as ${where}`
  if (!alsoSorted) return base
  return `${base}. ${count(alsoSorted, 'similar transaction')} ${alsoSorted === 1 ? 'was' : 'were'} categorised too.`
}

// The refusal of something the person asked for stays until it is dismissed.
const STAY = { duration: 0 }

// The list row a transaction is on.
const groupKeyOf = (queue, id) => checkGroups(queue).find(g => g.items.some(it => it.transaction_id === id))?.key

function focusHeading() {
  const h1 = document.querySelector('h1')
  if (!h1) return
  h1.setAttribute('tabindex', '-1')
  h1.focus({ preventScroll: true })
}

// An undo can take a category, or its old name, back.
window.addEventListener(UNDONE_EVENT, () => { _catCache = null })

// Which month Check asks about, with how many wait in each. Nothing to choose, no control.
function MonthChoice({ month, waiting, disabled, focused, onPick }) {
  const months = [...new Set([...Object.keys(waiting), ...(month ? [month] : [])])].sort().reverse()
  if (!month && months.length < 2) return null
  const all = Object.values(waiting).reduce((t, n) => t + n, 0)
  return (
    <div className="w-52 max-w-full">
      <Select autoFocus={focused} value={month ?? ''} disabled={disabled} onChange={e => onPick(e.target.value || null)} aria-label="Month to check">
        <option value="">All months ({all})</option>
        {months.map(m => <option key={m} value={m}>{pickerTitle(m)} ({waiting[m] ?? 0})</option>)}
      </Select>
    </div>
  )
}

// One visit to Check is about one month, or all of them; another choice starts it afresh.
export default function ReviewQueue() {
  const [params] = useSearchParams()
  const { state } = useLocation()
  const asked = params.get('month')
  const month = asked && MONTH_PATTERN.test(asked) ? asked : null
  return <Check key={month ?? 'all'} month={month} picked={state?.picked === true} />
}

function Check({ month, picked }) {
  const toast = useToast()
  const say = useChangeMessage()
  const navigate = useNavigate()
  // A transfer question asked in another month, to open on (This month's way here).
  const [params, setParams] = useSearchParams()
  const pairMonth = params.get('pair')
  const inMonth = month ? `?month=${month}` : ''
  const monthPath = month ? `/month/${month}` : '/month'
  const { job, startAnnotation } = useAnnotationJob()
  // What is still waiting, first card first. Answered and skipped cards leave it.
  const [queue, setQueue] = useState([])
  const [loading, setLoading] = useState(true)
  // True once the server has confirmed the queue is empty; the done states are
  // only shown then, never from the local list alone.
  const [verified, setVerified] = useState(false)
  const [hasTransactions, setHasTransactions] = useState(true)
  // Set when loading the queue fails, so a failed load is never read as "done".
  const [loadError, setLoadError] = useState(null)
  const [retrying, setRetrying] = useState(false)
  const [sorting, setSorting] = useState(false)
  // True once an automatic sorting run has finished while this page was open:
  // payments still bare after it are beyond what it can do.
  const [sortRan, setSortRan] = useState(false)
  const [aiActive, setAiActive] = useState(false)
  const [tree, setTree] = useState(_catCache ?? [])
  // What the user has changed on a card, tagged with the card it belongs to. A
  // draft for another card is never read (see `form` below), so the card that
  // appears next starts from its own label in the same render, with no window
  // in which the last card's choice is on screen or answers a keypress.
  const [draft, setDraft] = useState(null) // {txnId, form?, applyToGroup?}
  const [saving, setSaving] = useState(false)
  // The keyboard can fire again before `saving` re-renders (a quick double
  // press of Enter), so the in-flight check reads a ref, not the state.
  const savingRef = useRef(false)
  function beginSave() {
    if (savingRef.current) return false
    savingRef.current = true
    setSaving(true)
    return true
  }
  function endSave() {
    savingRef.current = false
    setSaving(false)
  }
  // Per-card outcome keyed by transaction_id ('confirmed' | 'edited' | 'sorted'
  // | 'skipped'). Stats and progress are derived from this, so a payment answered
  // twice (after an undo) is counted once, in its latest bucket.
  const [outcomes, setOutcomes] = useState({})
  // The payments answered or set aside in this session, in order, each as it was shown and with
  // the answer it got: what Previous goes back to and what the queue panel lists beside the waiting ones.
  const [done, setDone] = useState([]) // [{item, outcome, label}]
  // The payment on screen when it is not the first one waiting (the user went back or ahead).
  const [viewId, setViewId] = useState(null)
  const [panelOpen, setPanelOpen] = useState(false)
  // By payee or one at a time: chosen when Check opens, and it stays.
  const [mode, setMode] = useState(null)
  // Which grouped answer is being saved: a group's key, or 'sure' for all the fairly sure ones.
  const [batchKey, setBatchKey] = useState(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  // Who each answered transaction was to, for saying which changed when an undo is refused.
  const namesRef = useRef(new Map())
  const sideBySide = useMediaQuery('(min-width: 1024px)')
  // The answers that can still be taken back, latest last. A ref, because the
  // toast's Undo button and the Z key must see the current stack, not the one
  // from the render they were made in.
  const undoRef = useRef([])
  // The changes the latest message of Check offers to undo.
  const saidRef = useRef([])
  // What the server said was waiting, last time it was asked.
  const servedRef = useRef(new Set())
  const [undoCount, setUndoCount] = useState(0)
  // Skipped payments whose change has not come back yet: Change answer waits for it.
  const [awaitingChange, setAwaitingChange] = useState(() => new Set())
  const devMode = useDevMode()
  const [propagate, setPropagate] = useState(null) // {annotationId, label, items}
  const [applying, setApplying] = useState(false)
  const [counts, setCounts] = useState(NO_COUNTS)
  const snoozedCount = counts.set_aside
  // Learned rules when the page opened, so This month can say how many
  // payees this session taught the app to categorise on its own.
  const baselineRules = useRef(null)
  // Policy suggestion: after the user labels a few small payments to people the
  // same way, offer to make it a standing policy.
  const [hasPolicy, setHasPolicy] = useState(true)
  const [personalLabels, setPersonalLabels] = useState({})
  const [policySuggestion, setPolicySuggestion] = useState(null)
  const [policyDismissed, setPolicyDismissed] = useState(false)
  const cardRef = useRef(null)
  const typeaheadRef = useRef(null)

  // Where the keyboard goes on the list once an answer has left it: the row now in the
  // answered one's place.
  // Right after a month was chosen it stays on the choice.
  const listFocusRef = useRef(picked ? null : 0)

  // Skips are written in order and the done check waits for them, so a card
  // skipped a moment ago never comes back from the server's list.
  const writesRef = useRef(Promise.resolve())

  // The payment on screen: the one the user went to, else the first one waiting. A payment
  // already answered shows its answer, and answering it again goes through undo.
  const viewed = viewId != null ? queue.find(it => it.transaction_id === viewId) : null
  const looking = viewId != null && !viewed ? done.find(d => d.item.transaction_id === viewId) ?? null : null
  const current = viewed ?? looking?.item ?? queue[0]
  const queueLengthRef = useRef(0)
  queueLengthRef.current = queue.length

  // Everything the page shows about the queue comes from the server: the list,
  // how many payments are set aside, and whether there is anything to sort at
  // all. `first` names payments to put at the front (the ones an undo brought back).
  // Resolves to null when the server answered, or to the error message when it
  // did not, so a caller never reports success over a list that did not reload.
  const refresh = useCallback(async ({ first } = {}) => {
    await writesRef.current
    try {
      const [data, nextCounts, anyTxn] = await Promise.all([
        api.get(`/annotations/review-queue${inMonth}`),
        api.get(`/annotations/review-queue/counts${inMonth}`),
        api.get('/transactions?limit=1'),
      ])
      const front = first ? new Set(first) : null
      servedRef.current = new Set(data.map(it => it.transaction_id))
      setQueue(front ? [...data.filter(it => front.has(it.transaction_id)), ...data.filter(it => !front.has(it.transaction_id))] : data)
      setCounts({ ...NO_COUNTS, ...nextCounts })
      setHasTransactions(!Array.isArray(anyTxn) || anyTxn.length > 0)
      setVerified(data.length === 0)
      setLoadError(null)
      if (data.length > 0) setMode(m => m ?? (data.length > ONE_AT_A_TIME_UP_TO ? 'batch' : 'one'))
      return null
    } catch (e) {
      // Never "done": the server was not asked successfully, so nothing is known.
      // With no card on screen the page itself says so, with Retry; a toast is for a failure behind a card that is still there.
      if (queueLengthRef.current > 0) toast(couldnt('load your transactions to check', e), 'error')
      setLoadError(e)
      return e
    }
  }, [toast, inMonth])

  useEffect(() => { refresh().finally(() => setLoading(false)) }, [refresh])

  // The months what is waiting comes from, and how many transactions they hold: with that,
  // "checked" can count what the app was already sure of. Read once, as the list opens.
  const [span, setSpan] = useState(null)
  const spanAsked = useRef(false)
  useEffect(() => {
    if (loading || spanAsked.current || !queue.length) return
    spanAsked.current = true
    const months = [...new Set(queue.map(it => it.txn_date.slice(0, 7)))].sort()
    Promise.all(months.map(month => api.get(`/transactions/summary?month=${month}`)))
      .then(all => {
        if (mountedRef.current && all.every(s => s?.count > 0)) setSpan({ months, total: all.reduce((t, s) => t + s.count, 0) })
      })
      .catch(() => { /* without it, the card counts this visit's answers */ })
  }, [loading, queue])

  // Opened on a transfer question: its card, once, out of the queue as loaded.
  useEffect(() => {
    if (!pairMonth || loading) return
    const asked = queue.find(it => it.txn_date.startsWith(pairMonth) && it.suggestions?.some(s => s.pair_with))
    if (asked) setViewId(asked.transaction_id)
    setParams({}, { replace: true })
  }, [pairMonth, loading]) // eslint-disable-line react-hooks/exhaustive-deps

  // Leaving Check is done with what its answers said.
  useEffect(() => () => toast.clear?.('check'), [toast])

  // What the card needs beside the queue itself. A failure here is said out
  // loud (with Retry) instead of leaving a card with no categories to pick from.
  const [sideFailures, setSideFailures] = useState([])
  const loadSide = useCallback(async () => {
    const failures = []
    const note = (what, error) => { failures.push({ what, error }) }
    await Promise.all([
      _catCache ? null : api.get('/categories').then(data => {
        _catCache = data
        setTree(data)
      }).catch(e => note('the categories', e)),

      // Fetch fresh each mount so a toggle on the Settings page takes effect.
      api.get('/config').then(cfg => {
        setAiActive(!!cfg.ai_active)
      }).catch(e => note('your settings', e)),

      api.get('/policies')
        .then(ps => setHasPolicy(Array.isArray(ps) && ps.some(p => p.enabled)))
        .catch(e => note('your rules for small payments', e)),

      // Only the "N payees" line on This month reads these; a failure just drops the line.
      api.get('/annotations/learned-rules')
        .then(rules => { if (Array.isArray(rules)) baselineRules.current = new Set(rules.map(ruleId)) })
        .catch(() => {}),
    ])
    setSideFailures(failures)
  }, [])
  useEffect(() => { loadSide() }, [loadSide])

  // An undo asked for elsewhere (a category just added, a policy, a message from another
  // screen) changes what this page holds. Its own undo reads the list itself.
  useOnUndone(() => {
    api.get('/categories').then(data => { _catCache = data; setTree(data) }).catch(() => {})
    api.get('/policies').then(ps => setHasPolicy(Array.isArray(ps) && ps.some(p => p.enabled))).catch(() => {})
    if (!savingRef.current) refresh()
  })

  // The counts (set aside, still waiting) follow the server after every answer
  // and skip, never a local tally that an answer to a skipped card could leave stale.
  const syncCounts = useCallback(() => {
    return api.get(`/annotations/review-queue/counts${inMonth}`)
      .then(r => setCounts({ ...NO_COUNTS, ...r }))
      .catch(() => {})
  }, [inMonth])

  // Out of cards locally: ask the server before saying so. Anything still
  // waiting there (new rows, a re-decided label, the next page of a long queue)
  // continues the session. A failed ask stops here instead of looping; Retry asks again.
  const outOfCards = queue.length === 0 && !looking
  useEffect(() => {
    if (loading) return
    if (!outOfCards) setVerified(false)
    else if (!verified && !loadError) refresh()
  }, [loading, outOfCards, verified, loadError, refresh])

  // A sorting run that finishes while this page is open (started here or on
  // another page) changes what is waiting: start again from the server's list.
  const jobRunning = job != null
  const jobWasRunning = useRef(false)
  useEffect(() => {
    if (jobRunning) { jobWasRunning.current = true; return }
    if (!jobWasRunning.current) return
    jobWasRunning.current = false
    setSortRan(true)
    refresh()
  }, [jobRunning, refresh])

  // Forget a draft whose card has left. A card that comes back (after an undo)
  // starts from its own label again, not from what was typed before it was answered.
  const currentId = current?.transaction_id
  useEffect(() => {
    setDraft(d => (d && d.txnId !== currentId ? null : d))
  }, [currentId])

  // A new card takes the keyboard: no chip or button keeps focus from the last
  // card, so Enter cannot activate something the user never chose.
  useEffect(() => {
    if (!loading && !isDialogOpen()) cardRef.current?.focus({ preventScroll: true })
  }, [loading, current?.transaction_id, propagate])

  const own = useMemo(() => (current
    ? { category: current.category ?? '', subcategory: current.subcategory ?? '', tags: tagsOf(current) }
    : { category: '', subcategory: '', tags: [] }), [current])
  const mine = draft?.txnId === currentId ? draft : null
  const form = mine?.form ?? own
  // One answer for every queued payment to the same payee: on for businesses,
  // off for people (a person is paid for different things).
  const applyToGroup = mine?.applyToGroup ?? current?.payee_kind !== 'person'
  const setForm = update => setDraft(d => {
    const base = d?.txnId === currentId ? d : { txnId: currentId }
    return { ...base, form: typeof update === 'function' ? update(base.form ?? own) : update }
  })
  const setApplyToGroup = update => setDraft(d => {
    const base = d?.txnId === currentId ? d : { txnId: currentId }
    return { ...base, applyToGroup: typeof update === 'function' ? update(base.applyToGroup ?? applyToGroup) : update }
  })
  // Confirm vouches for the machine's label, so it needs a real one. Anything
  // else (no guess, Uncategorized) must be answered by choosing a category.
  const needsPick = !isRealCategory(form.category)
  // pairWith: the payment on the other side of a transfer, when the pick is one of the card's pair suggestions.
  const chosen = needsPick ? null : { category: form.category, subcategory: form.subcategory || null, pairWith: form.pairWith ?? null }
  // Single source of truth for "has the user changed this card?", for the
  // keyboard and the button alike (a tags-only edit still counts).
  const isDirty = useMemo(() => {
    if (!current) return false
    return (
      !!form.pairWith ||
      form.category !== (current.category ?? '') ||
      form.subcategory !== (current.subcategory ?? '') ||
      JSON.stringify(form.tags) !== JSON.stringify(tagsOf(current))
    )
  }, [current, form])

  // By payee, with no card opened from the list.
  const listView = mode === 'batch' && viewId == null && queue.length > 0
  // The choices are open where the card cannot be answered with a yes, and once one is made.
  const picking = mine?.picking ?? (needsPick || isDirty || !!current?.suggestions?.some(s => s.pair_with))
  const setPicking = open => setDraft(d => ({ ...(d?.txnId === currentId ? d : { txnId: currentId }), picking: open }))
  // On the list the keyboard is on a row: the first as the list appears, after an answer the
  // one that moved up, and the title once no row is left.
  const busy = saving || batchKey != null
  useEffect(() => {
    if (loading || busy || isDialogOpen() || listFocusRef.current == null) return
    if (listView) {
      const rows = [...document.querySelectorAll('[data-check-row]')]
      const at = listFocusRef.current
      const target = typeof at === 'number'
        ? rows[Math.min(at, rows.length - 1)]
        : rows.find(row => row.dataset.checkRow === groupKeyOf(queue, at.id)) ?? rows[0]
      target?.querySelector('button')?.focus()
      if (rows.length) listFocusRef.current = null
    } else if (queue.length === 0 && verified) {
      focusHeading()
      listFocusRef.current = null
    }
  }, [loading, busy, listView, queue, verified, propagate])
  const rowsNow = () => [...document.querySelectorAll('[data-check-row]')]
  const noteRow = key => {
    const at = rowsNow().findIndex(row => row.dataset.checkRow === key)
    listFocusRef.current = Math.max(at, 0)
  }

  // "/" asks for the category filter, which may only exist once the choices are open.
  const focusFilter = useRef(false)
  useEffect(() => {
    if (!focusFilter.current || !picking) return
    focusFilter.current = false
    typeaheadRef.current?.focus()
  }, [picking])

  // One tally per resolved card: a card re-decided after an undo moves between
  // buckets instead of being counted twice.
  const stats = useMemo(() => {
    const s = { confirmed: 0, edited: 0, paired: 0, sorted: 0, skipped: 0 }
    for (const outcome of Object.values(outcomes)) s[outcome] += 1
    return s
  }, [outcomes])
  const handled = Object.keys(outcomes).length

  // 'edited' corrected a guess; 'sorted' answered a payment that had no real guess;
  // 'paired' is a transfer between the user's own accounts (pairAnswer).
  function answeredAs(item) {
    return isRealCategory(item.category) ? 'edited' : 'sorted'
  }

  function record(group, outcomeOf, label = null) {
    setOutcomes(o => ({ ...o, ...Object.fromEntries(group.map(it => [it.transaction_id, outcomeOf(it)])) }))
    const ids = new Set(group.map(it => it.transaction_id))
    for (const it of group) namesRef.current.set(it.transaction_id, payeeName(it))
    setDone(d => [...d.filter(x => !ids.has(x.item.transaction_id)), ...group.map(item => ({
      item, outcome: outcomeOf(item), label: label ?? { category: item.category, subcategory: item.subcategory || null },
    }))])
  }

  // After an answer given to a payment the user had gone to, the next one waiting after it is
  // shown; one answered at the front of the queue leaves the front to the next, as always.
  function moveOnFrom(answeredIds) {
    if (viewId == null) return
    // A card opened from the list goes back to the list.
    if (mode === 'batch') { setViewId(null); return }
    const at = queue.findIndex(it => it.transaction_id === viewId)
    const next = queue.slice(at + 1).find(it => !answeredIds.has(it.transaction_id))
    setViewId(next ? next.transaction_id : null)
  }

  function pushUndo(entry) {
    undoRef.current = [...undoRef.current, { at: Date.now(), ...entry }]
    setUndoCount(undoRef.current.length)
  }

  // An answer and the similar payments it was applied to are one step for Z.
  function stepOf(entry) {
    if (!entry) return []
    const stack = undoRef.current
    const answer = (entry.and && stack.find(e => e.changes.includes(entry.and))) || entry
    return stack.filter(e => e === answer || e === entry || (e.and && answer.changes.includes(e.and)))
  }

  // The toast that follows an answer: what happened, and a way to take back that and only
  // that, whatever has been answered since.
  function announce(message, res, { changes = [res?.change_id].filter(Boolean), type } = {}) {
    if (!mountedRef.current) return
    saidRef.current = changes
    const own = () => {
      const mine = undoRef.current.filter(e => e.changes.some(c => changes.includes(c)))
      return mine.length ? mine : [{ changes, ids: [] }]
    }
    say(message, changes, { key: 'check', type, onUndo: () => undoEntries(own, null) })
  }

  // After an answer, cards ahead follow the server: the answered group leaves,
  // and every machine label the server re-decided (same payee, near
  // neighbours) leaves when resolved or shows its new label otherwise, so a
  // later confirm vouches for what is actually stored. Returns how many
  // re-decided cards left (the answered group isn't counted).
  function settle(answered, reevaluated) {
    const done = new Set(answered.map(it => it.transaction_id))
    const byId = new Map((reevaluated ?? []).map(r => [r.transaction_id, r]))
    let left = 0
    const next = queue.flatMap(it => {
      if (done.has(it.transaction_id)) return []
      const r = byId.get(it.transaction_id)
      if (!r) return [it]
      if (r.resolved) { left += 1; return [] }
      const { transaction_id: _id, resolved: _resolved, ...label } = r
      return [{ ...it, ...label }]
    })
    setQueue(next)
    return left
  }

  // The current card plus the others waiting from the same payee that one answer may cover.
  // Opened from the list it is that row. One at a time, two different guesses are never
  // merged; a transaction with no guess goes with either.
  function groupFromHere() {
    if (mode === 'batch') return queue.filter(it => sameAnswer(it, current))
    return queue.filter(it => it.group_key === current.group_key && (
      !isRealCategory(it.category) || !isRealCategory(current.category) || sameAnswer(it, current)))
  }

  // Count the distinct people whose small payments the user labels the same
  // way; at three, offer a standing policy instead of asking again. One payee
  // answered for several payments is still one piece of evidence.
  function notePersonalLabel(items, category, subcategory) {
    if (hasPolicy || policyDismissed) return
    const payees = items
      .filter(it => it.payee_kind === 'person' && it.debit_credit === 'debit' && Math.abs(it.amount) <= POLICY_DEFAULT_MAX)
      .map(it => it.group_key)
    if (!payees.length) return
    const key = `${category}|${subcategory || ''}`
    const seen = new Set([...(personalLabels[key] ?? []), ...payees])
    setPersonalLabels(m => ({ ...m, [key]: [...seen] }))
    if (seen.size >= 3) {
      const draft = { max_amount: POLICY_DEFAULT_MAX, category, subcategory: subcategory || null }
      api.post('/policies/preview', draft).then(({ matches }) => setPolicySuggestion({ ...draft, matches }))
    }
  }

  async function createPolicy() {
    const { matches: _matches, ...draft } = policySuggestion
    try {
      const res = await api.post('/policies', draft)
      setHasPolicy(true)
      setPolicySuggestion(null)
      const reloadError = await refresh()
      if (reloadError) {
        toast(`Added the rule for small payments to people. ${couldnt('reload the list', reloadError)}`, 'error')
        return
      }
      const saved = res.resolved
        ? `Added the rule for small payments to people. It categorised ${count(res.resolved, 'waiting transaction')}.`
        : 'Added the rule for small payments to people. New ones will be categorised on their own.'
      say(res.reevaluation_failed ? `${saved} ${NOT_AGAIN}` : saved, res.change_id, {
        type: res.reevaluation_failed ? 'info' : 'success',
      })
    } catch (e) {
      toast(couldnt('save the rule', e), 'error', STAY)
    }
  }

  function skip() {
    if (!current || savingRef.current) return
    const item = current
    record([item], () => 'skipped')
    moveOnFrom(new Set([item.transaction_id]))
    setQueue(q => q.filter(it => it.transaction_id !== item.transaction_id))
    // Persist the snooze so the skip sticks across sessions (4.15), then take
    // the set-aside count from the server. The card has already left the list;
    // if the write fails it goes back.
    setAwaitingChange(a => new Set(a).add(item.transaction_id))
    const arrived = () => setAwaitingChange(a => { const n = new Set(a); n.delete(item.transaction_id); return n })
    writesRef.current = writesRef.current
      .then(() => api.post('/annotations/review-queue/skip', { transaction_id: item.transaction_id }))
      .then(res => {
        if (res?.change_id) pushUndo({ changes: [res.change_id], ids: [item.transaction_id] })
        arrived()
        announceLater([res?.change_id].filter(Boolean), payeeName(item))
      })
      .catch(e => {
        arrived()
        toast(couldnt('set that aside', e), 'error', STAY)
        setOutcomes(o => without(o, [item.transaction_id]))
        setDone(d => d.filter(x => x.item.transaction_id !== item.transaction_id))
        setQueue(q => [item, ...q])
      })
      .then(syncCounts)
  }

  function announceLater(changes, name) {
    announce(`Set ${shortName(name)} aside for later`, null, { changes, type: 'info' })
  }

  // A payee set aside from the list: each of its transactions, taken back by one Undo.
  function skipGroup(group) {
    if (!group || savingRef.current) return
    const items = group.items
    noteRow(group.key)
    record(items, () => 'skipped')
    const ids = items.map(it => it.transaction_id)
    setQueue(q => q.filter(it => !ids.includes(it.transaction_id)))
    writesRef.current = writesRef.current
      .then(async () => {
        const changes = []
        for (const id of ids) {
          const res = await api.post('/annotations/review-queue/skip', { transaction_id: id })
          if (res?.change_id) changes.push(res.change_id)
        }
        if (changes.length) pushUndo({ changes, ids })
        announceLater(changes, groupName(group.items[0]))
      })
      .catch(e => {
        toast(couldnt('set that aside', e), 'error', STAY)
        setOutcomes(o => without(o, ids))
        setDone(d => d.filter(x => !ids.includes(x.item.transaction_id)))
        return refresh()
      })
      .then(syncCounts)
  }

  // Take back the latest step: Z, and Undo last. A step is one answer, or an answer and the
  // similar payments it was applied to (undone last to first).
  async function undoLast() {
    await undoEntries(() => stepOf(undoRef.current.at(-1)), null)
  }

  // Take back these answers. The card (or cards) come back first, exactly as they were; the
  // progress tally forgets them. What could not be put back stays answered, and the message
  // says what stayed. They are done with either way. `pick` is read once every write in
  // flight has landed. `show` is the payment to show afterwards: the one being changed, or
  // null for the front of the queue.
  async function undoEntries(pick, show) {
    if (!beginSave()) return
    try {
      await writesRef.current
      const entries = pick()
      if (!entries.length) return
      const changes = entries.flatMap(e => e.changes)
      const ids = [...new Set(entries.flatMap(e => e.ids))]
      const outcome = await undoChanges(changes)
      const { message, type, stays } = undoWords(outcome)
      undoRef.current = undoRef.current.filter(e => !entries.includes(e))
      setUndoCount(undoRef.current.length)
      if (!outcome.undone.length) {
        // The message offering it has nothing left to offer, and what is on screen may be
        // behind the ledger.
        if (saidRef.current.some(c => changes.includes(c))) toast.clear?.('check')
        toast(message, 'error', STAY)
        await refresh()
        // Undone already, somewhere else: it is waiting again, so it is not answered.
        const waits = new Set(ids.filter(id => servedRef.current.has(id)))
        if (waits.size) {
          setOutcomes(o => without(o, [...waits]))
          setDone(d => d.filter(x => !waits.has(x.item.transaction_id)))
        }
        return
      }
      // A refused change's payments stay answered too. Where changes and payments match one
      // to one (set aside from the list) only those of a refused change; else the step's all.
      const refused = new Set(outcome.refused)
      const stayed = entries.flatMap(e => {
        if (e.changes.length === e.ids.length) return e.ids.filter((_, i) => refused.has(e.changes[i]))
        return e.changes.some(c => refused.has(c)) ? e.ids : []
      })
      const kept = new Set([...outcome.left.map(item => item.transaction_id), ...stayed])
      const back = ids.filter(id => !kept.has(id))
      const came = new Set(back)
      setOutcomes(o => without(o, back))
      setDone(d => d.filter(x => !came.has(x.item.transaction_id)))
      setViewId(show)
      setPropagate(null)
      // On the list the keyboard goes to the row of what came back.
      if (show == null) listFocusRef.current = { id: back[0] ?? ids[0] }
      const reloadError = await refresh({ first: back })
      const unread = reloadError ? ` ${couldnt('reload the list', reloadError)}` : ''
      if (stays) toast(`${message}${unread}`, type, STAY)
      else if (unread) toast(`Undone.${unread}`, 'error')
      else toast('Undone', 'info', { key: 'check' })
    } finally {
      endSave()
    }
  }

  // Change the answer of the payment on screen, which was answered earlier in this session.
  function changeAnswer() {
    const id = current.transaction_id
    return undoEntries(() => stepOf(undoRef.current.find(e => e.ids.includes(id))), id)
  }

  async function restoreSnoozed() {
    try {
      const { restored, change_id: change } = await api.post('/annotations/review-queue/unsnooze', {})
      // They are back in play, so they no longer count as skipped this session.
      setOutcomes(o => Object.fromEntries(Object.entries(o).filter(([, outcome]) => outcome !== 'skipped')))
      await refresh()
      say(`Brought back ${count(restored, 'transaction')}`, change, { type: 'info' })
    } catch (e) {
      toast(couldnt('bring them back', e), 'error', STAY)
    }
  }

  async function confirm() {
    if (!current || !isRealCategory(current.category) || !beginSave()) return
    try {
      await writesRef.current // a skip still being written is part of the order of events
      const group = applyToGroup ? groupFromHere() : [current]
      const label = { category: current.category, subcategory: current.subcategory || null }
      const res = group.length > 1
        // One answer for the whole group: the label on this card, as seen.
        ? await api.post('/annotations/bulk-label', { transaction_ids: group.map(it => it.transaction_id), label })
        : await api.post(`/annotations/${current.annotation_id}/confirm`, { category: current.category })
      record(group, () => 'confirmed', label)
      moveOnFrom(new Set(group.map(it => it.transaction_id)))
      if (res.change_id) pushUndo({ changes: [res.change_id], ids: group.map(it => it.transaction_id) })
      const alsoSorted = settle(group, res.reevaluated)
      announce(sortedMessage(group, label.category, label.subcategory, alsoSorted), res)
      notePersonalLabel(group, label.category, label.subcategory)
      syncCounts()
    } catch (e) {
      if (e.status === 409) {
        // The label changed under this card (new evidence settled it); show
        // the current queue instead of confirming something unseen.
        toast(`${e.message}. Here's the updated list.`, 'info', STAY)
        await refresh()
        return
      }
      toast(couldnt('save that answer', e), 'error', STAY)
    } finally {
      endSave()
    }
  }

  // Agree with many best guesses at once, each keeping its own label: one request, all or
  // none, and one Undo takes all of it back.
  async function confirmMany(items, key) {
    if (!beginSave()) return
    if (key === 'sure') listFocusRef.current = 0
    else noteRow(key)
    setBatchKey(key)
    try {
      await writesRef.current
      const res = await api.post('/annotations/confirm-guesses', {
        items: items.map(it => ({ transaction_id: it.transaction_id, category: it.category, subcategory: it.subcategory || null })),
      })
      record(items, () => 'confirmed')
      if (res.change_id) pushUndo({ changes: [res.change_id], ids: items.map(it => it.transaction_id) })
      settle(items, res.reevaluated)
      const again = res.reevaluated?.length ?? 0
      let message = `Confirmed ${count(items.length, 'transaction')}`
      if (again) message += `. ${again} other ${again === 1 ? 'transaction was' : 'transactions were'} decided again.`
      else if (res.reevaluation_failed) message += '. The others could not be looked at again.'
      announce(message, res)
      if (items.every(it => sameAnswer(it, items[0]))) notePersonalLabel(items, items[0].category, items[0].subcategory || null)
      syncCounts()
    } catch (e) {
      if (e.status === 409) {
        // A guess changed, or the month was closed: nothing was written.
        toast(e.message, 'info', STAY)
        await refresh()
        return
      }
      toast(couldnt('save those answers', e), 'error', STAY)
    } finally {
      setBatchKey(null)
      endSave()
    }
  }

  // The card's pick was a pair suggestion: pair this payment with the one on the
  // other side of the transfer. It answers for these two payments alone, and the
  // partner leaves the list too if it was waiting in it.
  async function pairAnswer() {
    if (!beginSave()) return
    try {
      await writesRef.current
      const partnerId = form.pairWith
      const res = await api.post('/transfers/pair', {
        transaction_id: current.transaction_id, with_transaction_id: partnerId,
      })
      record([current], () => 'paired', { text: `${res.transfer.text}. Paired, so neither counts as spending or income.` })
      moveOnFrom(new Set([current.transaction_id, partnerId]))
      if (res.change_id) pushUndo({ changes: [res.change_id], ids: [current.transaction_id, partnerId] })
      settle([current, { transaction_id: partnerId }], [])
      announce(`${res.transfer.text}. Paired, so neither counts as spending or income.`, res)
      syncCounts()
    } catch (e) {
      if (e.status === 409 || e.status === 404) {
        // One of the two changed since the card was shown: show what is waiting now.
        toast(`${e.message} Here's the updated list.`, 'info', STAY)
        await refresh()
        return
      }
      toast(couldnt('pair them', e), 'error', STAY)
    } finally {
      endSave()
    }
  }

  // `picked` answers with a category chosen this instant, before the card holds it.
  async function saveEdit(picked = null) {
    if (!picked && needsPick) { toast('Choose a category first', 'error'); return }
    if (!picked && form.pairWith) { await pairAnswer(); return }
    if (!beginSave()) return
    try {
      await writesRef.current
      const label = {
        category: picked?.category ?? form.category,
        subcategory: (picked ? picked.subcategory : form.subcategory) || null,
        tags: form.tags,
      }
      const group = applyToGroup ? groupFromHere() : [current]
      // The server decides how each payment is labelled: a plain manual label
      // where nothing has labelled it, a correction where a sorting run got
      // there first. So a bare card never trips over an annotation that
      // appeared since the list loaded.
      const res = await api.post('/annotations/bulk-label', { transaction_ids: group.map(it => it.transaction_id), label })
      record(group, answeredAs, label)
      moveOnFrom(new Set(group.map(it => it.transaction_id)))
      if (res.change_id) pushUndo({ changes: [res.change_id], ids: group.map(it => it.transaction_id) })
      const alsoSorted = settle(group, res.reevaluated)
      announce(sortedMessage(group, label.category, label.subcategory, alsoSorted), res)
      notePersonalLabel(group, label.category, label.subcategory)
      syncCounts()
      // One correction can fix many: offer the same label for similar
      // machine-annotated transactions (best-effort; never blocks the save).
      // A payment with no annotation has no neighbours to compare with; its
      // payee group already covers that need.
      if (!current.annotation_id) return
      try {
        const similar = await api.get(`/annotations/${current.annotation_id}/similar`)
        const fixable = similar.filter(s => s.differs)
        if (fixable.length > 0) {
          setPropagate({
            answerChange: res.change_id ?? null,
            annotationId: current.annotation_id,
            label: labelOf({ category: label.category, subcategory: label.subcategory }),
            items: fixable,
          })
        }
      } catch { /* similar lookup is optional */ }
    } catch (e) {
      toast(couldnt('save that answer', e), 'error', STAY)
    } finally {
      endSave()
    }
  }

  // Choose a category for the current card: a suggestion, or a typed pick. The
  // keyboard is handed back to the card so Enter answers it.
  function choose({ category, subcategory, pair_with: pairWith = null }, event) {
    if (!current) return
    const ownLabel = sameLabel(category, subcategory, current) && !pairWith
    setForm(f => ({ ...f, category, subcategory: subcategory || '', tags: ownLabel ? tagsOf(current) : [], pairWith }))
    if (event?.detail > 0 && !isDialogOpen()) cardRef.current?.focus({ preventScroll: true })
  }

  // Create a category (parentId null) or subcategory, add it to the shared
  // trees, and choose it for the current card. Returns the node, or null on failure.
  async function handleCreateCategory(parentId, name) {
    try {
      const created = parentId
        ? await api.post('/categories/subcategories', { parent_id: parentId, name })
        : await api.post('/categories', { name })
      const next = [...(_catCache ?? tree), created]
      _catCache = next
      resetCategoryPickerCache()
      setTree(next)
      const parentName = parentId ? next.find(c => c.id === parentId)?.name : created.name
      choose({ category: parentName, subcategory: parentId ? created.name : '' })
      say(`Added the category "${shortName(created.name)}"`, created.change_id, { onlyIfChanged: true })
      return created
    } catch (e) {
      toast(couldnt(`add "${name}"`, e), 'error', STAY)
      return null
    }
  }

  // Every payment of the session in the order the user goes through them: the ones already
  // answered or set aside, then the ones still waiting. Previous and Next walk this list.
  const timeline = useMemo(() => {
    const waiting = new Set(queue.map(it => it.transaction_id))
    return [
      ...done
        .filter(d => !waiting.has(d.item.transaction_id))
        .map(d => ({ item: d.item, state: d.outcome === 'skipped' ? 'skipped' : 'done', label: d.label })),
      ...queue.map(item => ({ item, state: 'waiting' })),
    ]
  }, [done, queue])
  const position = current ? timeline.findIndex(e => e.item.transaction_id === current.transaction_id) : -1

  // Go to the payment `step` places from this one without answering. Past the last one answered
  // with nothing waiting, ahead is the finish, which is the front of an empty queue.
  function go(step) {
    if (position < 0 || savingRef.current) return
    const target = timeline[position + step]
    if (target) setViewId(target.item.transaction_id)
    else if (step > 0 && queue.length === 0) setViewId(null)
  }
  const canGoBack = position > 0
  const canGoAhead = position >= 0 && (position < timeline.length - 1 || (queue.length === 0 && looking != null))

  // Keyboard shortcuts. The handler closes over queue/form state, so instead
  // of a hand-maintained dep list (which has silently gone stale in this file
  // before) keep the latest action in a ref and bind the listener exactly once.
  const keyActionRef = useRef(null)
  keyActionRef.current = e => {
    // Letters typed into the category filter or any other field are text.
    if (isTyping(e.target)) return
    // "/" is the one key some layouts type with Shift; every other shortcut is a bare key.
    if (e.ctrlKey || e.metaKey || e.altKey || (e.shiftKey && e.key !== '/')) return
    // A held key must not skip, sort or undo a card a repeat at a time.
    if (e.repeat) return
    // Enter on a focused button or link is that control's own activation: the
    // browser clicks it, so the shortcut must not also act (AUDIT B13).
    if (e.key === TEACH_ME_KEYS.confirm && e.target.closest?.('button, a')) return
    const key = e.key.toLowerCase()
    if (key === TEACH_ME_KEYS.undo) { undoLast(); return }
    if (!current) return
    // On the list, S sets aside the payee whose row holds the keyboard; Enter is Yes, which
    // is where the keyboard is put.
    if (listView) {
      const row = e.target.closest?.('[data-check-row]')
      if (row && key === TEACH_ME_KEYS.skip) skipGroup(checkGroups(queue).find(g => g.key === row.dataset.checkRow))
      return
    }
    if (key === TEACH_ME_KEYS.previous) { go(-1); return }
    if (key === TEACH_ME_KEYS.next) { go(1); return }
    // A payment already answered is looked at, not answered again: Change answer is its button.
    if (looking) return
    if (key === TEACH_ME_KEYS.skip) skip()
    else if (key === TEACH_ME_KEYS.group) setApplyToGroup(v => !v)
    else if (e.key === TEACH_ME_KEYS.another) {
      e.preventDefault()
      if (picking) typeaheadRef.current?.focus()
      else { focusFilter.current = true; setPicking(true) }
    }
    else if (TEACH_ME_KEYS.choose.includes(e.key)) {
      const suggestion = current.suggestions?.[TEACH_ME_KEYS.choose.indexOf(e.key)]
      if (suggestion && !savingRef.current) choose(suggestion)
    } else if (e.key === TEACH_ME_KEYS.confirm) {
      // With no real category on the card there is nothing to confirm or save.
      if (needsPick) return
      isDirty ? saveEdit() : confirm()
    }
  }
  useEffect(() => {
    const handler = e => keyActionRef.current?.(e)
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  // The last answer is given: back to the month, which says so and offers Undo. Something
  // set aside, or a question still open here, keeps the finish on this page.
  const answeredCount = handled - stats.skipped
  // Whether an answer given here is one the app will know again: only a payee with a key of
  // its own is remembered, so nothing is promised before such a payee has been answered.
  const remembers = done.some(d => d.item.counterparty_key && d.outcome !== 'skipped' && d.outcome !== 'paired')
  const finished = verified && queue.length === 0 && !looking && !loadError && answeredCount > 0
    && counts.set_aside === 0 && !propagate && !policySuggestion && !saving
  useEffect(() => {
    if (!finished) return undefined
    let stale = false
    const before = baselineRules.current
    // How many payees this session taught the app to categorise on its own: the learned
    // rules there are now that there were not when the page opened.
    const learned = before
      ? api.get('/annotations/learned-rules')
        .then(rules => (Array.isArray(rules) ? rules.filter(r => !before.has(ruleId(r))).length : 0))
        .catch(() => 0)
      : Promise.resolve(0)
    learned.then(newRules => {
      const tokens = stepOf(undoRef.current.at(-1)).flatMap(e => e.changes)
      if (!stale) navigate(monthPath, { state: { checked: { count: answeredCount, tokens, newRules, remembered: remembers, month } } })
    })
    return () => { stale = true }
  }, [finished, answeredCount, remembers, navigate, month, monthPath])

  // Payments no sorting run has touched yet (a statement added since, or a run
  // that failed): they are in the queue and can be sorted by hand, or the
  // automatic pass can take a first look at them. The queue reloads when the
  // run ends, whoever started it (the job effect above).
  async function sortAutomatically() {
    setSorting(true)
    try {
      const result = await startAnnotation({})
      const summary = annotationSummary(result, devMode)
      toast(summary.message, summary.type)
      setSortRan(true)
    } catch (e) {
      toast(couldnt('categorise', e), 'error', STAY)
    } finally {
      setSorting(false)
    }
  }

  async function applyPropagation(transactionIds) {
    setApplying(true)
    try {
      const res = await api.post(`/annotations/${propagate.annotationId}/apply-to-similar`, {
        transaction_ids: transactionIds,
      })
      // Z undoes the answer and these together: one step, not two. Its own message takes
      // back only these.
      if (res.change_id) pushUndo({ changes: [res.change_id], ids: [...transactionIds], and: propagate.answerChange })
      announce(`Fixed ${count(res.applied, 'similar transaction')}`, res)
      // Applied rows are now human-labeled - drop any still ahead in the queue.
      const appliedSet = new Set(transactionIds)
      setQueue(q => q.filter(it => !appliedSet.has(it.transaction_id)))
    } catch (e) {
      toast(couldnt('apply', e), 'error', STAY)
    } finally {
      setApplying(false)
      setPropagate(null)
    }
  }

  // Another month: once what was set aside a moment ago is written, or it would be asked again.
  async function pickMonth(next) {
    await writesRef.current
    navigate(checkPath(next), { state: { picked: true } })
  }
  const monthChoice = (
    <MonthChoice month={month} waiting={counts.months} disabled={busy} focused={picked} onPick={pickMonth} />
  )
  const elsewhere = Object.values(counts.months).reduce((t, n) => t + n, 0)

  if (loading) {
    return (
      <Page>
        <PageHeader title="Check" />
        <p role="status" className="py-10 text-center text-muted">Getting your transactions…</p>
      </Page>
    )
  }

  const propagateDialog = propagate && (
    <PropagateDialog
      propagate={propagate}
      onApply={applyPropagation}
      onDismiss={() => setPropagate(null)}
      applying={applying}
    />
  )

  if (outOfCards && loadError) {
    return (
      <Page>
        <PageHeader title="Check" />
        <InlineError
          what="your transactions to check"
          error={loadError}
          className="max-w-3xl"
          retrying={retrying}
          onRetry={async () => {
            setRetrying(true)
            await refresh()
            setRetrying(false)
          }}
        />
      </Page>
    )
  }

  const policyCard = policySuggestion && (
    <Card className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
      <p className="min-w-48 flex-1 text-ink">
        Categorise small payments (up to {formatRupees(POLICY_DEFAULT_MAX, { decimals: 0 })}) to people who aren't in your People list as{' '}
        <span className="font-medium">
          {policySuggestion.subcategory ? `${policySuggestion.category} › ${policySuggestion.subcategory}` : policySuggestion.category}
        </span>{' '}
        on their own?
        {policySuggestion.matches > 0 && (
          <span className="text-muted">
            {' '}It would categorise {count(policySuggestion.matches, 'waiting transaction')} now.
          </span>
        )}
      </p>
      <div className="flex items-center gap-2">
        <Button onClick={createPolicy}>Yes, always</Button>
        <Button variant="ghost" onClick={() => { setPolicySuggestion(null); setPolicyDismissed(true) }}>Not now</Button>
      </div>
    </Card>
  )

  if (outOfCards && (!verified || finished)) {
    return (
      <Page>
        {propagateDialog}
        <PageHeader title="Check" />
        <p role="status" className="py-10 text-center text-muted">Checking for anything left…</p>
      </Page>
    )
  }

  if (outOfCards) {
    const many = snoozedCount !== 1
    return (
      <Page>
        {propagateDialog}
        <PageHeader title="Check" />
        {policyCard}
        <Card className="flex flex-col items-center gap-3 px-6 py-10 text-center">
          {!hasTransactions ? (
            <>
              <h2 className="text-base font-medium text-ink">Nothing to check yet</h2>
              <p className="max-w-sm text-muted">Once you add a statement, anything we are unsure about shows up here.</p>
              <Button variant="primary" as={Link} to="/add">Add a statement</Button>
            </>
          ) : snoozedCount > 0 ? (
            <>
              <h2 className="text-base font-medium text-ink">
                {count(snoozedCount, 'transaction')} {many ? 'are' : 'is'} set aside for later
              </h2>
              <p className="text-muted">
                {counts.set_aside_unsorted === snoozedCount
                  ? `${many ? 'They still have' : 'It still has'} no category.`
                  : counts.set_aside_unsorted === 0
                    ? `${many ? 'They are' : 'It is'} still unchecked.`
                    : `${counts.set_aside_unsorted} still with no category, the rest unchecked.`}
              </p>
              <Button variant="ghost" onClick={restoreSnoozed}>
                {month ? 'Bring back everything set aside' : `Check ${many ? 'them' : 'it'} now`}
              </Button>
            </>
          ) : (
            <h2 className="text-base font-medium text-ink">Nothing to check{month ? ` in ${monthName(month)}` : ''}</h2>
          )}
          {handled > 0 && <p className="text-sm text-muted">{statsLine(stats)}</p>}
          <div className="mt-2 flex flex-wrap items-center justify-center gap-3">
            {hasTransactions && (
              <Button variant="primary" as={Link} to={monthPath}>Back to {month ? monthName(month) : 'This month'}</Button>
            )}
            {month && elsewhere > 0 && <Button as={Link} to="/check">Check the other months</Button>}
            {undoCount > 0 && (
              <Button icon={Undo2} onClick={undoLast} disabled={saving}>Undo</Button>
            )}
            {done.length > 0 && (
              <Button variant="ghost" onClick={() => setViewId(done.at(-1).item.transaction_id)}>
                Look back at your answers
              </Button>
            )}
          </div>
        </Card>
      </Page>
    )
  }

  const total = handled + queue.length
  const groupSize = looking ? 0 : groupFromHere().length
  const answerIndex = looking ? undoRef.current.findIndex(e => e.ids.includes(current.transaction_id)) : -1
  const answerEntry = answerIndex >= 0 ? undoRef.current[answerIndex] : null
  const changePending = !!looking && !answerEntry && awaitingChange.has(current.transaction_id)
  const answered = looking && {
    text: looking.outcome === 'skipped'
      ? 'You set this aside for later.'
      : looking.outcome === 'paired'
        ? looking.label.text
        : `You ${looking.outcome === 'confirmed' ? 'confirmed' : 'categorised this as'} ${labelOf(looking.label)}.`,
  }
  const jumpTo = id => { setViewId(id); setPanelOpen(false) }
  const queuePanel = <QueuePanel entries={timeline} currentId={current.transaction_id} onJump={jumpTo} />
  const unannotatedLeft = queue.filter(it => !it.annotation_id).length
  // The server's count of everything waiting; the list it sent may be shorter.
  const waiting = counts.unsorted + counts.guesses
  const toCheck = Math.max(waiting, queue.length)
  const bare = queue.filter(it => !isRealCategory(it.category)).length
  const groups = listView ? checkGroups(queue) : []
  // The row the keyboard is bound for has to be on the list, however far down it is.
  const revealed = listView && listFocusRef.current?.id != null ? groupKeyOf(queue, listFocusRef.current.id) : null
  // Counted over the months in question when their size is known and everything waiting is
  // in them; else over this visit's answers.
  const sure = span && waiting <= queue.length ? span.total - waiting - counts.set_aside : null
  const checkedSoFar = sure != null && sure >= 0
    ? { done: sure, of: span.total, words: 'checked or sure', in: joinWords(span.months.map(monthName)) }
    : { done: answeredCount, of: total }
  // The run can only help when a model is there to ask, and not after one has
  // already left these payments bare.
  const canSort = aiActive && !sortRan

  return (
    <Page>
      {propagateDialog}
      <PageHeader
        title={queue.length > 0 ? `${count(toCheck, 'transaction')} to check` : 'Check'}
        documentTitle="Check"
        actions={(
          <>
            {!listView && <Button variant="ghost" icon={ListChecks} onClick={() => { toast.clear?.(); setPanelOpen(true) }}>Queue</Button>}
            {monthChoice}
            <Button as={Link} to={monthPath}>Finish later</Button>
          </>
        )}
      />
      <Steps
        at={2}
        notes={[
          'Done',
          bare > 0 ? `${bare} without a guess` : 'Done',
          mode === 'batch' ? `${count(new Set(queue.map(it => it.group_key)).size, 'payee')} left` : `${queue.length} left`,
        ]}
      />
      <div className="mt-6 max-nav:mt-3">
        {sideFailures.length > 0 && (
          <div className="mb-4">
            <InlineError
              what={joinWords(sideFailures.map(f => f.what))}
              error={sideFailures[0].error}
              onRetry={loadSide}
            />
          </div>
        )}
        {/* On the list the rows themselves say which have none; there it is only for the run. */}
        {unannotatedLeft > 0 && (!listView || canSort || job != null || sorting) && (
          <Card className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
            <p className="min-w-48 flex-1 text-ink">
              {job != null || sorting
                ? 'Categorising is running. What it settles leaves this list.'
                : `Categorising has not run on ${unannotatedLeft} ${unannotatedLeft === 1 ? 'transaction' : 'transactions'} yet. Choose ${unannotatedLeft === 1 ? 'a category' : 'their categories'}${canSort ? `, or categorise ${unannotatedLeft === 1 ? 'it' : 'them'} now.` : '.'}`}
            </p>
            {canSort && job == null && !sorting && (
              <Button icon={Sparkles} onClick={sortAutomatically}>Categorise</Button>
            )}
          </Card>
        )}
        {policyCard}
        {waiting > queue.length && (
          <p className="mb-3 text-sm text-muted">Showing the first {queue.length} of {waiting} waiting.</p>
        )}

        {!listView && mode === 'batch' && (
          <Button variant="ghost" icon={ArrowLeft} className="-ml-4 mb-2" onClick={() => setViewId(null)}>Back to the list</Button>
        )}
        <div className="grid items-start gap-4 @min-[56rem]:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
          {listView ? (
            <>
              <BatchList groups={groups} reveal={revealed} saving={batchKey} onConfirm={confirmMany} onOpen={g => { noteRow(g.key); setViewId(g.items[0].transaction_id) }} />
              <Card as="aside" aria-label="How far along">
                <p className="text-muted">Checked</p>
                <p className="text-[2rem] font-medium leading-tight tracking-[-0.02em] text-ink">{checkedSoFar.done} of {checkedSoFar.of}</p>
                {checkedSoFar.words && <p className="text-sm text-muted">{checkedSoFar.words}, in {checkedSoFar.in}</p>}
                <div
                  role="progressbar"
                  aria-label="Check progress"
                  aria-valuemin={0}
                  aria-valuemax={checkedSoFar.of}
                  aria-valuenow={checkedSoFar.done}
                  className="mt-4 h-2 overflow-hidden rounded-full bg-active"
                >
                  <div className="h-full bg-accent transition-[width]" style={{ width: `${checkedSoFar.of ? (checkedSoFar.done / checkedSoFar.of) * 100 : 0}%` }} />
                </div>
                <p className="mt-4 text-muted">
                  You can stop at any time.
                  {remembers && ' Payees you answer here are remembered, so next month there will be fewer.'}
                </p>
                {undoCount > 0 && (
                  <Button variant="ghost" icon={Undo2} className="-ml-4 mt-2" onClick={undoLast} disabled={saving}>Undo last</Button>
                )}
              </Card>
            </>
          ) : (
            <>
              <SortCard
                item={current}
                form={form}
                setForm={setForm}
                tree={tree}
                chosen={chosen}
                needsPick={needsPick}
                dirty={isDirty}
                picking={picking}
                onPicking={setPicking}
                onReset={() => setDraft(null)}
                saving={saving}
                canUndo={undoCount > 0}
                devMode={devMode}
                groupSize={groupSize}
                applyToGroup={applyToGroup}
                onApplyToGroup={setApplyToGroup}
                onChoose={choose}
                onCreateCategory={handleCreateCategory}
                onConfirm={() => (isDirty ? saveEdit() : confirm())}
                onAnswer={saveEdit}
                onSkip={skip}
                onUndo={undoLast}
                cardRef={cardRef}
                typeaheadRef={typeaheadRef}
                position={{ index: position, total: timeline.length }}
                progress={{ done: handled, total }}
                onPrevious={canGoBack ? () => go(-1) : null}
                onNext={canGoAhead ? () => go(1) : null}
                answered={answered || null}
                canChange={!!answerEntry}
                changePending={changePending}
                reopens={answerEntry && looking.outcome !== 'paired' ? answerEntry.ids.length - 1 : 0}
                onChangeAnswer={changeAnswer}
              />
              {sideBySide && <CheckSide month={current.txn_date.slice(0, 7)} version={undoCount} />}
            </>
          )}
        </div>
      </div>
      <Drawer open={panelOpen} title={`Queue · ${waiting}`} onClose={() => setPanelOpen(false)}>
        {queuePanel}
      </Drawer>
    </Page>
  )
}
