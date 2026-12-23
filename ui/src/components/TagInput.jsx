import { useState } from 'react'
import { X } from 'lucide-react'

// Free-text tags: type and press Enter (or a comma) to add, Backspace on an empty
// field to take the last one back. Each tag has its own Remove button.
export default function TagInput({ tags = [], onChange, placeholder = 'type and press Enter', 'aria-label': ariaLabel = 'Add a tag' }) {
  const [input, setInput] = useState('')

  function addTag(raw) {
    const tag = raw.trim().replace(/,/g, '')
    if (tag && !tags.includes(tag)) onChange([...tags, tag])
    setInput('')
  }

  function removeTag(tag) {
    onChange(tags.filter(t => t !== tag))
  }

  return (
    <div className="flex min-h-9 flex-wrap items-center gap-1.5 rounded-control border border-control bg-surface px-2 py-1 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent">
      {tags.map(tag => (
        <span
          key={tag}
          className="inline-flex h-7 items-center gap-0.5 rounded-full border border-border bg-raised pl-2 pr-0.5 text-sm font-medium text-ink"
        >
          {tag}
          <button
            type="button"
            onClick={() => removeTag(tag)}
            aria-label={`Remove tag ${tag}`}
            className="grid size-5 place-items-center rounded-full text-muted hover:text-ink pointer-coarse:size-8"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </span>
      ))}
      <input
        value={input}
        onChange={e => setInput(e.target.value)}
        onKeyDown={e => {
          if ((e.key === 'Enter' || e.key === ',') && input.trim()) {
            e.preventDefault()
            addTag(input)
          } else if (e.key === 'Backspace' && !input && tags.length) {
            onChange(tags.slice(0, -1))
          }
        }}
        aria-label={ariaLabel}
        className="min-w-20 flex-1 border-none bg-transparent text-sm text-ink outline-none"
        placeholder={tags.length === 0 ? placeholder : ''}
      />
    </div>
  )
}
