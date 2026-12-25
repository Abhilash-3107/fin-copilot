import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, NavLink, useNavigate } from 'react-router-dom'
import { Plus, Trash2 } from 'lucide-react'
import { api } from '../lib/api.js'
import { count } from '../lib/plural.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { useChangeMessage } from '../lib/undo.js'
import { txnFilterPath } from '../lib/txnLink.js'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import Balance, { Money, isSettled } from '../components/Balance.jsx'
import Amount from '../components/Amount.jsx'
import Groups from './Groups.jsx'
import {
  Button, Card, Dialog, EmptyState, Field, InlineError, Input, Page, PageHeader, SearchInput, Select, Skeleton,
} from '../components/ui'
import { useMediaQuery } from '../lib/useMediaQuery.js'
import { useLoad } from '../lib/useLoad.js'
import { couldnt } from '../lib/errors.js'
import { shortName } from '../lib/text.js'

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
  const link = ({ isActive }) => `inline-flex items-center rounded-control px-3 py-1.5 text-sm pointer-coarse:min-h-11 ${isActive ? 'bg-active font-medium text-ink' : 'text-muted hover:bg-hover'}`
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
  const [adding, setAdding] = useState(false)
  const groups = view === 'groups'
  return (
    <Page>
      <PageHeader
        title="People"
        documentTitle={groups ? 'Groups' : 'People'}
        subtitle={subtitle}
        actions={groups ? null : <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>Add person</Button>}
      />
      <ViewSwitch />
      {groups
        ? <Groups onSubtitle={setSubtitle} />
        : <PeopleList onSubtitle={setSubtitle} addOpen={adding} onCloseAdd={() => setAdding(false)} />}
    </Page>
  )
}

// What finds this person in statements. Saved on leaving the field or on Enter; Escape puts
// the saved text back. Inside a dialog the dialog takes Escape first, so it asks through
// `revertRef`, which answers whether there was something to put back.
function MatchField({ person, onSave, revertRef }) {
  const [draft, setDraft] = useState(person.upi ?? '')
  useEffect(() => { setDraft(person.upi ?? '') }, [person.upi])
  const cancelled = useRef(false)
  function commit() {
    if (cancelled.current) { cancelled.current = false; return }
    if ((draft.trim() || null) !== (person.upi ?? null)) onSave(draft.trim() || null)
  }
  const input = useRef(null)
  function revert(at) {
    if (at !== input.current || draft === (person.upi ?? '')) return false
    cancelled.current = true
    setDraft(person.upi ?? '')
    at.blur()
    return true
  }
  if (revertRef) revertRef.current = revert
  return (
    <Field label="Statement match" hint="The text that finds them in your statements">
      <Input
        ref={input}
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() }
          if (e.key === 'Escape' && revert(e.currentTarget)) {
            e.preventDefault()
            e.stopPropagation()
          }
        }}
        aria-label={`Statement match for ${person.name}`}
        placeholder="Name or payment ID as it appears"
      />
    </Field>
  )
}

// One person: the balance and the groups it is made of, the all-time totals, and below them,
// closed until asked for, how they are matched and what they are to you.
function PersonDetail({ person, onPayments, onMatch, onRelationship, onDelete, onLeave, revertRef }) {
  const [settings, setSettings] = useState(false)
  const stats = person.stats ?? {}
  const parts = person.balance_by_group ?? []
  const matched = stats.matched ?? 0
  return (
    <div className="space-y-4">
      <p className="text-lg"><Balance name={person.name} balance={person.balance} /></p>
      {parts.length > 0 && (
        <section aria-label="What the balance is made of">
          <h3 className="text-sm font-medium text-ink">Made up of</h3>
          <ul>
            {parts.map(g => (
              <li key={g.group_id} className="flex items-center justify-between gap-3 border-b border-rule py-3 text-base">
                <Link to={`/people/groups?group=${encodeURIComponent(g.group_id)}`} onClick={onLeave} className="rounded-control text-ink underline underline-offset-4">
                  {g.group_name}
                </Link>
                <Balance name={person.name} balance={g.net} short className="text-sm" />
              </li>
            ))}
          </ul>
        </section>
      )}
      {person.tag_only ? (
        <p className="text-sm text-muted">This name is only a tag on group transactions. Add them as a person to match their transactions in your statements.</p>
      ) : (
        <>
          <p className="text-sm text-muted">
            Sent <Amount value={stats.sent ?? 0} decimals={0} /> and received <Amount value={stats.received ?? 0} decimals={0} /> across{' '}
            {count(matched, 'transaction')} in your statements, all time.
          </p>
          {matched > 0 && (
            <Button onClick={() => onPayments(person)}>View {count(matched, 'transaction')}</Button>
          )}
          <div className="border-t border-rule pt-3">
            <Button variant="ghost" className="-ml-3" aria-expanded={settings} onClick={() => setSettings(o => !o)}>
              Matching and relationship
            </Button>
            {settings && (
              <div className="mt-2 space-y-3">
                <MatchField person={person} onSave={val => onMatch(person, val)} revertRef={revertRef} />
                <Field label="Relationship">
                  <Select
                    value={person.relationship ?? ''}
                    onChange={e => onRelationship(person, e.target.value)}
                    aria-label={`Relationship for ${person.name}`}
                    className="capitalize"
                  >
                    <option value="">- none</option>
                    {/* The API takes any text, so a value outside the curated list still shows. */}
                    {[...(person.relationship && !RELATIONSHIPS.includes(person.relationship) ? [person.relationship] : []), ...RELATIONSHIPS].map(r => (
                      <option key={r} value={r} className="capitalize">{RELATIONSHIP_LABELS[r] ?? r}</option>
                    ))}
                  </Select>
                </Field>
              </div>
            )}
          </div>
          <Button variant="ghost" className="-ml-3" icon={Trash2} aria-label={`Delete ${person.name}`} onClick={() => onDelete(person)}>Delete person</Button>
        </>
      )}
    </div>
  )
}

// "Owes you ₹440" beside a name in the list; the name is not repeated.
function ListBalance({ person }) {
  return <Balance name={person.name} balance={person.balance} short className="block shrink-0 text-base first-letter:uppercase" />
}

function Total({ label, value }) {
  return (
    <div>
      <h2 className="text-sm text-muted">{label}</h2>
      <p className="num text-2xl font-medium text-ink"><Money value={value} /></p>
    </div>
  )
}

function PeopleList({ onSubtitle, addOpen, onCloseAdd }) {
  const toast = useToast()
  const say = useChangeMessage()
  const navigate = useNavigate()
  const [search, setSearch] = useState('')
  const [newName, setNewName] = useState('')
  const [newUpi, setNewUpi] = useState('')
  const [newRel, setNewRel] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState('')
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [chosenId, setChosenId] = useState(null)
  // Beside the list where there is room; over it, as a dialog, where there is not.
  const wide = useMediaQuery('(min-width: 1024px)')

  // Every person is asked for once, so the totals do not follow the search box.
  const { data, error, reload, setData } = useLoad(useCallback(() => api.get('/people'), []))
  const people = data ?? []
  const wanted = search.trim().toLowerCase()
  const shown = wanted
    ? people.filter(p => [p.name, p.upi].some(v => v?.toLowerCase().includes(wanted)))
    : people
  const person = shown.find(p => p.id === chosenId) ?? (wide ? shown[0] : null) ?? null
  const owed = people.filter(p => !isSettled(p.balance) && p.balance > 0).reduce((sum, p) => sum + p.balance, 0)
  const owing = people.filter(p => !isSettled(p.balance) && p.balance < 0).reduce((sum, p) => sum - p.balance, 0)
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
      const made = await api.post('/people', { name: newName.trim(), upi: newUpi.trim() || null, relationship: newRel || null })
      setNewName('')
      setNewUpi('')
      setNewRel('')
      onCloseAdd()
      reload()
      say(`Added ${shortName(made?.name ?? newName.trim())}`, made?.change_id)
    } catch (e) {
      // Shown in the dialog beside the fields that caused it, e.g. a duplicate.
      setCreateError(e.message)
    } finally {
      setCreating(false)
    }
  }

  // Where focus goes once a deleted person has left the list, and the field Escape may revert.
  const focusAfterDelete = useRef(null)
  const searchRef = useRef(null)
  const revertMatch = useRef(null)

  useEffect(() => {
    const target = focusAfterDelete.current
    if (!target || people.some(p => p.id === target.gone)) return
    focusAfterDelete.current = null
    const next = [...document.querySelectorAll('[data-person]')].find(el => el.dataset.person === target.next)
    ;(next ?? searchRef.current)?.focus()
  })

  // Escape in a field of the person's dialog leaves the field, putting back what was typed
  // over; the next one closes the dialog.
  function dismissPerson() {
    const at = document.activeElement
    if (at instanceof HTMLElement && at.matches('input, select') && at.closest('dialog')) {
      if (!revertMatch.current?.(at)) at.blur()
      return
    }
    setChosenId(null)
  }

  async function confirmDelete() {
    if (!deleteTarget) return
    try {
      const removed = await api.delete(`/people/${deleteTarget.id}`)
      const at = shown.findIndex(p => p.id === deleteTarget.id)
      const next = (shown[at + 1] ?? shown[at - 1])?.id
      focusAfterDelete.current = { gone: deleteTarget.id, next }
      // Their name stays on the group payments they were tagged on, so the list is asked again.
      reload()
      say(`Deleted "${shortName(deleteTarget.name)}"`, removed?.change_id, { type: 'info' })
      setDeleteTarget(null)
      // Beside the list the neighbour is shown; over it, the dialog just closes.
      setChosenId(wide ? next ?? null : null)
    } catch (e) {
      toast(couldnt('delete', e), 'error')
    }
  }

  async function commitMatch(p, upi) {
    try {
      const updated = await api.patch(`/people/${p.id}`, { upi })
      setPeople(ps => ps.map(x => x.id === p.id ? { ...updated, stats: x.stats, balance: x.balance, balance_by_group: x.balance_by_group } : x))
      say(`Saved ${shortName(p.name)}`, updated.change_id)
    } catch (e) {
      toast(couldnt('save', e), 'error')
    }
  }

  async function commitRelationship(p, relationship) {
    const val = relationship || null
    if (val === (p.relationship ?? null)) return
    try {
      const updated = await api.patch(`/people/${p.id}`, { relationship: val })
      setPeople(ps => ps.map(x => x.id === p.id ? { ...updated, stats: x.stats, balance: x.balance, balance_by_group: x.balance_by_group } : x))
      say(`Saved ${shortName(p.name)}`, updated.change_id, { onlyIfChanged: true })
    } catch (e) {
      toast(couldnt('save', e), 'error')
    }
  }

  // Click-through: filter the transaction list to this person's matched rows.
  // Carries the display name in navigation state so the chip reads as a name.
  function viewTransactions(p) {
    if (!p.upi) {
      toast('Add a statement match first so we can find their transactions', 'info')
      return
    }
    navigate(txnFilterPath({ person: p.upi }), { state: { personName: p.name } })
  }

  const detail = person && (
    <PersonDetail
      key={person.id}
      revertRef={revertMatch}
      person={person}
      onPayments={p => { setChosenId(null); viewTransactions(p) }}
      onMatch={commitMatch}
      onRelationship={commitRelationship}
      onDelete={setDeleteTarget}
      onLeave={() => setChosenId(null)}
    />
  )

  let body
  if (error) body = <InlineError what="your people" error={error} onRetry={reload} />
  else if (data == null) body = <Skeleton label="Loading your people…" lines={4} />
  else if (people.length === 0) {
    body = <EmptyState title="No people yet" description="Add people to track who is involved in group transactions." />
  } else {
    body = (
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,min(24rem,50%))]">
        <Card>
          <div className="mb-4 flex flex-wrap gap-x-10 gap-y-3">
            <Total label="You are owed" value={owed} />
            <Total label="You owe" value={owing} />
          </div>
          <p className="mb-3 text-sm text-muted">Balances count the transactions you put in groups, all time.</p>
          <SearchInput
            ref={searchRef}
            value={search}
            onChange={e => setSearch(e.target.value)}
            onClear={() => setSearch('')}
            aria-label="Search people"
            placeholder="Search people…"
          />
          {shown.length === 0 && <p className="py-4 text-base text-muted">No one matches.</p>}
          <ul aria-label="People" className="mt-2">
            {shown.map(p => (
              <li key={p.id} className="border-b border-rule">
                <button
                  type="button"
                  data-person={p.id}
                  aria-label={`Open ${p.name}`}
                  aria-describedby={`balance-${p.id}`}
                  aria-pressed={wide ? p.id === person?.id : undefined}
                  onClick={() => setChosenId(p.id)}
                  className="group flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-control py-3 text-left"
                >
                  <span className="min-w-0">
                    <span className="block text-base break-words text-ink group-hover:underline group-aria-pressed:text-accent">{p.name}</span>
                    {p.balance_by_group?.length > 0 && (
                      <span className="block text-sm text-muted">{p.balance_by_group.map(g => g.group_name).join(', ')}</span>
                    )}
                  </span>
                  <span id={`balance-${p.id}`}><ListBalance person={p} /></span>
                </button>
              </li>
            ))}
          </ul>
          <details className="mt-4 text-sm text-muted">
            <summary className="cursor-pointer rounded-control text-ink">How balances work</summary>
            <div className="mt-2 max-w-prose space-y-2">
              <p>Balance is what they owe you minus what you owe them, from the transactions you put in groups. It is the same figure on every group card, where each group shows its part. Settled means nothing is owed either way.</p>
              <p>Sent and received are all the money that moved between you and this person across every transaction in your statements that matches them, group or not. They are context, not a balance.</p>
              <p>Statement match is the text that finds this person in your bank statements, such as their name or a payment ID as it appears there.</p>
              <p>Family relationships (dad, mom, sister…) file a person's transfers under Transfers › Family. You (your other account) files them as Self Transfers. Others are Peer Transfers.</p>
            </div>
          </details>
        </Card>
        {wide && person && (
          <Card as="section" aria-labelledby="person-title" className="lg:sticky lg:top-4">
            <h2 id="person-title" className="mb-1 text-base font-medium break-words text-ink">{person.name}</h2>
            {detail}
          </Card>
        )}
      </div>
    )
  }

  // Closed, the add dialog keeps what was typed and forgets the refusal.
  function closeAdd() {
    setCreateError('')
    onCloseAdd()
  }

  return (
    <>
      {body}

      <Dialog open={!wide && !!person} title={person?.name ?? ''} onClose={dismissPerson} size="lg">
        {detail}
      </Dialog>

      <Dialog
        open={addOpen}
        title="Add a person"
        onClose={closeAdd}
        footer={(
          <>
            <Button onClick={closeAdd}>Cancel</Button>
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
              placeholder="e.g. Sam"
            />
          </Field>
          <Field label="Statement match" hint="To help find their transactions">
            <Input
              value={newUpi}
              onChange={e => { setNewUpi(e.target.value); setCreateError('') }}
              placeholder="Name or payment ID as it appears"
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
    </>
  )
}
