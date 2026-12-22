import { useEffect, useId, useRef, useState } from 'react'
import { X } from 'lucide-react'

export default function PeoplePicker({ selectedIds = [], allPeople = [], onChange, onCreatePerson, compact = false }) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  // Where the arrows moved the highlight; null until they do.
  const [moved, setMoved] = useState(null)
  const ref = useRef(null)
  const listId = useId()

  useEffect(() => {
    function handler(e) {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  // Keep tags that don't match a known person (free-text names from before the
  // people table) visible, so editing a row never silently drops them.
  const byId = new Map(allPeople.map(p => [p.id, p]))
  const selected = selectedIds.map(id => byId.get(id) ?? { id, name: id })
  const filtered = allPeople.filter(
    p => !selectedIds.includes(p.id) && p.name.toLowerCase().includes(query.toLowerCase())
  )
  const showCreate = query.trim() && !allPeople.some(p => p.name.toLowerCase() === query.toLowerCase())

  // One ordered list for the mouse and the keyboard: the matches, then "Create".
  const matches = filtered.slice(0, 8)
  const options = [
    ...matches.map(p => ({ kind: 'person', person: p })),
    ...(showCreate ? [{ kind: 'create' }] : []),
  ]
  const menuOpen = open && options.length > 0
  // Typing highlights the first matching person, so Enter picks them. "Create"
  // is only highlighted by the arrows: Enter never makes a new person by accident.
  const active = moved != null
    ? Math.min(moved, options.length - 1)
    : (query.trim() && options[0]?.kind === 'person' ? 0 : -1)
  const optionId = i => `${listId}-${i}`

  function choose(option) {
    if (option.kind === 'person') add(option.person)
    else create()
  }

  function onKeyDown(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!options.length) return
      e.preventDefault()
      setOpen(true)
      const step = e.key === 'ArrowDown' ? 1 : -1
      setMoved(Math.min(Math.max(active + step, 0), options.length - 1))
    } else if (e.key === 'Enter') {
      const option = menuOpen ? options[active] : null
      if (!option) return
      e.preventDefault()
      choose(option)
    } else if (e.key === 'Escape' && menuOpen) {
      // Only closes the menu; the typing stays and nothing behind it reacts.
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
    }
  }

  function add(person) {
    onChange([...selectedIds, person.id])
    setQuery('')
    setOpen(false)
  }

  function remove(id) {
    onChange(selectedIds.filter(x => x !== id))
  }

  async function create() {
    if (!onCreatePerson) return
    const person = await onCreatePerson(query.trim())
    if (person) {
      onChange([...selectedIds, person.id])
      setQuery('')
      setOpen(false)
    }
  }

  return (
    <div ref={ref} className="relative">
      <div className={`flex flex-wrap items-center rounded-control border border-control bg-surface focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent ${compact ? 'min-h-7 gap-1 px-1.5 py-0.5' : 'min-h-9 gap-1.5 px-2 py-1'}`}>
        {selected.map(p => (
          <span key={p.id} className={`inline-flex items-center gap-0.5 rounded-full border border-border bg-raised font-medium text-ink ${compact ? 'h-5 pl-1.5 pr-0.5 text-xs' : 'h-6 pl-2 pr-0.5 text-xs'}`}>
            {p.name}
            <button
              type="button"
              onClick={() => remove(p.id)}
              aria-label={`Remove ${p.name}`}
              className="grid size-5 place-items-center rounded-full text-muted hover:text-ink pointer-coarse:size-8"
            >
              <X size={12} aria-hidden="true" />
            </button>
          </span>
        ))}
        <input
          value={query}
          onChange={e => { setQuery(e.target.value); setOpen(true); setMoved(null) }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          role="combobox"
          aria-expanded={menuOpen}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={menuOpen && active >= 0 ? optionId(active) : undefined}
          placeholder={selected.length === 0 ? (compact ? 'Tag people…' : 'Search people…') : ''}
          aria-label="Search people"
          className={`min-w-16 flex-1 border-none bg-transparent text-ink outline-none ${compact ? 'text-xs' : 'text-sm'}`}
        />
      </div>
      {menuOpen && (
        <div
          id={listId}
          role="listbox"
          aria-label="People"
          className="absolute z-dropdown top-full left-0 right-0 mt-1 overflow-hidden rounded-panel border border-border bg-surface shadow-popover"
        >
          {options.map((option, i) => (
            <div
              key={option.kind === 'person' ? option.person.id : 'create'}
              id={optionId(i)}
              role="option"
              aria-selected={i === active}
              onMouseDown={e => e.preventDefault()}
              onMouseEnter={() => setMoved(i)}
              onClick={() => choose(option)}
              className={`w-full cursor-pointer px-3 py-2 text-left text-sm text-ink transition-colors ${option.kind === 'person' ? '' : 'border-t border-border font-medium'} ${i === active ? 'bg-active' : 'hover:bg-active'}`}
            >
              {option.kind === 'person' ? (
                <>
                  {option.person.name}
                  {option.person.upi && <span className="ml-2 text-xs text-muted">{option.person.upi}</span>}
                </>
              ) : (
                <>+ Create "{query.trim()}"</>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
