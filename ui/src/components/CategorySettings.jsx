import { useEffect, useState } from 'react'
import { Plus, Pencil, GitMerge, Check, X } from 'lucide-react'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { useChangeMessage } from '../lib/undo.js'
import { useOnUndone } from '../lib/undone.js'
import TaxonomyHealth from './TaxonomyHealth.jsx'
import { Button, Card, IconButton, InlineError, Input, Select, Skeleton } from './ui'
import { couldnt } from '../lib/errors.js'
import { count } from '../lib/plural.js'
import { shortName } from '../lib/text.js'

// Category management (4.13): add / rename / merge subcategories under each
// top-level category. Top-level categories are fixed; subcategories are the
// grain users actually refine.
export default function CategorySettings() {
  const toast = useToast()
  const say = useChangeMessage()
  const [cats, setCats] = useState([])
  const [loading, setLoading] = useState(true)
  const [adding, setAdding] = useState(null)      // parent_id currently adding under
  const [addName, setAddName] = useState('')
  const [editing, setEditing] = useState(null)    // subcategory id being renamed
  const [editName, setEditName] = useState('')
  const [merging, setMerging] = useState(null)    // subcategory id being merged
  const [health, setHealth] = useState(null)
  const [loadError, setLoadError] = useState(null)

  async function load() {
    try {
      const [categories, tidy] = await Promise.all([api.get('/categories'), api.get('/categories/tidy-up')])
      setCats(categories)
      setHealth(tidy)
      setLoadError(null)
    } catch (e) {
      setLoadError(e)
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { load() }, [])
  useOnUndone(() => load())

  const parents = cats.filter(c => c.parent_id === null)
  const subsOf = pid => cats.filter(c => c.parent_id === pid)

  async function addSub(parentId) {
    const name = addName.trim()
    if (!name) return
    try {
      const made = await api.post('/categories/subcategories', { parent_id: parentId, name })
      setAdding(null); setAddName('')
      await load()
      say(`Added "${shortName(name)}"`, made?.change_id)
    } catch (e) {
      toast(couldnt('add', e), 'error')
    }
  }

  async function renameSub(id, was) {
    const name = editName.trim()
    if (!name) return
    try {
      const renamed = await api.patch(`/categories/subcategories/${id}`, { name })
      setEditing(null); setEditName('')
      await load()
      say(`Renamed ${shortName(was)} to ${shortName(name)}`, renamed?.change_id)
    } catch (e) {
      toast(couldnt('rename', e), 'error')
    }
  }

  async function mergeSub(sourceId, targetId) {
    const named = id => shortName(cats.find(c => c.id === id)?.name)
    try {
      const { moved, change_id: change } = await api.post(`/categories/subcategories/${sourceId}/merge`, { target_id: targetId })
      setMerging(null)
      await load()
      say(`Merged "${named(sourceId)}" into "${named(targetId)}" - ${count(moved, 'transaction')} moved`, change, { type: 'info' })
    } catch (e) {
      toast(couldnt('merge', e), 'error')
    }
  }

  if (loading) return <Skeleton lines={3} label="Loading your categories" />
  if (loadError && cats.length === 0) return <InlineError what="your categories" error={loadError} onRetry={load} />

  return (
    <div className="space-y-5">
      <div>
        <h2 className="mb-1 text-base font-medium text-ink">Categories</h2>
        <p className="max-w-xl text-sm text-muted">
          Refine the subcategories of your categories. Rename one and
          the change follows every transaction already using it; merge two to fold their
          transactions together.
        </p>
      </div>

      {/* A reload that failed (after a merge, say) leaves the list as it was, which may be out of date: say so. */}
      {loadError && <InlineError what="your categories" error={loadError} onRetry={load} />}

      <TaxonomyHealth health={health} categories={cats} onChanged={load} />

      <div className="space-y-3">
        {parents.map(parent => {
          const subs = subsOf(parent.id)
          return (
            <Card key={parent.id} padded={false} className="overflow-hidden">
              <div className="flex items-center justify-between border-b border-border px-4 py-2">
                <h3 className="text-sm font-medium text-ink">{parent.name}</h3>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={Plus}
                  aria-label={`Add a subcategory to ${parent.name}`}
                  onClick={() => { setAdding(parent.id); setAddName('') }}
                >
                  Add
                </Button>
              </div>

              <div className="divide-y divide-rule">
                {adding === parent.id && (
                  <div className="flex items-center gap-2 px-4 py-2">
                    <div className="min-w-0 flex-1">
                      <Input
                        autoFocus
                        aria-label={`New subcategory in ${parent.name}`}
                        value={addName}
                        onChange={e => setAddName(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') addSub(parent.id); if (e.key === 'Escape') setAdding(null) }}
                        placeholder="New subcategory"
                      />
                    </div>
                    <IconButton size="sm" icon={Check} label="Save new subcategory" onClick={() => addSub(parent.id)} />
                    <IconButton size="sm" icon={X} label="Cancel adding" onClick={() => setAdding(null)} />
                  </div>
                )}

                {subs.length === 0 && adding !== parent.id && (
                  <p className="px-4 py-2.5 text-sm text-muted">No subcategories</p>
                )}

                {subs.map(sub => (
                  <div key={sub.id} className="flex items-center gap-2 px-4 py-2">
                    {editing === sub.id ? (
                      <>
                        <div className="min-w-0 flex-1">
                          <Input
                            autoFocus
                            aria-label={`New name for ${sub.name}`}
                            value={editName}
                            onChange={e => setEditName(e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter') renameSub(sub.id, sub.name); if (e.key === 'Escape') setEditing(null) }}
                          />
                        </div>
                        <IconButton size="sm" icon={Check} label="Save name" onClick={() => renameSub(sub.id, sub.name)} />
                        <IconButton size="sm" icon={X} label="Cancel rename" onClick={() => setEditing(null)} />
                      </>
                    ) : merging === sub.id ? (
                      <>
                        <span className="text-sm text-muted">Merge <span className="text-ink">{sub.name}</span> into</span>
                        <div className="min-w-0 flex-1">
                          <Select
                            autoFocus
                            aria-label={`Merge ${sub.name} into`}
                            defaultValue=""
                            onChange={e => e.target.value && mergeSub(sub.id, e.target.value)}
                          >
                            <option value="" disabled>Choose target…</option>
                            {subs.filter(s => s.id !== sub.id).map(s => (
                              <option key={s.id} value={s.id}>{s.name}</option>
                            ))}
                          </Select>
                        </div>
                        <IconButton size="sm" icon={X} label="Cancel merge" onClick={() => setMerging(null)} />
                      </>
                    ) : (
                      <>
                        <span className="min-w-0 flex-1 text-sm text-ink">{sub.name}</span>
                        <IconButton
                          size="sm"
                          icon={Pencil}
                          label={`Rename ${sub.name}`}
                          onClick={() => { setEditing(sub.id); setEditName(sub.name) }}
                        />
                        {subs.length > 1 && (
                          <IconButton
                            size="sm"
                            icon={GitMerge}
                            label={`Merge ${sub.name} into another subcategory`}
                            onClick={() => setMerging(sub.id)}
                          />
                        )}
                      </>
                    )}
                  </div>
                ))}
              </div>
            </Card>
          )
        })}
      </div>
    </div>
  )
}
