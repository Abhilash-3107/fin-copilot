import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Trash2, Plus, Pencil } from 'lucide-react'
import dayjs from 'dayjs'
import { api } from '../lib/api.js'
import { formatDateRange } from '../lib/dates.js'
import { count } from '../lib/plural.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { useChangeMessage } from '../lib/undo.js'
import { useOnUndone } from '../lib/undone.js'
import Amount from './Amount.jsx'
import { Money } from './Balance.jsx'
import PeoplePicker from './PeoplePicker.jsx'
import TagInput from './TagInput.jsx'
import { Button, Card, IconButton, InlineError, Input, Pill, SearchInput, Select, Skeleton } from './ui'
import { cx } from './ui/cx.js'
import { couldnt } from '../lib/errors.js'
import { shortName } from '../lib/text.js'

const TXN_TYPES = ['split', 'reimbursement', 'refund', 'transfer', 'event']
const TYPE_HELP = 'Matters for payments you made. split / event / blank = shared cost, divided with you · transfer / refund = money you sent them, owed back in full · reimbursement = repaying something they covered, no effect. Money you received always counts as paid back.'

// Small inline searchbox that finds transactions not yet in this group and adds
// them on click. Scoped to the expanded group so "add transactions" stays where
// the group's members already live.
function AddTransactionSearch({ existingIds, onAdd }) {
  const toast = useToast()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState([])
  const [open, setOpen] = useState(false)
  const ref = useRef(null)

  useEffect(() => {
    function handler(e) {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  useEffect(() => {
    if (!query.trim()) { setResults([]); return }
    const t = setTimeout(async () => {
      try {
        const rows = await api.get(`/transactions?q=${encodeURIComponent(query.trim())}&limit=20`)
        setResults(rows.filter(r => !existingIds.has(r.id)))
        setOpen(true)
      } catch (e) {
        toast(couldnt('search', e), 'error')
      }
    }, 300)
    return () => clearTimeout(t)
  }, [query, existingIds, toast])

  return (
    <div ref={ref} className="relative border-t border-rule px-4 py-3">
      <SearchInput
        value={query}
        onChange={e => setQuery(e.target.value)}
        onFocus={() => query.trim() && setOpen(true)}
        onClear={() => { setQuery(''); setResults([]) }}
        aria-label="Add a transaction to this group"
        placeholder="Add a transaction to this group…"
        className="max-w-md"
      />
      {open && results.length > 0 && (
        <div className="absolute inset-x-4 z-dropdown mt-1 max-h-64 max-w-md overflow-auto rounded-control border border-border bg-surface shadow-popover">
          {results.map(r => (
            <button
              key={r.id}
              type="button"
              onClick={async () => { await onAdd(r.id, r.payee); setQuery(''); setResults([]); setOpen(false) }}
              className="flex w-full items-center gap-2 border-b border-rule px-3 py-2 text-left transition-colors duration-fast last:border-b-0 hover:bg-hover"
            >
              <span className="num whitespace-nowrap text-sm text-muted">{dayjs(r.txn_date).format('DD MMM YY')}</span>
              <span className="flex-1 truncate text-sm text-ink">{r.payee}</span>
              <Amount value={r.amount} debitCredit={r.debit_credit} className="shrink-0 text-sm" />
              <Plus size={14} aria-hidden="true" className="shrink-0 text-muted" />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function TypeSelect({ member, onChange }) {
  return (
    <Select
      disabled={member.locked}
      value={member.txn_type ?? ''}
      onChange={e => onChange({ txn_type: e.target.value })}
      aria-label={`Type for ${member.payee}`}
    >
      <option value="">-</option>
      {TXN_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
    </Select>
  )
}

function RemoveMemberButton({ member, onRemove }) {
  return <IconButton icon={Trash2} variant="danger" size="sm" label={`Remove ${member.payee} from group`} onClick={onRemove} disabled={member.locked} />
}

// What is still owed, as the header's second line. Balances with opposite signs
// belong to different people, so the two sides are totalled separately and never
// cancel against each other. Money owed to you reads as money in; a debt is
// something to settle, not a failure, so it is a warning, not the negative colour.
function OwedLine({ summary }) {
  const owedToYou = summary.owed_to_you ?? { count: 0 }
  const youOwe = summary.you_owe ?? { count: 0 }
  if (owedToYou.count === 0 && youOwe.count === 0) {
    // Nobody tagged means there is nothing to settle, which is not the same as settled.
    return summary.has_people ? <span className="text-positive">Settled</span> : null
  }
  const mixed = owedToYou.count > 0 && youOwe.count > 0
  return (
    <>
      {owedToYou.count > 0 && (
        <span className="text-positive">
          {owedToYou.name ?? `${owedToYou.count} people`} {owedToYou.count === 1 ? 'owes' : 'owe'} you <Money value={owedToYou.total} />
        </span>
      )}
      {mixed && <span className="text-muted"> · </span>}
      {youOwe.count > 0 && (
        <span className="text-warning">
          {mixed ? 'you' : 'You'} owe {youOwe.name ?? `${youOwe.count} people`} <Money value={youOwe.total} />
        </span>
      )}
    </>
  )
}

function SettleUp({ settleUp, hasPeople }) {
  const frame = 'rounded-b-panel border-t border-border bg-raised px-4 py-3'
  if (!settleUp?.length) {
    // Tagged people with every balance at zero is an answer worth showing;
    // only a group with nobody tagged has nothing to settle.
    if (!hasPeople) return null
    return (
      <div className={cx(frame, 'flex items-center gap-2')}>
        <h3 className="text-sm font-medium text-ink">Settle up</h3>
        <span className="text-sm text-positive">Everyone's settled up</span>
      </div>
    )
  }
  return (
    <div className={frame}>
      <h3 className="text-sm font-medium text-ink">Settle up</h3>
      <p className="mb-2 text-sm text-muted">This group's part of each person's balance. Their balance on People adds up every group.</p>
      <div role="list" aria-label="Settle up" className="flex flex-wrap gap-2">
        {settleUp.map(s => {
          const owesYou = s.net > 0
          return (
            <div key={s.person} role="listitem" className="flex items-center gap-2 rounded-control border border-border bg-surface px-2.5 py-1">
              <span className="text-sm text-ink">{s.name ?? s.person}</span>
              <span className={cx('num text-sm', owesYou ? 'text-positive' : 'text-warning')}>
                {owesYou ? 'owes you ' : 'you owe '}<Money value={Math.abs(s.net)} /> in this group
              </span>
            </div>
          )
        })}
      </div>
      <p className="mt-2 text-sm text-muted">
        Money a tagged person sent you counts in full. A payment you made is split evenly across them plus you (split, event or blank), counted in full (transfer, refund), or ignored (reimbursement: repaying something they covered).
      </p>
    </div>
  )
}

// The members of a group, one row each. Wide, a row is one line under a header of column
// names; narrower, the payee and the amount lead and the date, the tags and the type follow
// beneath. It is a list rather than a table because the people picker opens a menu below
// its row, and a table's scroll wrapper would clip it.
const MEMBER_GRID = 'grid grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-x-3 gap-y-2 lg:grid-cols-[5.5rem_minmax(0,1fr)_7rem_minmax(12rem,16rem)_12rem_auto]'

function Members({ members, people, onUpdate, onRemove, onCreatePerson }) {
  return (
    <div>
      <div aria-hidden="true" className={cx(MEMBER_GRID, 'hidden border-t border-border px-4 py-2 text-sm text-muted lg:grid')}>
        <span>Date</span><span>Payee</span><span className="text-right">Amount</span><span>People</span><span>Type</span><span className="w-7" />
      </div>
      <ul>
        {members.map(m => (
          <li key={m.transaction_id} className={cx(MEMBER_GRID, 'border-t border-rule px-4 py-3 text-sm')}>
            <span className="num col-span-3 row-start-2 text-sm text-muted lg:col-span-1 lg:col-start-1 lg:row-start-1 lg:pt-2 lg:text-sm">
              {dayjs(m.txn_date).format('DD MMM YY')}
            </span>
            <span className="col-start-1 row-start-1 truncate pt-2 text-ink lg:col-start-2">{m.payee}{m.locked && <Pill className="ml-2">Closed month</Pill>}</span>
            <span className="num col-start-2 row-start-1 whitespace-nowrap pt-2 text-right lg:col-start-3">
              <Amount value={m.amount} debitCredit={m.debit_credit} />
            </span>
            <span className="col-start-3 row-start-1 lg:col-start-6">
              <RemoveMemberButton member={m} onRemove={() => onRemove(m.transaction_id)} />
            </span>
            <div className="col-span-3 row-start-3 flex items-start gap-2 lg:contents">
              <div className="min-w-0 flex-1 lg:col-start-4 lg:row-start-1">
                <PeoplePicker
                  compact
                  selectedIds={m.people ?? []}
                  allPeople={people}
                  onChange={ids => onUpdate(m.transaction_id, { people: ids })}
                  onCreatePerson={onCreatePerson}
                />
              </div>
              <div className="w-44 shrink-0 lg:col-start-5 lg:row-start-1 lg:w-auto">
                <TypeSelect member={m} onChange={patch => onUpdate(m.transaction_id, patch)} />
              </div>
            </div>
          </li>
        ))}
      </ul>
      <details className="border-t border-rule px-4 py-3 text-sm text-muted">
        <summary className="cursor-pointer rounded-control text-ink">What the types mean</summary>
        <p className="mt-2 max-w-prose">{TYPE_HELP}</p>
      </details>
    </div>
  )
}

export default function GroupCard({ group, onDelete, onUpdate, defaultOpen = false }) {
  const toast = useToast()
  const say = useChangeMessage()
  const [expanded, setExpanded] = useState(defaultOpen)
  const [detail, setDetail] = useState(null)
  const [loading, setLoading] = useState(defaultOpen)
  const [people, setPeople] = useState([])
  const [loadError, setLoadError] = useState(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState({ name: '', note: '', labels: [] })
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  // Why the last change to a payment in this group was refused, shown on the card.
  const [actionError, setActionError] = useState('')

  // The open card's detail carries a fresh rollup from the server; the list's
  // copy (group.summary) only describes the group as it was when the page loaded.
  const summary = detail?.summary ?? group.summary ?? {}

  async function reload() {
    const [data, allPeople] = await Promise.all([
      api.get(`/groups/${group.id}`),
      api.get('/people'),
    ])
    setDetail(data)
    setPeople(allPeople)
    return data
  }

  // What an undo put back in this group, or took out of it.
  useOnUndone(() => { if (detail) reload().catch(() => {}) })

  async function createPerson(name) {
    try {
      const person = await api.post('/people', { name })
      setPeople(prev => [...prev, person])
      say(`Added ${shortName(person.name)} to People`, person.change_id, { onlyIfChanged: true })
      return person
    } catch (e) {
      toast(couldnt(`add ${name}`, e), 'error')
      return null
    }
  }

  async function open() {
    setLoading(true)
    setLoadError(null)
    try {
      await reload()
    } catch (e) {
      setLoadError(e)
    } finally {
      setLoading(false)
    }
  }

  // Arriving from a link (a person's balance names its groups) opens the card with its members.
  useEffect(() => {
    if (defaultOpen) open()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function toggle() {
    if (!expanded && !detail) open()
    setExpanded(o => !o)
  }

  function startEdit() {
    setDraft({ name: group.name, note: group.note ?? '', labels: labels })
    setSaveError('')
    setEditing(true)
  }

  async function saveEdit() {
    const name = draft.name.trim()
    if (!name || saving) return
    const note = draft.note.trim()
    if (name === group.name && note === (group.note ?? '') && draft.labels.join('\n') === labels.join('\n')) {
      setEditing(false)
      return
    }
    setSaving(true)
    setSaveError('')
    try {
      const updated = await api.patch(`/groups/${group.id}`, { name, note, labels: draft.labels })
      onUpdate?.(updated)
      setEditing(false)
      say(`Saved ${shortName(updated?.name ?? name)}`, updated?.change_id, { onlyIfChanged: true })
    } catch (e) {
      // Shown in the form beside the field that caused it, e.g. a name already taken.
      setSaveError(e.message)
    } finally {
      setSaving(false)
    }
  }

  // Enter saves and Escape cancels, from any field in the form; a label being
  // typed owns its own Enter (it adds the label), and a button owns its own
  // (Enter on Cancel must cancel, not save).
  function onEditKeyDown(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(false) }
    else if (e.key === 'Enter' && !e.defaultPrevented && !e.target.closest('button')) { e.preventDefault(); saveEdit() }
  }

  const memberName = txnId => shortName(detail?.members?.find(m => m.transaction_id === txnId)?.payee) || 'it'

  async function updateMember(txnId, patch) {
    setActionError('')
    try {
      const changed = await api.patch(`/groups/${group.id}/members/${txnId}`, patch)
      await reload()
      say(`Saved ${memberName(txnId)}`, changed?.change_id, { onlyIfChanged: true })
    } catch (e) {
      setActionError(couldnt('update it', e))
    }
  }

  async function removeMember(txnId) {
    setActionError('')
    const who = memberName(txnId)
    try {
      const removed = await api.delete(`/groups/${group.id}/members/${txnId}`)
      await reload()
      say(`Removed ${who} from the group`, removed?.change_id, { type: 'info', onlyIfChanged: true })
    } catch (e) {
      setActionError(couldnt('remove it from the group', e))
    }
  }

  async function addMember(txnId, payee) {
    setActionError('')
    try {
      const added = await api.post(`/groups/${group.id}/members`, { transaction_id: txnId })
      await reload()
      say(`Added ${shortName(payee) || 'it'} to the group`, added?.change_id)
    } catch (e) {
      setActionError(couldnt('add it to the group', e))
    }
  }

  const labels = Array.isArray(group.labels)
    ? group.labels
    : (group.labels ? group.labels.split(',').filter(Boolean) : [])

  const existingIds = new Set((detail?.members ?? []).map(m => m.transaction_id))
  const dateRange = formatDateRange(summary.first_date, summary.last_date)

  return (
    <Card padded={false} data-group-id={group.id}>
      {/* Header / collapsed summary */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
        <IconButton
          icon={expanded ? ChevronDown : ChevronRight}
          size="sm"
          onClick={toggle}
          aria-expanded={expanded}
          label={`${expanded ? 'Collapse' : 'Expand'} ${group.name}`}
        />
        {editing ? (
          <div className="min-w-0 flex-1 space-y-2" onKeyDown={onEditKeyDown}>
            <Input
              autoFocus
              aria-label="Group name"
              value={draft.name}
              onChange={e => { setDraft(d => ({ ...d, name: e.target.value })); setSaveError('') }}
            />
            <Input
              aria-label="Note"
              value={draft.note}
              onChange={e => setDraft(d => ({ ...d, note: e.target.value }))}
              placeholder="Add a note"
            />
            <TagInput
              tags={draft.labels}
              onChange={labels => setDraft(d => ({ ...d, labels }))}
              placeholder="Labels - type and press Enter"
            />
            {saveError && <p role="alert" className="text-sm text-negative">{saveError}</p>}
            <div className="flex gap-2">
              <Button size="sm" onClick={saveEdit} loading={saving} disabled={!draft.name.trim()}>
                {saving ? 'Saving…' : 'Save'}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
            </div>
          </div>
        ) : (
        <div className="min-w-0 flex-1 cursor-pointer" onClick={toggle}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-ink">{group.name}</span>
            {labels.map(l => <Pill key={l}>{l}</Pill>)}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-4 text-sm text-muted">
            {dateRange && <span>{dateRange}</span>}
            <span>{count(summary.member_count ?? 0, 'transaction')}</span>
            {group.note && <span className="max-w-60 truncate">{group.note}</span>}
          </div>
        </div>
        )}
        {/* Your share and what is still owed */}
        {summary.member_count > 0 && (
          <div className="shrink-0 text-right max-sm:order-last max-sm:w-full max-sm:pl-11 max-sm:text-left">
            <div className="num text-sm text-ink">
              <span className="text-sm text-muted">Your share</span>{' '}
              <span className="font-medium"><Money value={summary.your_share} /></span>
            </div>
            <div className="num text-sm"><OwedLine summary={summary} /></div>
          </div>
        )}
        {!editing && (
          <IconButton icon={Pencil} size="sm" label={`Edit ${group.name}`} onClick={startEdit} />
        )}
        <IconButton icon={Trash2} variant="danger" size="sm" label={`Delete group ${group.name}`} onClick={() => onDelete?.(group)} />
      </div>

      {/* Expanded body */}
      {expanded && (
        <div className="border-t border-border">
          {loading ? (
            <div className="px-4 py-3"><Skeleton label="Loading this group…" lines={2} /></div>
          ) : loadError ? (
            <InlineError what="this group" error={loadError} onRetry={open} className="m-3" />
          ) : (
            <>
              {detail?.members?.length ? (
                <Members
                  members={detail.members}
                  people={people}
                  onUpdate={updateMember}
                  onRemove={removeMember}
                  onCreatePerson={createPerson}
                />
              ) : (
                <p className="px-4 py-3 text-sm text-muted">No transactions yet. Search below to add some.</p>
              )}

              {actionError && <p role="alert" className="border-t border-rule px-4 py-3 text-sm text-negative">{actionError}</p>}
              <AddTransactionSearch existingIds={existingIds} onAdd={addMember} />
              <SettleUp
                settleUp={summary.settle_up}
                hasPeople={summary.has_people}
              />
            </>
          )}
        </div>
      )}
    </Card>
  )
}
