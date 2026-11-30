import { useCallback, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Plus, Trash2 } from 'lucide-react'
import { api } from '../lib/api.js'
import { count } from '../lib/plural.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { txnFilterPath } from '../lib/txnLink.js'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import PersonNet from '../components/PersonNet.jsx'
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

export default function People() {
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
  const [editingId, setEditingId] = useState(null)
  const [editValue, setEditValue] = useState('')
  const editRef = useRef(null)

  // The list follows the search box; an answer to an older keystroke is dropped.
  const { data, error, reload, setData } = useLoad(useCallback(
    () => api.get(`/people${search ? `?q=${encodeURIComponent(search)}` : ''}`), [search],
  ))
  const people = data ?? []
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
      setPeople(ps => ps.filter(p => p.id !== deleteTarget.id))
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
      setPeople(ps => ps.map(x => x.id === p.id ? { ...updated, stats: x.stats } : x))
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
      setPeople(ps => ps.map(x => x.id === p.id ? { ...updated, stats: x.stats } : x))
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
    { key: 'name', header: 'Name', rowHeader: true, stackRole: 'title', cell: p => p.name },
    {
      key: 'net', header: 'Sent and received, all time', align: 'right', stackRole: 'amount',
      cell: p => (p.stats?.matched ?? 0) > 0 ? <PersonNet net={p.stats.net} /> : <span className="text-muted">-</span>,
    },
    {
      key: 'payments', header: 'Payments', align: 'right',
      cell: p => (p.stats?.matched ?? 0) > 0 ? (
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
      cell: p => editingId === p.id ? (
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
      cell: p => (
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
      cell: p => <IconButton icon={Trash2} variant="danger" size="sm" label={`Delete ${p.name}`} onClick={() => setDeleteTarget(p)} />,
    },
  ]

  return (
    <Page>
      <PageHeader
        title="People"
        subtitle={data != null && count(people.length, 'person', 'people')}
        actions={(
          <Button variant="primary" icon={Plus} onClick={() => { setCreateError(''); setAddOpen(true) }}>
            Add person
          </Button>
        )}
      />

      <SearchInput
        value={search}
        onChange={e => handleSearch(e.target.value)}
        onClear={() => handleSearch('')}
        aria-label="Search people"
        placeholder="Search people…"
        className="mb-4 max-w-sm"
      />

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
                <p>The last column is money you received from them minus money you sent them, across every payment in your statements that matches this person. It is not a group balance: Groups counts only the payments you put in a group. Money Map counts one month of payments labelled Transfers.</p>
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

      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete person?"
        description={`Remove "${deleteTarget?.name}" from People? This does not remove them from existing group memberships.`}
        confirmLabel="Delete"
        onConfirm={confirmDelete}
        onCancel={() => setDeleteTarget(null)}
        danger
      />
    </Page>
  )
}
