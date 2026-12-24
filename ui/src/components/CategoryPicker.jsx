import { useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api.js'
import { UNDONE_EVENT } from '../lib/undone.js'
import { Field, Select } from './ui'

// Module-level cache - avoids refetching on every panel open within a session
let _cache = null

// Drop the cache when another screen adds a category, so the next picker refetches.
export function resetCategoryPickerCache() {
  _cache = null
}
// An undo can take a category, or its old name, back.
window.addEventListener(UNDONE_EVENT, resetCategoryPickerCache)

export default function CategoryPicker({ category, subcategory, onChange }) {
  const [tree, setTree] = useState(_cache ?? [])

  useEffect(() => {
    if (_cache) return
    api.get('/categories').then(data => {
      _cache = data
      setTree(data)
    }).catch(() => {})
  }, [])

  const roots = useMemo(() => tree.filter(c => !c.parent_id), [tree])

  const children = useMemo(() => {
    if (!category) return []
    const parent = roots.find(r => r.name === category)
    if (!parent) return []
    return tree.filter(c => c.parent_id === parent.id)
  }, [tree, category, roots])

  function handleCategoryChange(e) {
    onChange({ category: e.target.value, subcategory: '' })
  }

  function handleSubChange(e) {
    onChange({ category, subcategory: e.target.value })
  }

  return (
    <div className="flex flex-col gap-3">
      <Field label="Category">
        <Select value={category} onChange={handleCategoryChange}>
          <option value="">Select a category</option>
          {roots.map(r => (
            <option key={r.id} value={r.name}>{r.name}</option>
          ))}
        </Select>
      </Field>
      <Field label="Subcategory">
        <Select
          value={subcategory}
          onChange={handleSubChange}
          disabled={!category || children.length === 0}
        >
          <option value="">None</option>
          {children.map(c => (
            <option key={c.id} value={c.name}>{c.name}</option>
          ))}
        </Select>
      </Field>
    </div>
  )
}
