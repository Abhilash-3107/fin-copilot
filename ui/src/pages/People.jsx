import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, NavLink, useNavigate } from 'react-router-dom'
import { ChevronRight, Plus, Trash2 } from 'lucide-react'
import { api } from '../lib/api.js'
import { count } from '../lib/plural.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { txnFilterPath } from '../lib/txnLink.js'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import Balance from '../components/Balance.jsx'
import Amount from '../components/Amount.jsx'
import Groups from './Groups.jsx'
import {
  Button, DataTable, Dialog, EmptyState, Field, IconButton, InlineError, Input, Page, PageHeader, SearchInput, Select, Skeleton,
} from '../components/ui'
import { useLoad } from '../lib/useLoad.js'
import { couldnt } from '../lib/errors.js'

// Curated relationship choices. Family ones (dad/mom/…) make this person's
// transfers land in Transfers › Family instead of the generic Peer Transfer;
// "self" (the user's own other accounts) makes them Self Transfers. The
// mapping lives server-side (people.relationship_category).
const RELATIONSHIPS = [
  'self', 'dad', 'mom', 'sister', 'brother', 'wife', 'husband',
  'son', 'daughter', 'family', 'friend', 'roommate', 'landlord', 'colleague', 'other',
]
const RELATIONSHIP_LABELS = { self: 'You (your other account)' }

// People and its Groups view are one page: links with routes, so the view is in the address.
function ViewSwitch() {
  const link = ({ isActive }) => `rounded-control px-3 py-1.5 text-sm ${isActive ? 'bg-active font-medium text-ink' : 'text-muted hover:bg-raised hover:text-ink'}`
  return (
    <nav aria-label="People views" className="mb-4 flex gap-1">
      <NavLink to="/people" end className={link}>People</NavLink>
      <NavLink to="/people/groups" className={link}>Groups</NavLink>
    </nav>
  )
}

// The page chrome is rendered once, so switching views keeps focus on the link that was
// pressed; only the body below it changes. A view reports the subtitle it knows (a count).
export default function People({ view = 'people' }) {
  const [subtitle, setSubtitle] = useState(null)
  const groups = view === 'groups'
  return (
    <Page>
      <PageHeader title="People" documentTitle={groups ? 'Groups' : 'People'} subtitle={subtitle} />
      <ViewSwitch />
      {groups ? <Groups onSubtitle={setSubtitle} /> : <PeopleList onSubtitle={setSubtitle} />}
    </Page>
  )
}

// One person: the balance, the groups it is made of, and the all-time totals.
function PersonView({ person, onClose, onPayments }) {
  if (!person) return null
  const stats = person.stats ?? {}
  const parts = person.balance_by_group ?? []
  return (
    <Dialog open title={person.name} onClose={onClose} size="lg">
      <div className="space-y-4">
        <p className="text-lg"><Balance name={person.name} balance={person.balance} /></p>
        {parts.length > 0 && (
          <section aria-label="What the balance is made of">
            <h3 className="mb-1 text-sm font-medium text-ink">Made up of</h3>
            <ul className="divide-y divide-rule rounded-control border border-border">
              {parts.map(g => (
                <li key={g.group_id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                  <Link to={`/people/groups?group=${encodeURIComponent(g.group_id)}`} onClick={onClose} className="rounded-control text-ink underline underline-offset-4">
                    {g.group_name}
                  </Link>
                  <Balance name={person.name} balance={g.net} short className="text-xs" />
                </li>
              ))}
            </ul>
          </section>
        )}
        {person.tag_only ? (
          <p className="text-sm text-muted">This name is only a tag on group payments. Add them as a person to match their payments in your statements.</p>
        ) : (
          <p className="text-sm text-muted">
            Sent <Amount value={stats.sent ?? 0} decimals={0} /> and received <Amount value={stats.received ?? 0} decimals={0} /> across{' '}
            {count(stats.matched ?? 0, 'payment')} in your statements, all time. Context only: the balance counts just the payments you put in groups.
          </p>
        )}
        {!person.tag_only && (stats.matched ?? 0) > 0 && (
          <Button onClick={() => onPayments(person)}>View {count(stats.matched, 'payment')} in the ledger</Button>
        )}
      </div>
    </Dialog>
  )
}

function PeopleList({ onSubtitle }) {
  const toast = useToast()
  const navigate = useNavigate()
  const [search, setSearch] = useState('')
  const [newName, setNewName] = useState('')
  const [newUpi, setNewUpi] = useState('')
  const [newRel, setNewRel] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [openPerson, setOpenPerson] = useState(null)
  const [editingId, setEditingId] = useState(null)
  const [editValue, setEditValue] = useState('')
  const editRef = useRef(null)

  // The list follows the search box; an answer to an older keystroke is dropped.
  const { data, error, reload, setData } = useLoad(useCallback(
    () => api.get(`/people${search ? `?q=${encodeURIComponent(search)}` : ''}`), [search],
  ))
  const people = data ?? []
  const person = people.find(p => p.id === openPerson) ?? null
  const total = data?.length
  useEffect(() => {
    onSubtitle?.(total == null ? null : count(total, 'person', 'people'))
  }, [total, onSubtitle])
  const setPeople = update => setData(prev => update(prev ?? []))

  async function create(e) {
    e.preventDefault()
    if (!newName.trim()) return
    setCreating(true)
    setCreateError('')
    try {
      await api.post('/people', { name: newName.trim(), upi: newUpi.trim() || null, relationship: newRel || null })
      setNewName('')
      setNewUpi('')
      setNewRel('')
      setAddOpen(false)
      reload()
      toast('Person added', 'success')
    } catch (e) {
      // Shown in the dialog beside the fields that caused it, e.g. a duplicate.
      setCreateError(e.message)
    } finally {
      setCreating(false)
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return
    try {
      await api.delete(`/people/${deleteTarget.id}`)
      // Their name stays on the group payments they were tagged on, so the list is asked again.
      reload()
      toast(`Deleted "${deleteTarget.name}"`, 'info')
      setDeleteTarget(null)
    } catch (e) {
      toast(couldnt('delete', e), 'error')
    }
  }

  function handleSearch(q) {
    setSearch(q)
  }

  function startEdit(p) {
    setEditingId(p.id)
    setEditValue(p.upi ?? '')
    setTimeout(() => editRef.current?.focus(), 0)
  }

  async function commitEdit(p) {
    const val = editValue.trim() || null
    if (val === (p.upi ?? null)) { setEditingId(null); return }
    try {
      const updated = await api.patch(`/people/${p.id}`, { upi: val })
      setPeople(ps => ps.map(x => x.id === p.id ? { ...updated, stats: x.stats, balance: x.balance, balance_by_group: x.balance_by_group } : x))
      toast('Saved', 'success')
    } catch (e) {
      toast(couldnt('save', e), 'error')
    } finally {
      setEditingId(null)
    }
  }

  async function commitRelationship(p, relationship) {
    const val = relationship || null
    if (val === (p.relationship ?? null)) return
    try {
      const updated = await api.patch(`/people/${p.id}`, { relationship: val })
      setPeople(ps => ps.map(x => x.id === p.id ? { ...updated, stats: x.stats, balance: x.balance, balance_by_group: x.balance_by_group } : x))
    } catch (e) {
      toast(couldnt('save', e), 'error')
    }
  }

  // Click-through: filter the transaction list to this person's matched rows.
  // Carries the display name in navigation state so the chip reads as a name.
  function viewTransactions(p) {
    if (!p.upi) {
      toast('Add a statement match first so we can find their payments', 'info')
      return
    }
    navigate(txnFilterPath({ person: p.upi }), { state: { personName: p.name } })
  }

  const columns = [
    { key: 'name', header: 'Name', rowHeader: true, stackRole: 'title', cell: p => (
        <button type="button" onClick={() => setOpenPerson(p.id)} aria-label={`Open ${p.name}`} className="inline-flex items-center gap-1 rounded-control text-left text-ink underline decoration-border underline-offset-4 hover:decoration-ink">{p.name}<ChevronRight size={14} aria-hidden="true" className="text-muted" /></button>
      ),
    },
    {
      key: 'balance', header: 'Balance', align: 'right', stackRole: 'amount',
      cell: p => (
        <div>
          <Balance name={p.name} balance={p.balance} />
          {!p.tag_only && (p.stats?.matched ?? 0) > 0 && (
            <div className="num text-xs text-muted">
              Sent <Amount value={p.stats.sent} decimals={0} /> · Received <Amount value={p.stats.received} decimals={0} />
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'payments', header: 'Payments', align: 'right',
      cell: p => p.tag_only ? <span className="text-muted">-</span> : (p.stats?.matched ?? 0) > 0 ? (
        <button
          type="button"
          onClick={() => viewTransactions(p)}
          aria-label={`View ${count(p.stats.matched, 'payment')} for ${p.name}`}
          className="rounded-control text-ink underline underline-offset-4"
        >
          {p.stats.matched}
        </button>
      ) : <span className="text-muted">0</span>,
    },
    {
      key: 'upi', header: 'Statement match',
      cell: p => p.tag_only ? <span className="text-muted">Tagged by name only</span> : editingId === p.id ? (
        <Input
          ref={editRef}
          value={editValue}
          onChange={e => setEditValue(e.target.value)}
          onBlur={() => commitEdit(p)}
          onKeyDown={e => { if (e.key === 'Enter') commitEdit(p); if (e.key === 'Escape') setEditingId(null) }}
          aria-label={`Statement match for ${p.name}`}
          placeholder="To help us better match"
        />
      ) : (
        <button
          type="button"
          onClick={() => startEdit(p)}
          aria-label={`Edit statement match for ${p.name}`}
          className="rounded-control text-muted underline-offset-4 hover:text-ink hover:underline"
        >
          {p.upi ?? '- click to set'}
        </button>
      ),
    },
    {
      key: 'relationship', header: 'Relationship',
      cell: p => p.tag_only ? <span className="text-muted">-</span> : (
        <Select
          value={p.relationship ?? ''}
          onChange={e => commitRelationship(p, e.target.value)}
          aria-label={`Relationship for ${p.name}`}
          className="max-w-48 capitalize"
        >
          <option value="">- none</option>
          {/* The API takes any text, so a value outside the curated list still shows. */}
          {[...(p.relationship && !RELATIONSHIPS.includes(p.relationship) ? [p.relationship] : []), ...RELATIONSHIPS].map(r => (
            <option key={r} value={r} className="capitalize">{RELATIONSHIP_LABELS[r] ?? r}</option>
          ))}
        </Select>
      ),
    },
    {
      key: 'actions', header: 'Actions', align: 'right', className: 'align-middle!',
      cell: p => p.tag_only ? <span className="text-muted">-</span> : <IconButton icon={Trash2} variant="danger" size="sm" label={`Delete ${p.name}`} onClick={() => setDeleteTarget(p)} />,
    },
  ]

  return (
    <>
      <p className="mb-3 max-w-prose text-sm text-muted">
        Balance counts the payments you put in groups. Sent and Received count every matching payment, all time.
      </p>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput
          value={search}
          onChange={e => handleSearch(e.target.value)}
          onClear={() => handleSearch('')}
          aria-label="Search people"
          placeholder="Search people…"
          className="min-w-0 max-w-sm flex-1"
        />
        <Button variant="primary" icon={Plus} onClick={() => { setCreateError(''); setAddOpen(true) }}>
          Add person
        </Button>
      </div>

      {error ? (
        <InlineError what="your people" error={error} onRetry={reload} />
      ) : data == null ? (
        <Skeleton label="Loading your people…" lines={4} />
      ) : (
        <>
          <div className="rounded-panel border border-border bg-surface">
            <DataTable
              caption="People"
              columns={columns}
              rows={people}
              rowKey={p => p.id}
              stackBelow
              empty={(
                <EmptyState
                  title="No people yet"
                  description="Add people to track who is involved in group payments."
                  className="border-0"
                />
              )}
            />
          </div>
          {people.length > 0 && (
            <details className="mt-4 max-w-prose text-sm text-muted">
              <summary className="cursor-pointer rounded-control text-ink">What the columns mean</summary>
              <div className="mt-2 space-y-2">
                <p>Statement match is the text that finds this person in your bank statements, such as their UPI id or their name as it appears there.</p>
                <p>Family relationships (dad, mom, sister…) file a person's transfers under Transfers › Family. You (your other account) files them as Self Transfers. Others are Peer Transfers.</p>
                <p>Balance is what they owe you minus what you owe them, from the payments you put in groups. It is the same figure on every group card, where each group shows its part. Settled means nothing is owed either way.</p>
                <p>Sent and Received are all the money that moved between you and this person across every payment in your statements that matches them, group or not. They are context, not a balance.</p>
              </div>
            </details>
          )}
        </>
      )}

      <Dialog
        open={addOpen}
        title="Add a person"
        onClose={() => setAddOpen(false)}
        footer={(
          <>
            <Button onClick={() => setAddOpen(false)}>Cancel</Button>
            <Button type="submit" form="add-person" variant="primary" icon={Plus} loading={creating} disabled={!newName.trim()}>
              {creating ? 'Adding…' : 'Add person'}
            </Button>
          </>
        )}
      >
        <form id="add-person" onSubmit={create} className="space-y-3">
          <Field label="Name">
            <Input
              data-autofocus
              value={newName}
              onChange={e => { setNewName(e.target.value); setCreateError('') }}
              placeholder="e.g. Karabi"
            />
          </Field>
          <Field label="Statement match" hint="To help find their payments">
            <Input
              value={newUpi}
              onChange={e => { setNewUpi(e.target.value); setCreateError('') }}
              placeholder="UPI id or name as it appears"
            />
          </Field>
          <Field label="Relationship">
            <Select value={newRel} onChange={e => setNewRel(e.target.value)}>
              <option value="">Relationship…</option>
              {RELATIONSHIPS.map(r => (
                <option key={r} value={r} className="capitalize">{RELATIONSHIP_LABELS[r] ?? r}</option>
              ))}
            </Select>
          </Field>
          {createError && <p role="alert" className="text-sm text-negative">{createError}</p>}
        </form>
      </Dialog>

      <PersonView person={person} onClose={() => setOpenPerson(null)} onPayments={p => { setOpenPerson(null); viewTransactions(p) }} />

      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete person?"
        description={`Remove "${deleteTarget?.name}" from People? This does not remove them from existing group memberships.`}
        confirmLabel="Delete"
        onConfirm={confirmDelete}
        onCancel={() => setDeleteTarget(null)}
        danger
      />
    </>
  )
}
