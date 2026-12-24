import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
const noopToast = vi.fn()
vi.mock('../contexts/ToastContext.jsx', () => ({ useToast: () => noopToast }))

import CategorySettings from './CategorySettings.jsx'

const CATS = [
  { id: 'food', name: 'Food', parent_id: null },
  { id: 'cafe', name: 'Cafes', parent_id: 'food' },
  { id: 'rest', name: 'Restaurants', parent_id: 'food' },
]

describe('CategorySettings when a reload fails after a change', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.post.mockResolvedValue({ moved: 2 })
  })

  it('says the list may be out of date, with Retry, instead of silently showing the old one', async () => {
    let failing = false
    mockApi.get.mockImplementation(path => {
      if (failing) return Promise.reject(new TypeError('Failed to fetch'))
      return Promise.resolve(path === '/categories' ? CATS : { duplicates: [], orphans: [] })
    })
    render(<CategorySettings />)
    expect(await screen.findByText('Cafes')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    failing = true
    fireEvent.click(screen.getAllByRole('button', { name: /^Merge .* into another subcategory$/ })[0])
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'rest' } })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load your categories.")

    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })
})

describe('CategorySettings controls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? CATS : { duplicates: [], orphans: [] }))
    mockApi.post.mockResolvedValue({})
    mockApi.patch.mockResolvedValue({})
  })

  it('names every subcategory action and shows it without a hover, so a keyboard or a touch screen can reach it', async () => {
    render(<CategorySettings />)
    await screen.findByText('Cafes')
    // Not hidden until hovered: nothing in the row carries an opacity of zero.
    const rename = screen.getByRole('button', { name: 'Rename Cafes' })
    expect(rename.className).not.toMatch(/opacity-0/)
    expect(rename.parentElement.className).not.toMatch(/opacity-0/)
    expect(screen.getByRole('button', { name: 'Merge Cafes into another subcategory' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add a subcategory to Food' })).toBeInTheDocument()
  })

  it('renames in place with a named field and named save and cancel buttons, and Escape cancels', async () => {
    render(<CategorySettings />)
    await screen.findByText('Cafes')
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cafes' }))
    const field = screen.getByRole('textbox', { name: 'New name for Cafes' })
    expect(field).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Save name' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel rename' })).toBeInTheDocument()
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'New name for Cafes' })).not.toBeInTheDocument()
  })

  it('says which subcategory was renamed, and to what', async () => {
    mockApi.patch.mockResolvedValue({ change_id: 'c1' })
    render(<CategorySettings />)
    await screen.findByText('Cafes')
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cafes' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'New name for Cafes' }), { target: { value: 'R1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }))
    await waitFor(() => expect(noopToast.mock.calls.at(-1)?.[0]).toBe('Renamed Cafes to R1'))
  })

  it('says which subcategory was merged into which', async () => {
    mockApi.post.mockResolvedValue({ moved: 2, change_id: 'c1' })
    render(<CategorySettings />)
    await screen.findByText('Cafes')
    fireEvent.click(screen.getByRole('button', { name: 'Merge Cafes into another subcategory' }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'rest' } })
    await waitFor(() => expect(noopToast.mock.calls.at(-1)?.[0]).toBe('Merged "Cafes" into "Restaurants" - 2 transactions moved'))
  })
})
