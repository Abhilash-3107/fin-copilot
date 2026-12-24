import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { Plus } from 'lucide-react'
import { api } from '../lib/api.js'
import { useChangeMessage } from '../lib/undo.js'
import GroupCard from '../components/GroupCard.jsx'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import { Button, EmptyState, InlineError, Input, SearchInput, Skeleton } from '../components/ui'
import { count } from '../lib/plural.js'
import { useLoad } from '../lib/useLoad.js'
import { couldnt } from '../lib/errors.js'
import { shortName } from '../lib/text.js'

// The Groups view of People: the group cards, searchable, with a create field. A link with
// ?group=<id> (from a person's balance) opens that group's card and brings it into view.
export default function Groups({ onSubtitle }) {
  const location = useLocation()
  const [params] = useSearchParams()
  const openId = params.get('group')
  const listRef = useRef(null)
  const say = useChangeMessage()
  const [search, setSearch] = useState('')
  const [newName, setNewName] = useState('')
  const [createError, setCreateError] = useState('')
  const [creating, setCreating] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deleteError, setDeleteError] = useState('')

  // The list follows the search box; an answer to an older keystroke is dropped.
  const { data, error, reload, setData } = useLoad(useCallback(
    () => api.get(`/groups${search ? `?q=${encodeURIComponent(search)}` : ''}`), [search],
  ))
  const groups = data ?? []

  const listed = data != null
  const total = data?.length
  useEffect(() => {
    onSubtitle?.(total == null ? null : count(total, 'group'))
  }, [total, onSubtitle])
  useEffect(() => {
    if (listed && openId) listRef.current?.querySelector(`[data-group-id="${CSS.escape(openId)}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [listed, openId, location.key])

  async function createGroup(e) {
    e.preventDefault()
    if (!newName.trim()) return
    setCreating(true)
    setCreateError('')
    try {
      const made = await api.post('/groups', { name: newName.trim() })
      setNewName('')
      reload()
      say(`Created "${shortName(newName.trim())}"`, made?.change_id)
    } catch (e) {
      // Beside the field that caused it, e.g. a name that already exists.
      setCreateError(e.message)
    } finally {
      setCreating(false)
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return
    try {
      const removed = await api.delete(`/groups/${deleteTarget.id}`)
      setData(gs => (gs ?? []).filter(g => g.id !== deleteTarget.id))
      say(`Deleted "${shortName(deleteTarget.name)}"`, removed?.change_id, { type: 'info' })
      setDeleteTarget(null)
    } catch (e) {
      // The reason (a closed month, say) is shown in the dialog the person is looking at.
      setDeleteError(couldnt('delete it', e))
    }
  }

  return (
    <>
      {/* Search + create */}
      <div className="mb-4 flex flex-col gap-3 lg:flex-row">
        <SearchInput
          value={search}
          onChange={e => setSearch(e.target.value)}
          onClear={() => setSearch('')}
          aria-label="Search groups"
          placeholder="Search groups…"
          className="lg:flex-1"
        />
        <form onSubmit={createGroup} className="flex gap-2">
          <Input
            value={newName}
            aria-label="New group name"
            onChange={e => { setNewName(e.target.value); setCreateError('') }}
            placeholder="New group name…"
            className="min-w-0 flex-1 lg:w-56 lg:flex-none"
          />
          <Button type="submit" variant="primary" icon={Plus} loading={creating} disabled={!newName.trim()}>
            {creating ? 'Creating…' : 'Create'}
          </Button>
        </form>
      </div>

      {createError && <p role="alert" className="mb-4 text-sm text-negative">{createError}</p>}

      {/* Group list */}
      {error ? (
        <InlineError what="your groups" error={error} onRetry={reload} />
      ) : data == null ? (
        <Skeleton label="Loading your groups…" lines={3} />
      ) : groups.length === 0 ? (
        <EmptyState
          title="No groups yet"
          description="Create a group to organise related transactions: trips, shared expenses, recurring splits."
        />
      ) : (
        <div ref={listRef} className="space-y-3">
          {groups.map(g => (
            <GroupCard
              key={g.id === openId ? `${g.id}:${location.key}` : g.id}
              group={g}
              defaultOpen={g.id === openId}
              onDelete={g => { setDeleteError(''); setDeleteTarget(g) }}
              onUpdate={updated => setData(gs => (gs ?? []).map(x => (x.id === updated.id ? { ...x, ...updated } : x)))}
            />
          ))}
        </div>
      )}

      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete group?"
        description={`This will delete "${deleteTarget?.name}" and remove all its member associations.`}
        confirmLabel="Delete"
        onConfirm={confirmDelete}
        error={deleteError}
        onCancel={() => { setDeleteTarget(null); setDeleteError('') }}
        danger
      />
    </>
  )
}
