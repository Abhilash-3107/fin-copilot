import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import CategoryTypeahead from './CategoryTypeahead.jsx'

const TREE = [
  { id: 1, name: 'Food & Dining', parent_id: null },
  { id: 2, name: 'Transport', parent_id: null },
  { id: 4, name: 'Groceries', parent_id: 1 },
  { id: 5, name: 'Cafes', parent_id: 1 },
  { id: 6, name: 'Fuel', parent_id: 2 },
]

function setup(props = {}) {
  const handlers = { onPick: vi.fn(), onCreate: vi.fn().mockResolvedValue(true), onDone: vi.fn() }
  render(<CategoryTypeahead tree={TREE} chosenCategory="" {...handlers} {...props} />)
  return { ...handlers, user: userEvent.setup(), box: screen.getByRole('combobox', { name: 'Another category' }) }
}

describe('CategoryTypeahead', () => {
  it('on a touch screen brings the field to the top when the list opens, so the list fits above the bottom edge', async () => {
    window.matchMedia = query => ({ matches: query === '(pointer: coarse)', addEventListener() {}, removeEventListener() {} })
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    try {
      const { user, box } = setup()
      await user.click(box)
      expect(scroll).toHaveBeenCalledWith({ block: 'start' })
      expect(screen.getByRole('listbox').className).toMatch(/dvh/)
    } finally {
      delete window.matchMedia
      delete Element.prototype.scrollIntoView
    }
  })

  it('creates nothing while the categories are still on their way, and matches the words once they are here', async () => {
    const handlers = { onPick: vi.fn(), onCreate: vi.fn().mockResolvedValue(true) }
    const user = userEvent.setup()
    const { rerender } = render(<CategoryTypeahead tree={[]} chosenCategory="" {...handlers} />)
    await user.type(screen.getByRole('combobox'), 'groc{Enter}')
    expect(handlers.onCreate).not.toHaveBeenCalled()
    expect(screen.queryByRole('option')).toBeNull()
    rerender(<CategoryTypeahead tree={TREE} chosenCategory="" {...handlers} />)
    await user.keyboard('{Enter}')
    expect(handlers.onPick).toHaveBeenCalledWith({ category: 'Food & Dining', subcategory: 'Groceries' })
    expect(handlers.onCreate).not.toHaveBeenCalled()
  })

  it('caps the list to the room left below it', async () => {
    const real = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function rect() {
      return this.getAttribute('role') === 'listbox' ? { top: window.innerHeight - 200 } : real.call(this)
    }
    try {
      const { user, box } = setup()
      await user.click(box)
      expect(screen.getByRole('listbox').style.maxHeight).toBe('188px')
    } finally {
      Element.prototype.getBoundingClientRect = real
    }
  })

  it('with a mouse leaves the page where it is when the list opens', async () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    try {
      const { user, box } = setup()
      await user.click(box)
      expect(scroll).not.toHaveBeenCalledWith({ block: 'start' })
    } finally {
      delete Element.prototype.scrollIntoView
    }
  })

  it('ignores the Enter that confirms an input-method composition', async () => {
    const { user, box, onPick } = setup()
    await user.type(box, 'gro')
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true })
    expect(onPick).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onPick).toHaveBeenCalled()
  })

  it('shows nothing until something is typed', () => {
    setup()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('finds a subcategory from a few letters, with its category', async () => {
    const { user, box } = setup()
    await user.type(box, 'gro')
    expect(screen.getByRole('option', { name: 'Food & Dining > Groceries' })).toBeInTheDocument()
  })

  it('picks the top match with Enter and hands the keyboard back', async () => {
    const { user, box, onPick, onDone } = setup()
    await user.type(box, 'gro{Enter}')
    expect(onPick).toHaveBeenCalledWith({ category: 'Food & Dining', subcategory: 'Groceries' })
    expect(onDone).toHaveBeenCalled()
    expect(box).toHaveValue('')
  })

  it('moves through the matches with the arrow keys', async () => {
    const { user, box, onPick } = setup()
    await user.type(box, 'f')
    await user.keyboard('{ArrowDown}{Enter}')
    expect(onPick).toHaveBeenCalledOnce()
    expect(onPick.mock.calls[0][0]).not.toEqual({ category: 'Food & Dining', subcategory: null })
  })

  it('marks the active option for assistive technology', async () => {
    const { user, box } = setup()
    await user.type(box, 'gro')
    const option = screen.getByRole('option', { name: 'Food & Dining > Groceries' })
    expect(option).toHaveAttribute('aria-selected', 'true')
    expect(box).toHaveAttribute('aria-activedescendant', option.id)
  })

  it('closes on Escape without picking', async () => {
    const { user, box, onPick, onDone } = setup()
    await user.type(box, 'gro{Escape}')
    expect(onPick).not.toHaveBeenCalled()
    expect(onDone).toHaveBeenCalled()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('picks with the mouse too', async () => {
    const { user, box, onPick } = setup()
    await user.type(box, 'fuel')
    await user.click(screen.getByRole('option', { name: 'Transport > Fuel' }))
    expect(onPick).toHaveBeenCalledWith({ category: 'Transport', subcategory: 'Fuel' })
  })

  it('offers to create a category that does not exist', async () => {
    const { user, box, onCreate } = setup()
    await user.type(box, 'Pets{Enter}')
    expect(onCreate).toHaveBeenCalledWith(null, 'Pets')
  })

  it('offers a subcategory of the category being chosen', async () => {
    const { user, box, onCreate } = setup({ chosenCategory: 'Transport' })
    await user.type(box, 'Parking')
    await user.click(screen.getByRole('option', { name: 'Create "Parking" in Transport' }))
    expect(onCreate).toHaveBeenCalledWith(2, 'Parking')
  })

  it('does not offer to create next to a real match', async () => {
    const { user, box } = setup()
    await user.type(box, 'Fuel')
    expect(screen.queryByRole('option', { name: /Create/ })).not.toBeInTheDocument()
    await user.clear(box)
    await user.type(box, 'gro')
    expect(screen.queryByRole('option', { name: /Create/ })).not.toBeInTheDocument()
  })

  it('stays open with the typed name when creating fails', async () => {
    const { user, box } = setup({ onCreate: vi.fn().mockResolvedValue(false) })
    await user.type(box, 'Pets{Enter}')
    expect(box).toHaveValue('Pets')
  })

  describe('as a dropdown', () => {
    it('opens on click with the whole tree grouped by category, nothing typed', async () => {
      const { user, box } = setup()
      expect(box).toHaveAttribute('aria-expanded', 'false')
      await user.click(box)
      expect(box).toHaveAttribute('aria-expanded', 'true')
      const list = screen.getByRole('listbox')
      expect(screen.getAllByRole('group', { name: /./ }).map(g => g.getAttribute('aria-label'))).toEqual(['Food & Dining', 'Transport'])
      expect(within(list).getAllByRole('option').map(o => o.getAttribute('aria-label') ?? o.textContent)).toEqual([
        'Food & Dining', 'Food & Dining > Groceries', 'Food & Dining > Cafes', 'Transport', 'Transport > Fuel',
      ])
    })

    it('opens when the keyboard focuses it', () => {
      const { box } = setup()
      act(() => box.focus())
      expect(screen.getByRole('listbox')).toBeInTheDocument()
    })

    it('opens with the arrow down once it was closed with Escape, and Escape hands the keyboard back', async () => {
      const { user, box, onDone } = setup()
      await user.click(box)
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
      expect(onDone).toHaveBeenCalled()
      await user.keyboard('{ArrowDown}')
      expect(screen.getByRole('listbox')).toBeInTheDocument()
    })

    it('opens from the chevron button, and the chevron closes it again', async () => {
      const { user } = setup()
      const chevron = screen.getByRole('button', { name: 'Show all categories' })
      expect(chevron).toHaveAttribute('aria-expanded', 'false')
      await user.click(chevron)
      expect(screen.getByRole('listbox')).toBeInTheDocument()
      expect(screen.getByRole('combobox', { name: 'Another category' })).toHaveFocus()
      await user.click(screen.getByRole('button', { name: 'Show all categories' }))
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    })

    it('picks from the whole list with the arrows and Enter, without typing', async () => {
      const { user, box, onPick } = setup()
      await user.click(box)
      await user.keyboard('{ArrowDown}{Enter}')
      expect(onPick).toHaveBeenCalledWith({ category: 'Food & Dining', subcategory: 'Groceries' })
    })

    it('picks a whole category from its heading row', async () => {
      const { user, box, onPick } = setup()
      await user.click(box)
      await user.click(screen.getByRole('option', { name: 'Transport' }))
      expect(onPick).toHaveBeenCalledWith({ category: 'Transport', subcategory: null })
    })

    it('goes back to filtering as soon as something is typed, and to the whole tree when it is cleared', async () => {
      const { user, box } = setup()
      await user.click(box)
      await user.type(box, 'fuel')
      expect(screen.getAllByRole('option')).toHaveLength(1)
      await user.clear(box)
      expect(screen.getAllByRole('option')).toHaveLength(5)
    })

    it('closes when focus leaves', async () => {
      const { user, box } = setup()
      await user.click(box)
      await user.tab()
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    })

    it('marks the category and subcategory already chosen', async () => {
      const { user, box } = setup({ chosenCategory: 'Transport', chosenSubcategory: 'Fuel' })
      await user.click(box)
      expect(screen.getByRole('option', { name: 'Transport > Fuel' })).toHaveAttribute('data-chosen', 'true')
      expect(screen.getByRole('option', { name: 'Transport' })).not.toHaveAttribute('data-chosen')
    })

    it('opens on the category already chosen, so Enter keeps it', async () => {
      const { user, box, onPick } = setup({ chosenCategory: 'Transport', chosenSubcategory: 'Fuel' })
      await user.click(box)
      expect(box).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'Transport > Fuel' }).id)
      await user.keyboard('{Enter}')
      expect(onPick).toHaveBeenCalledWith({ category: 'Transport', subcategory: 'Fuel' })
    })

    it('never lists Uncategorized', async () => {
      const { user, box } = setup({ tree: [...TREE, { id: 9, name: 'Uncategorized', parent_id: null }] })
      await user.click(box)
      expect(screen.queryByRole('option', { name: 'Uncategorized' })).not.toBeInTheDocument()
    })
  })
})
