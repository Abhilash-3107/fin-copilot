import { useState } from 'react'
import { GitMerge, ArrowRight, X } from 'lucide-react'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { useChangeMessage } from '../lib/undo.js'
import { Button, Card, CardHeader, Select } from './ui'
import { couldnt } from '../lib/errors.js'
import { count } from '../lib/plural.js'
import { shortName } from '../lib/text.js'

// "Tidy up" for Settings > Categories: subcategories that look like the same
// thing, and transactions carrying a subcategory name that no longer exists.
// Every fix is the user's call; GET /categories/tidy-up only suggests, a merge
// takes a second click, and "Keep both" remembers a deliberate distinction.
export default function TaxonomyHealth({ health, categories, onChanged }) {
  const toast = useToast()
  const say = useChangeMessage()
  const [busy, setBusy] = useState(null)
  const [targets, setTargets] = useState({})
  const [confirming, setConfirming] = useState(null)

  // A malformed payload (not the {duplicates, orphans} shape) reads as tidy.
  const duplicates = Array.isArray(health?.duplicates) ? health.duplicates : []
  const orphans = Array.isArray(health?.orphans) ? health.orphans : []
  if (duplicates.length === 0 && orphans.length === 0) return null

  const pairKey = d => `${d.keep.id}|${d.merge.id}`

  async function merge(d) {
    if (confirming !== pairKey(d)) { setConfirming(pairKey(d)); return }
    setConfirming(null)
    setBusy(pairKey(d))
    try {
      const { moved, change_id: change } = await api.post(`/categories/subcategories/${d.merge.id}/merge`, { target_id: d.keep.id })
      say(`Merged "${shortName(d.merge.name)}" into "${shortName(d.keep.name)}" - ${count(moved, 'transaction')} moved`, change, { type: 'info' })
      await onChanged()
    } catch (e) {
      toast(couldnt('merge', e), 'error')
    } finally {
      setBusy(null)
    }
  }

  async function keepBoth(d) {
    setBusy(pairKey(d))
    try {
      const kept = await api.post('/categories/tidy-up/dismiss', { keep_id: d.keep.id, merge_id: d.merge.id })
      say(`Keeping "${shortName(d.merge.name)}" and "${shortName(d.keep.name)}" separate`, kept?.change_id, { type: 'info' })
      await onChanged()
    } catch (e) {
      toast(couldnt('save', e), 'error')
    } finally {
      setBusy(null)
    }
  }

  async function mapOrphan(o) {
    const key = `${o.category_id}|${o.subcategory}`
    const target = targets[key] ?? o.suggestion?.id
    if (!target) return
    setBusy(key)
    try {
      const { moved, change_id: change } = await api.post('/categories/tidy-up/orphans', {
        category_id: o.category_id, name: o.subcategory, target_id: target,
      })
      const into = categories.find(c => c.id === target)?.name
      say(`Moved ${count(moved, 'transaction')} to "${shortName(into)}"`, change, { type: 'info' })
      await onChanged()
    } catch (e) {
      toast(couldnt('move', e), 'error')
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card as="section" aria-labelledby="tidy-title" padded={false} className="overflow-hidden">
      <div className="px-4 pt-3">
        <CardHeader id="tidy-title" title="Tidy up" level={3} className="mb-0.5" />
        <p className="pb-3 text-sm text-muted">
          Splitting one kind of spending across two subcategories makes your totals harder to read.
        </p>
      </div>
      <ul className="divide-y divide-rule border-t border-border">
        {duplicates.map(d => (
          <li key={pairKey(d)} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm">
            <span className="min-w-56 flex-1 text-ink">
              <span className="text-muted">{d.category} › </span>
              "{d.merge.name}" <span className="text-muted">({d.merge.uses})</span>
              {d.same_name ? ' is a duplicate of ' : ' looks like '}
              "{d.keep.name}" <span className="text-muted">({d.keep.uses})</span>
            </span>
            <Button
              size="sm"
              variant={confirming === pairKey(d) ? 'danger' : 'secondary'}
              icon={GitMerge}
              onClick={() => merge(d)}
              disabled={busy === pairKey(d)}
            >
              {confirming === pairKey(d)
                ? `Move ${count(d.merge.uses, 'transaction')} and delete "${d.merge.name}"?`
                : `Merge into "${d.keep.name}"`}
            </Button>
            <Button size="sm" variant="ghost" icon={X} onClick={() => keepBoth(d)} disabled={busy === pairKey(d)}>
              Keep both
            </Button>
          </li>
        ))}
        {orphans.map(o => {
          const key = `${o.category_id}|${o.subcategory}`
          const options = categories.filter(c => c.parent_id === o.category_id)
          const value = targets[key] ?? o.suggestion?.id ?? ''
          return (
            <li key={key} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm">
              <span className="min-w-56 flex-1 text-ink">
                {count(o.count, 'transaction')} in {o.category} use "{o.subcategory}",
                <span className="text-muted"> which isn't one of its subcategories</span>
              </span>
              <div className="flex items-center gap-2">
                <ArrowRight size={16} aria-hidden="true" className="text-muted" />
                <div className="w-44">
                  <Select
                    aria-label={`Move "${o.subcategory}" to`}
                    value={value}
                    onChange={e => setTargets(t => ({ ...t, [key]: e.target.value }))}
                  >
                    <option value="">Choose…</option>
                    {options.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </Select>
                </div>
                <Button size="sm" onClick={() => mapOrphan(o)} disabled={!value || busy === key}>
                  Move
                </Button>
              </div>
            </li>
          )
        })}
      </ul>
    </Card>
  )
}
