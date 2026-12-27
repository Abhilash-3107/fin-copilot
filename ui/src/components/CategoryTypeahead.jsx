import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { categoryOptions, labelOf, matchCategories } from '../lib/categoryOptions.js'
import { Input, Kbd } from './ui'

// A dropdown over every category and subcategory, as a combobox. It opens on a click, on
// the keyboard focusing it (the "/" shortcut) and on the arrow down, and lists the whole
// tree grouped by category. Typing narrows the list to what matches, the arrow keys move
// through it, Enter picks and Escape gives the keyboard back. When nothing matches what was
// typed, it can be created: as a category, or as a subcategory of the one being chosen.
// `inline` puts the list under the box in the flow, for a container that scrolls.
export default function CategoryTypeahead({
  tree, chosenCategory, chosenSubcategory = null, onPick, onCreate, onDone, inputRef, label = 'Another category',
  inline = false,
}) {
  const listId = useId()
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [listOpen, setListOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const input = useRef(null)
  const listRef = useRef(null)

  const options = useMemo(() => categoryOptions(tree), [tree])
  const name = query.trim()

  // Every choice in the order it is listed. With nothing typed it is the whole tree, a
  // category and then its subcategories; typed, the best matches, or a way to create the name.
  const choices = useMemo(() => {
    if (!name) return options.map(option => ({ kind: 'pick', option, label: labelOf(option) }))
    const found = matchCategories(options, name).map(option => ({ kind: 'pick', option, label: labelOf(option) }))
    // Creating is for a name nothing matches: next to real matches it is only clutter.
    if (found.length > 0) return found
    // Before the categories are here, nothing says that the name is new.
    if (tree.length === 0) return []
    const parent = tree.find(c => !c.parent_id && c.name === chosenCategory)
    return [
      { kind: 'category', name, label: `Create category "${name}"` },
      ...(parent ? [{ kind: 'subcategory', name, parent, label: `Create "${name}" in ${parent.name}` }] : []),
    ]
  }, [name, options, tree, chosenCategory])

  const open = listOpen && !busy && choices.length > 0
  const current = Math.min(active, Math.max(choices.length - 1, 0))
  const grouped = !name

  // The list is as tall as the room below it: it never runs past the bottom edge of the screen.
  useLayoutEffect(() => {
    const list = listRef.current
    if (!open || !list) return
    // In the flow it is brought into sight in whatever scrolls around it.
    if (inline) {
      input.current?.scrollIntoView?.({ block: 'start' })
      return
    }
    const room = window.innerHeight - list.getBoundingClientRect().top - 12
    list.style.maxHeight = `${Math.max(160, Math.min(288, room))}px`
  }, [open, name, inline])

  // Keep the highlighted row in view as the arrows move through a long list.
  useEffect(() => {
    if (open) listRef.current?.querySelector(`[id="${listId}-${current}"]`)?.scrollIntoView?.({ block: 'nearest' })
  }, [open, current, listId])

  // Opening with nothing typed starts on the category already chosen, so the list opens where the answer is.
  function openList() {
    if (listOpen) return
    const at = name ? -1 : choices.findIndex(c => c.kind === 'pick' && isChosen(c.option))
    setActive(Math.max(at, 0))
    setListOpen(true)
    // On a touch screen the field may sit low on the card: bring it to the top so the list has room below it.
    if (window.matchMedia?.('(pointer: coarse)').matches) input.current?.scrollIntoView?.({ block: 'start' })
  }

  function setInput(node) {
    input.current = node
    if (typeof inputRef === 'function') inputRef(node)
    else if (inputRef) inputRef.current = node
  }

  function finish() {
    setQuery('')
    setActive(0)
    setListOpen(false)
    onDone?.()
  }

  async function choose(choice) {
    if (!choice || busy) return
    if (choice.kind === 'pick') {
      onPick(choice.option)
      finish()
      return
    }
    setBusy(true)
    const created = await onCreate(choice.kind === 'subcategory' ? choice.parent.id : null, choice.name)
    setBusy(false)
    if (created) finish()
  }

  function onKeyDown(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) { openList(); return }
      if (choices.length) setActive((current + (e.key === 'ArrowDown' ? 1 : choices.length - 1)) % choices.length)
    } else if (e.key === 'Enter') {
      // The Enter that confirms an input-method composition is not a pick.
      if (e.nativeEvent?.isComposing || e.isComposing) return
      e.preventDefault()
      if (open) choose(choices[current])
    } else if (e.key === 'Escape') {
      e.preventDefault()
      finish()
    }
  }

  function toggleFromChevron() {
    if (open) { setListOpen(false); return }
    input.current?.focus()
    openList()
  }

  const isChosen = option => option.category === chosenCategory && (option.subcategory ?? null) === (chosenSubcategory || null)

  function row(choice, i) {
    const pick = choice.kind === 'pick'
    const chosen = pick && isChosen(choice.option)
    const sub = pick && grouped && choice.option.subcategory
    return (
      <li
        key={choice.label}
        id={`${listId}-${i}`}
        role="option"
        aria-label={sub ? choice.label : undefined}
        aria-selected={i === current}
        data-chosen={chosen ? 'true' : undefined}
        // Keep the input focused through the click, so a pick does not blur it first.
        onMouseDown={e => e.preventDefault()}
        onClick={() => choose(choice)}
        className={`flex min-h-9 cursor-pointer items-center gap-2 py-1.5 pr-3 text-sm text-ink pointer-coarse:min-h-11 ${sub ? 'pl-7' : 'pl-3'} ${i === current ? 'bg-active' : 'hover:bg-hover'} ${pick && !sub ? 'font-medium' : ''} ${pick ? '' : 'font-medium'}`}
      >
        <span className="min-w-0 flex-1">{sub ? choice.option.subcategory : choice.label}</span>
        {chosen && <Check size={14} aria-hidden="true" className="shrink-0 text-muted" />}
      </li>
    )
  }

  // Grouped, each category and its subcategories sit in a group the list announces by name.
  const groups = grouped
    ? options.filter(o => !o.subcategory).map(root => ({
      category: root.category,
      rows: choices.map((choice, i) => ({ choice, i })).filter(({ choice }) => choice.option.category === root.category),
    }))
    : null

  return (
    <div className="relative">
      <Input
        ref={setInput}
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open ? `${listId}-${current}` : undefined}
        autoComplete="off"
        value={query}
        disabled={busy}
        placeholder={label}
        maxLength={60}
        onChange={e => { setQuery(e.target.value); setActive(0); setListOpen(true) }}
        onFocus={openList}
        onClick={openList}
        onBlur={() => setListOpen(false)}
        onKeyDown={onKeyDown}
        className={inline ? 'scroll-mt-1 pr-16' : 'pr-16'}
      />
      {!inline && <span className="pointer-events-none absolute right-9 top-1/2 -translate-y-1/2 pointer-coarse:hidden"><Kbd>/</Kbd></span>}
      <button
        type="button"
        tabIndex={-1}
        aria-label="Show all categories"
        aria-expanded={open}
        aria-controls={listId}
        disabled={busy}
        // The input keeps the focus, so the list does not close under the click.
        onMouseDown={e => e.preventDefault()}
        onClick={toggleFromChevron}
        // Over the box alone: an inline list makes the whole taller than the box.
        className="absolute right-1 top-[1.375rem] flex size-8 -translate-y-1/2 items-center justify-center rounded-control text-muted hover:text-ink pointer-coarse:size-11"
      >
        <ChevronDown size={16} aria-hidden="true" className={open ? 'rotate-180' : ''} />
      </button>
      {open && (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={grouped ? 'All categories' : 'Matching categories'}
          className={inline
            ? 'mt-1 max-h-40 overflow-y-auto rounded-panel border border-border bg-surface py-1'
            : 'absolute z-dropdown left-0 right-0 mt-1 max-h-[min(18rem,calc(100dvh-8rem))] overflow-y-auto rounded-panel border border-border bg-surface py-1 shadow-popover'}
        >
          {groups
            ? groups.map(group => (
              <li key={group.category} role="group" aria-label={group.category}>
                <ul role="presentation">{group.rows.map(({ choice, i }) => row(choice, i))}</ul>
              </li>
            ))
            : choices.map((choice, i) => row(choice, i))}
        </ul>
      )}
    </div>
  )
}
