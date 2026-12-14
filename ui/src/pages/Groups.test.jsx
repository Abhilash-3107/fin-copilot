import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'

const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
const noopToast = () => {}
vi.mock('../contexts/ToastContext.jsx', () => ({
  ToastProvider: ({ children }) => children,
  useToast: () => noopToast,
}))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { MemoryRouter } from '../test/router.jsx'
import Groups from './Groups.jsx'

const GROUPS = [
  { id: 'g1', name: 'Goa Trip', labels: [], note: null, summary: { member_count: 0, settle_up: [] } },
]

const renderGroups = () => render(<PrivacyProvider><MemoryRouter><Groups /></MemoryRouter></PrivacyProvider>)

describe('Groups', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockResolvedValue(GROUPS)
  })

  it('says the list could not load, never "No groups yet", and recovers on Retry', async () => {
    mockApi.get.mockRejectedValue(new TypeError('Failed to fetch'))
    renderGroups()
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your groups.")
    expect(screen.queryByText('No groups yet')).not.toBeInTheDocument()
    mockApi.get.mockResolvedValue(GROUPS)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Goa Trip')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows a refused duplicate beside the create field and clears it on typing', async () => {
    mockApi.post.mockRejectedValue(Object.assign(new Error('You already have a group called "Goa Trip".'), { status: 409 }))
    renderGroups()
    await screen.findByText('Goa Trip')
    const field = screen.getByPlaceholderText('New group name…')
    fireEvent.change(field, { target: { value: 'goa trip' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('You already have a group called "Goa Trip".')
    fireEvent.change(field, { target: { value: 'goa trip 2' } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('has a labelled search and create field and no page title of its own', async () => {
    renderGroups()
    await screen.findByText('Goa Trip')
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument()
    expect(screen.getByRole('searchbox', { name: 'Search groups' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'New group name' })).toBeInTheDocument()
  })

  it('keeps Create off until a name is typed', async () => {
    renderGroups()
    await screen.findByText('Goa Trip')
    const create = screen.getByRole('button', { name: 'Create' })
    expect(create).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox', { name: 'New group name' }), { target: { value: 'Pune' } })
    expect(create).toBeEnabled()
  })

  it('merges an edited group into the list', async () => {
    mockApi.patch.mockResolvedValue({ ...GROUPS[0], name: 'Goa 2026' })
    renderGroups()
    await screen.findByText('Goa Trip')
    fireEvent.click(screen.getByRole('button', { name: 'Edit Goa Trip' }))
    fireEvent.change(screen.getByLabelText('Group name'), { target: { value: 'Goa 2026' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Goa 2026')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText('Goa Trip')).not.toBeInTheDocument())
  })

  it('shows why a delete was refused inside the dialog, which stays open', async () => {
    mockApi.delete.mockRejectedValue(Object.assign(new Error('October 2026 is closed. Reopen it to change this group.'), { status: 409 }))
    renderGroups()
    await screen.findByText('Goa Trip')
    fireEvent.click(screen.getByRole('button', { name: 'Delete group Goa Trip' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('October 2026 is closed. Reopen it to change this group.')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})
