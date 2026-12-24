import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Plus, Trash2, Pencil } from 'lucide-react'
import dayjs from 'dayjs'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { useChangeMessage } from '../lib/undo.js'
import { useOnUndone } from '../lib/undone.js'
import CategoryPicker from './CategoryPicker.jsx'
import TagInput from './TagInput.jsx'
import { sourceLabel } from '../lib/sources.js'
import { useDevMode } from '../contexts/DevModeContext.jsx'
import Amount from './Amount.jsx'
import ReasoningPanel from './ReasoningPanel.jsx'
import { Button, Drawer, Field, Input, InlineError, Pill, IconButton } from './ui'
import { couldnt } from '../lib/errors.js'
import { noteLabel } from './PayeeHeading.jsx'
import { WAITING_WORDS, categoryText } from './CategoryPill.jsx'
import { capCharacters, shortName, renamedWords } from '../lib/text.js'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import { closedMessage, monthOf } from '../lib/months.js'
import { labelOf } from '../lib/categoryOptions.js'

// Same limits as the API, counted in characters the same way.
const MAX_NAME = 80
const MAX_NOTE = 500

// ─── GroupsSection ────────────────────────────────────────────────────────────

function GroupsSection({ txnId, locked = false }) {
  const toast = useToast()
  const say = useChangeMessage()
  // An undo can put the transaction back in a group, or take it out: ask again.
  const [undone, setUndone] = useState(0)
  useOnUndone(() => setUndone(n => n + 1))
  const [groups, setGroups] = useState([])
  const [loading, setLoading] = useState(true)
  const [open, setOpen] = useState(true)
  const [search, setSearch] = useState('')
  const [suggestions, setSuggestions] = useState([])
  const [showSuggestions, setShowSuggestions] = useState(false)
  const searchRef = useRef(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    api.get(`/groups/for-transaction/${txnId}`).then(data => {
      if (!cancelled) { setGroups(data); setLoading(false) }
    }).catch(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [txnId, undone])

  async function searchGroups(q) {
    setSearch(q)
    if (!q.trim()) { setSuggestions([]); return }
    try {
      const data = await api.get(`/groups?q=${encodeURIComponent(q)}`)
      const existing = new Set(groups.map(g => g.id))
      setSuggestions(data.filter(g => !existing.has(g.id)))
      setShowSuggestions(true)
    } catch (_) {}
  }

  async function addToGroup(group) {
    try {
      const added = await api.post(`/groups/${group.id}/members`, { transaction_id: txnId })
      setGroups(prev => [...prev, group])
      say(`Added to "${shortName(group.name)}"`, added?.change_id)
    } catch (e) {
      toast(couldnt('add it to the group', e), 'error')
    }
    setSearch('')
    setSuggestions([])
    setShowSuggestions(false)
  }

  async function createAndAdd(name) {
    try {
      const group = await api.post('/groups', { name })
      const added = await api.post(`/groups/${group.id}/members`, { transaction_id: txnId })
      setGroups(prev => [...prev, group])
      say(`Created and added to "${shortName(group.name)}"`, [group.change_id, added?.change_id])
    } catch (e) {
      toast(couldnt('create the group', e), 'error')
    }
    setSearch('')
    setSuggestions([])
    setShowSuggestions(false)
  }

  async function removeFromGroup(groupId, groupName) {
    try {
      const removed = await api.delete(`/groups/${groupId}/members/${txnId}`)
      setGroups(prev => prev.filter(g => g.id !== groupId))
      say(`Removed from "${shortName(groupName)}"`, removed?.change_id, { type: 'info' })
    } catch (e) {
      toast(couldnt('remove it from the group', e), 'error')
    }
  }

  const showCreate = search.trim() && !suggestions.some(g => g.name.toLowerCase() === search.toLowerCase())

  return (
    <div className="mt-1 border-t border-border pt-3">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        className="mb-2 flex w-full items-center gap-2 rounded-control text-sm font-medium text-ink pointer-coarse:min-h-11"
      >
        {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
        Groups
        {groups.length > 0 && <Pill>{groups.length}</Pill>}
      </button>

      {open && (
        <div className="flex flex-col gap-2">
          {loading ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : groups.length > 0 ? (
            groups.map(g => (
              <div key={g.id} className="flex items-center justify-between rounded-control border border-border bg-surface py-1 pl-3 pr-1">
                <span className="text-sm text-ink">{g.name}</span>
                <IconButton
                  size="sm"
                  variant="danger"
                  icon={Trash2}
                  label={`Remove from ${g.name}`}
                  disabled={locked}
                  onClick={() => removeFromGroup(g.id, g.name)}
                />
              </div>
            ))
          ) : null}

          {/* Add to group input */}
          <div className="relative" ref={searchRef}>
            <div className="relative">
              <Plus size={14} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
              <Input
                value={search}
                onChange={e => searchGroups(e.target.value)}
                onFocus={() => search && setShowSuggestions(true)}
                placeholder="Add to group…"
                aria-label="Add to group"
                disabled={locked}
                className="pl-9"
              />
            </div>
            {showSuggestions && (suggestions.length > 0 || showCreate) && (
              <div className="absolute left-0 right-0 top-full z-dropdown mt-1 overflow-hidden rounded-panel border border-border bg-surface shadow-popover">
                {suggestions.slice(0, 6).map(g => (
                  <button
                    key={g.id}
                    type="button"
                    onMouseDown={() => addToGroup(g)}
                    className="w-full px-3 py-2 text-left text-sm text-ink hover:bg-hover"
                  >
                    {g.name}
                  </button>
                ))}
                {showCreate && (
                  <button
                    type="button"
                    onMouseDown={() => createAndAdd(search.trim())}
                    className="w-full border-t border-border px-3 py-2 text-left text-sm font-medium text-ink hover:bg-hover"
                  >
                    + Create group "{search.trim()}"
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ─── RenameForm ───────────────────────────────────────────────────────────────

// Give the payee a name for every payment to it, or this one payment a name of
// its own. A name is only a label: the printed line, category and learned
// rules are untouched. Clearing a name falls back to the next one down
// (payment, payee, merchant, the payee as printed).
function RenameForm({ txn, onRenamed, onCancel }) {
  const toast = useToast()
  const say = useChangeMessage()
  const canRenamePayee = Boolean(txn.counterparty_key)
  const [scope, setScope] = useState(canRenamePayee && !txn.display_name ? 'payee' : 'payment')
  // What the field starts with: the payment's current name, or for the payee
  // the name every payment to it goes by (not this payment's own).
  const prefill = s => (s === 'payee' ? txn.payee_all : txn.payee) ?? ''
  const [name, setName] = useState(prefill(scope))
  const [saving, setSaving] = useState(false)
  // A payee name never clears a payment's own name, so say when this one keeps its.
  const keepsOwnName = scope === 'payee' && Boolean(txn.display_name)
  const hasName = scope === 'payee' ? Boolean(txn.payee_name) : Boolean(txn.display_name)

  function pick(next) {
    if (name === prefill(scope)) setName(prefill(next))
    setScope(next)
  }

  async function save(value, to = scope) {
    setSaving(true)
    try {
      const path = to === 'payee' ? 'payee-name' : 'name'
      const updated = await api.put(`/transactions/${txn.id}/${path}`, { name: value })
      onRenamed(updated, to)
      const was = shortName(txn.payee || txn.raw_description)
      say(value ? renamedWords(txn.payee || txn.raw_description, value.trim()) : `Name cleared for ${was}`, updated.change_id, { onlyIfChanged: true })
    } catch (e) {
      toast(couldnt('rename', e), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="mt-3 flex flex-col gap-3 rounded-control border border-border bg-raised p-3"
      onSubmit={e => { e.preventDefault(); if (name.trim()) save(name.trim()) }}
    >
      <Field label="Name">
        <Input
          autoFocus
          value={name}
          onChange={e => setName(capCharacters(e.target.value, MAX_NAME))}
        />
      </Field>
      <div className="flex flex-col gap-1.5 text-sm text-ink">
        {canRenamePayee && (
          <label className="flex items-center gap-2 pointer-coarse:min-h-11">
            <input type="radio" name="rename-scope" checked={scope === 'payee'} onChange={() => pick('payee')} className="accent-accent" />
            Every transaction with {txn.payee_all}
          </label>
        )}
        <label className="flex items-center gap-2 pointer-coarse:min-h-11">
          <input type="radio" name="rename-scope" checked={scope === 'payment'} onChange={() => pick('payment')} className="accent-accent" />
          Just this transaction
        </label>
      </div>
      {keepsOwnName && (
        <p className="flex flex-wrap items-center gap-2 text-sm text-muted">
          <span>This transaction keeps its own name, {txn.display_name}</span>
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => save(null, 'payment')}>
            Clear name
          </Button>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={saving || !name.trim()}>
          Save name
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        {hasName && (
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => save(null)} className="ml-auto">
            {keepsOwnName ? 'Clear payee name' : 'Clear name'}
          </Button>
        )}
      </div>
    </form>
  )
}

// ─── NoteForm ─────────────────────────────────────────────────────────────────

// A note of the user's own on this one payment. It starts from the note the row
// shows (the UPI note when nothing of theirs is there yet), replaces it, and a
// save with the field emptied clears it so the UPI note shows again. Like a
// name it is a label: the printed line, category and learned rules are untouched.
function NoteForm({ txn, onNoted, onCancel }) {
  const toast = useToast()
  const say = useChangeMessage()
  const [note, setNote] = useState(txn.note ?? '')
  const [saving, setSaving] = useState(false)

  async function save(value) {
    const text = value.trim()
    // Nothing to change: the text is what the row shows already, or there is no
    // note of the user's to clear.
    if (text === (txn.note ?? '') || (!text && !txn.note_is_yours)) { onCancel(); return }
    setSaving(true)
    try {
      const updated = await api.put(`/transactions/${txn.id}/note`, { note: text || null })
      onNoted(updated)
      say(`Note ${text ? 'saved' : 'cleared'} for ${shortName(txn.payee || txn.raw_description)}`, updated.change_id, { onlyIfChanged: true })
    } catch (e) {
      toast(couldnt('save the note', e), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="mt-3 flex flex-col gap-3 rounded-control border border-border bg-raised p-3"
      onSubmit={e => { e.preventDefault(); save(note) }}
    >
      <Field label="Your note">
        <Input
          autoFocus
          value={note}
          onChange={e => setNote(capCharacters(e.target.value, MAX_NOTE))}
        />
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={saving}>
          Save note
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        {txn.note_is_yours && (
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => save('')} className="ml-auto">
            Clear note
          </Button>
        )}
      </div>
    </form>
  )
}

// ─── Confidence bar ───────────────────────────────────────────────────────────

function ConfidenceBar({ confidence }) {
  const pct = Math.round((confidence ?? 0) * 100)
  const color = confidence >= 0.85 ? 'bg-positive' : confidence >= 0.6 ? 'bg-warning' : 'bg-negative'
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-active">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${pct}%` }} />
      </div>
      <span className="num text-sm text-muted">{pct}%</span>
    </div>
  )
}

// ─── GuessNotice ──────────────────────────────────────────────────────────────

// Reasons that only say it is a guess, which the line above them already says.
const SAYS_NOTHING = new Set(['A weak guess', 'Best match for this kind of transaction', 'Current label', 'Imported label'])

// A guess says it is one, and why when there is something to say. The reason is the one
// Check shows; a guess Check does not list (set aside, or beyond its first page) has none.
function GuessNotice({ txnId, annotation }) {
  const [reason, setReason] = useState(null)
  useEffect(() => {
    let current = true
    api.get('/annotations/review-queue').then(items => {
      const offered = items?.find(item => item.transaction_id === txnId)?.suggestions
        ?.find(s => s.category === annotation.category && (s.subcategory ?? null) === (annotation.subcategory ?? null))
      const words = offered?.why ?? (offered && !SAYS_NOTHING.has(offered.reason) ? offered.reason : null)
      if (current) setReason(words)
    }).catch(() => {})
    return () => { current = false }
  }, [txnId, annotation.category, annotation.subcategory])
  return (
    <div className="rounded-control bg-raised px-3 py-2 text-sm">
      <p className="font-medium text-accent">Best guess, not confirmed yet</p>
      {reason && <p className="mt-0.5 break-words text-ink">{reason}</p>}
    </div>
  )
}

// ─── AnnotationPanel ──────────────────────────────────────────────────────────

// `loadError` means the payment's own record could not be read, so whether it
// already has an annotation is unknown: the form is replaced by the error and
// saving waits for a successful Retry.
export default function AnnotationPanel(props) {
  // Everything the panel holds belongs to one payment: a half-typed name or note,
  // the loaded groups, the scroll position. Keying on the id starts it fresh when
  // another payment opens (the palette can jump to one while a form is open), so
  // text typed for one payment can never be saved onto another.
  return <PaymentPanel key={props.txn?.id} {...props} />
}

function PaymentPanel({ txn, annotation, onClose, onSaved, onRenamed, onNoted, onUnpair, onConfirm, loadError = null, onRetryLoad }) {
  const toast = useToast()
  const say = useChangeMessage()
  const devMode = useDevMode()
  // A closed month keeps its figures: the category, tags and groups wait for a reopen. The
  // name and the note are words, and still change.
  const month = monthOf(txn.txn_date)
  const locked = useMonthStates().isClosed(month)
  const [renaming, setRenaming] = useState(false)
  const [noting, setNoting] = useState(false)
  const renameButton = useRef(null)
  const noteButton = useRef(null)
  const pairedRef = useRef(null)
  const [unpairing, setUnpairing] = useState(false)
  const openForm = renaming ? 'rename' : noting ? 'note' : null
  const lastForm = useRef(null)

  // A form takes its button's place while open; when the last one closes, focus
  // goes back to that form's button so a keyboard user is not left at the top
  // of the page. Switching straight from one form to the other leaves focus
  // where the newly opened form put it.
  useEffect(() => {
    if (!openForm && lastForm.current) {
      (lastForm.current === 'rename' ? renameButton : noteButton).current?.focus()
    }
    lastForm.current = openForm
  }, [openForm])
  const [form, setForm] = useState({ category: '', subcategory: '', tags: [] })
  const [saving, setSaving] = useState(false)

  // The form follows the label when the label's own values change. The same label read
  // again (after a note's undo, say) leaves what is not saved yet alone. Another
  // transaction is a new panel (see AnnotationPanel).
  const labelled = annotation === undefined // still loading; wait for the real value
    ? null
    : JSON.stringify([annotation?.category ?? '', annotation?.subcategory ?? '', String(annotation?.tags ?? '')])
  useEffect(() => {
    if (!txn || labelled == null) return
    setForm({
      category:    annotation?.category    ?? '',
      subcategory: annotation?.subcategory ?? '',
      tags: annotation?.tags
        ? (Array.isArray(annotation.tags) ? annotation.tags : annotation.tags.split(',').filter(Boolean))
        : [],
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [labelled])

  async function handleSave() {
    if (!form.category) {
      toast('Category is required', 'error')
      return
    }
    setSaving(true)
    try {
      const payload = {
        category:    form.category,
        subcategory: form.subcategory || null,
        tags:        form.tags,
      }
      let saved
      if (annotation?.id) {
        saved = await api.patch(`/annotations/${annotation.id}`, payload)
      } else {
        saved = await api.post('/annotations', {
          ...payload,
          transaction_id: txn.id,
          confidence: 1.0,
          source: 'manual',
        })
      }
      say(`Categorised ${shortName(txn.payee || txn.raw_description)} as ${labelOf(payload)}`, saved.change_id)
      onSaved?.(txn.id, saved)
      onClose?.()
    } catch (e) {
      toast(couldnt('save', e, month), 'error')
    } finally {
      setSaving(false)
    }
  }

  async function handleUnpair() {
    setUnpairing(true)
    try {
      await onUnpair(txn)
    } finally {
      setUnpairing(false)
      // The line this button sat on is gone: keep the keyboard in the panel.
      pairedRef.current?.focus()
    }
  }

  async function handleConfirm() {
    setSaving(true)
    try {
      await onConfirm(txn, annotation)
    } finally {
      setSaving(false)
    }
  }

  if (!txn) return null

  const guess = Boolean(
    onConfirm && txn.guess && annotation?.id && annotation.category && annotation.category !== 'Uncategorized'
    && !txn.waiting_on_pair && !loadError,
  )
  const savedTags = annotation?.tags
    ? (Array.isArray(annotation.tags) ? annotation.tags : annotation.tags.split(',').filter(Boolean))
    : []
  // Once something is changed the answer is the form's, saved as any other.
  const unchanged = guess && form.category === annotation.category
    && (form.subcategory || '') === (annotation.subcategory || '') && form.tags.join(',') === savedTags.join(',')

  // A guess held back is not an answer: no source or confidence of its own beside it.
  const src = txn?.waiting_on_pair ? 'pending' : annotation?.source

  // Escape, the Close button and the backdrop all arrive here. The first Escape in an
  // open Rename or Note form cancels that form, and in any other text field only leaves
  // the field, so a half-typed edit is not thrown away; the next one closes the panel.
  function dismiss() {
    const at = document.activeElement
    if (at instanceof HTMLElement && at.closest('dialog')) {
      if (openForm && at.closest('form')) {
        setRenaming(false)
        setNoting(false)
        return
      }
      if (at.matches('input:not([type="checkbox"]):not([type="radio"]), textarea, select')) {
        at.blur()
        return
      }
    }
    onClose?.()
  }

  const title = loadError ? "Couldn't load this transaction" : annotation ? 'Edit this transaction' : 'Categorise this transaction'

  return (
    <Drawer
      open
      title={title}
      onClose={dismiss}
      footer={(
        <>
          <Button onClick={onClose}>{loadError ? 'Close' : 'Cancel'}</Button>
          {!loadError && (
            <Button variant="primary" onClick={unchanged ? handleConfirm : handleSave} loading={saving} disabled={locked}>
              {saving ? 'Saving…' : unchanged ? "Yes, that's right" : annotation ? 'Update' : 'Save'}
            </Button>
          )}
        </>
      )}
    >
      {/* Transaction summary */}
      <div className="-mx-5 border-y border-border bg-surface px-5 py-4">
        <div className="mb-2 flex items-start justify-between gap-4">
          <span className="text-sm text-muted">{dayjs(txn.txn_date).format('DD MMM YYYY')}</span>
          <Amount value={txn.amount} debitCredit={txn.debit_credit === 'credit' ? 'credit' : undefined} className="text-2xl font-medium" />
        </div>
        <div className="flex items-center justify-between gap-3">
          <h3 className="min-w-0 break-words text-base font-medium text-ink">{txn.payee || txn.raw_description}</h3>
          {!renaming && (
            <Button
              ref={renameButton}
              size="sm"
              variant="ghost"
              icon={Pencil}
              onClick={() => { setNoting(false); setRenaming(true) }}
            >
              Rename
            </Button>
          )}
        </div>
        {renaming && (
          <RenameForm
            txn={txn}
            onRenamed={(updated, scope) => { setRenaming(false); onRenamed?.(updated, scope) }}
            onCancel={() => setRenaming(false)}
          />
        )}
        {noting ? (
          <NoteForm
            txn={txn}
            onNoted={updated => { setNoting(false); onNoted?.(updated) }}
            onCancel={() => setNoting(false)}
          />
        ) : (
          <div className="mt-2 flex items-start gap-3">
            {txn.note && (
              <div className="min-w-0 flex-1 break-words rounded-control bg-raised px-3 py-1.5 text-sm text-ink">
                <span className="mr-1.5 whitespace-nowrap text-muted">{noteLabel(txn)}</span>{txn.note}
              </div>
            )}
            <Button
              ref={noteButton}
              size="sm"
              variant="ghost"
              icon={Pencil}
              onClick={() => { setRenaming(false); setNoting(true) }}
              className={txn.note ? 'shrink-0' : '-ml-2.5'}
            >
              {txn.note ? 'Edit note' : 'Add a note'}
            </Button>
          </div>
        )}
        {/* Focus parks here after Unpair, which removes the line above it. */}
        <div ref={pairedRef} tabIndex={-1} className="outline-none">
          {txn.transfer && (
            <div className="mt-3 flex items-start gap-3 rounded-control border border-border bg-raised px-3 py-2">
              <p className="min-w-0 flex-1 break-words text-sm text-ink">
                <span className="font-medium">{txn.transfer.text}.</span>{' '}
                Paired with the transaction on {dayjs(txn.transfer.txn_date).format('D MMM')} in {txn.transfer.account_label}.
                Not counted as spending or income.
                {locked && <span id="unpair-locked" className="mt-1 block text-muted">{closedMessage(month)}</span>}
              </p>
              <Button size="sm" variant="ghost" onClick={handleUnpair} disabled={unpairing || !onUnpair || locked} aria-describedby={locked ? 'unpair-locked' : undefined}>
                Unpair
              </Button>
            </div>
          )}
        </div>
        {txn.waiting_on_pair && annotation && (
          <p className="mt-3 break-words rounded-control border border-warning bg-raised px-3 py-2 text-sm text-ink">
            <span className="font-medium text-warning">{WAITING_WORDS}.</span>{' '}
            The guess was {categoryText(annotation)}. It is in Check, where you can pair it with the other transaction,
            or pick a category here.
          </p>
        )}
        {(txn.account_label || txn.channel || txn.running_balance != null) && (
          <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
            {txn.account_label && (
              <>
                <dt className="text-muted">Account</dt>
                <dd className="break-words text-right text-ink">{txn.account_label}</dd>
              </>
            )}
            {txn.channel && (
              <>
                <dt className="text-muted">Paid by</dt>
                <dd className="text-right text-ink">{txn.channel}</dd>
              </>
            )}
            {txn.running_balance != null && (
              <>
                <dt className="text-muted">Balance after this</dt>
                <dd className="text-right text-ink"><Amount value={txn.running_balance} tone="neutral" /></dd>
              </>
            )}
          </dl>
        )}
        <p className="mt-3 text-sm font-medium text-muted">As printed on the statement</p>
        <p className="mt-1 break-words text-sm leading-relaxed text-muted">{txn.raw_description}</p>
        {/* The stage that labelled it and how sure it was are internals: dev mode only. A payment still
            to sort says so for everyone. */}
        {annotation && (devMode || src === 'pending') && (
          <div className="mt-3 flex items-center gap-2">
            <Pill>{sourceLabel(src)}</Pill>
            {/* Manual annotations are human truth, and a pair is a fact: a
                confidence next to either reads as a contradiction. */}
            {devMode && src !== 'manual' && src !== 'pair' && !txn.waiting_on_pair && (
              <div className="flex-1">
                <ConfidenceBar confidence={annotation.confidence} />
              </div>
            )}
          </div>
        )}
      </div>

      {/* Dev mode: collapsible reasoning trace (backend only sends it when DEV_MODE is on) */}
      {annotation?.reasoning && <div className="-mx-5"><ReasoningPanel reasoning={annotation.reasoning} /></div>}

      {/* Form */}
      <div className="flex flex-col gap-4 pt-4">
        {loadError ? (
          <InlineError what="this transaction's details" error={loadError} onRetry={onRetryLoad} />
        ) : (
          <>
            {locked && <p className="text-sm text-muted" data-closed-note>{closedMessage(month)}</p>}
            {guess && <GuessNotice txnId={txn.id} annotation={annotation} />}
            {/* A disabled fieldset disables everything inside it: the category, the tags and the groups. */}
            <fieldset disabled={locked} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
              <CategoryPicker
                category={form.category}
                subcategory={form.subcategory}
                onChange={vals => setForm(f => ({ ...f, ...vals }))}
              />

              <div className="grid gap-1.5">
                <span className="text-sm font-medium text-ink">Tags</span>
                <TagInput tags={form.tags} onChange={tags => setForm(f => ({ ...f, tags }))} aria-label="Tags" />
              </div>

            </fieldset>
            {/* Outside the locked fieldset: the groups stay readable, only adding and removing are off. */}
            <GroupsSection txnId={txn.id} locked={locked} />
          </>
        )}
      </div>
    </Drawer>
  )
}
