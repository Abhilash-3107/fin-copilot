import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Plus } from 'lucide-react'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import GroupCard from '../components/GroupCard.jsx'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import { Button, EmptyState, InlineError, Input, SearchInput, Skeleton } from '../components/ui'
import { useLoad } from '../lib/useLoad.js'
import { couldnt } from '../lib/errors.js'

// The Groups view of People: the group cards, searchable, with a create field. A link with
// ?group=<id> (from a person's balance) opens that group's card and brings it into view.
export default function Groups() {
  const [params] = useSearchParams()
  const openId = params.get('group')
  const listRef = useRef(null)
  const toast = useToast()
  const [search, setSearch] = useState('')
  const [newName, setNewName] = useState('')
  const [createError, setCreateError] = useState('')
  const [creating, setCreating] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState(null)

  // The list follows the search box; an answer to an older keystroke is dropped.
  const { data, error, reload, setData } = useLoad(useCallback(
    () => api.get(`/groups${search ? `?q=${encodeURIComponent(search)}` : ''}`), [search],
  ))
  const groups = data ?? []

  const listed = data != null
  useEffect(() => {
    if (listed && openId) listRef.current?.querySelector(`[data-group-id="${CSS.escape(openId)}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [listed, openId])

  async function createGroup(e) {
    e.preventDefault()
    if (!newName.trim()) return
    setCreating(true)
    setCreateError('')
    try {
      await api.post('/groups', { name: newName.trim() })
      setNewName('')
      reload()
      toast('Group created', 'success')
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
      await api.delete(`/groups/${deleteTarget.id}`)
      setData(gs => (gs ?? []).filter(g => g.id !== deleteTarget.id))
      toast(`Deleted "${deleteTarget.name}"`, 'info')
      setDeleteTarget(null)
    } catch (e) {
      toast(couldnt('delete', e), 'error')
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
          description="Create a group to organize related payments: trips, shared expenses, recurring splits."
        />
      ) : (
        <div ref={listRef} className="space-y-3">
          {groups.map(g => (
            <GroupCard
              key={g.id === openId ? `${g.id}:linked` : g.id}
              group={g}
              defaultOpen={g.id === openId}
              onDelete={setDeleteTarget}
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
        onCancel={() => setDeleteTarget(null)}
        danger
      />
    </>
  )
}
