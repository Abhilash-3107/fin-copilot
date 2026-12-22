import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { Routes, Route } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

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
import People from './People.jsx'

function renderPeople(path = '/people') {
  return render(
    <PrivacyProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/people" element={<People />} />
          <Route path="/people/groups" element={<People view="groups" />} />
          <Route path="/transactions" element={<div>Transactions Page</div>} />
        </Routes>
      </MemoryRouter>
    </PrivacyProvider>
  )
}

const PEOPLE = [
  { id: 'p1', name: 'Karabi', upi: 'karabi', relationship: 'sister', balance: 440, balance_by_group: [{ group_id: 'g1', group_name: 'Coorg stay', net: 440 }], stats: { matched: 3, sent: 500, received: 200 } },
  { id: 'p2', name: 'NoMatch', upi: null, relationship: null, balance: 0, balance_by_group: [], stats: { matched: 0, sent: 0, received: 0 } },
]

describe('People', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockResolvedValue(PEOPLE)
  })

  it('shows the balance as the figure, with sent and received as secondary text', async () => {
    renderPeople()
    expect(await screen.findByText(/Karabi owes you/)).toHaveTextContent('Karabi owes you ₹440')
    expect(screen.getByText('3')).toBeInTheDocument()
    expect(screen.getByText((_, el) => el.tagName === 'DIV' && el.textContent === 'Sent ₹500 · Received ₹200')).toBeInTheDocument()
    expect(screen.queryByText(/net/i)).not.toBeInTheDocument()
  })

  it('says Settled for a balance of nothing, and "You owe" for a negative one', async () => {
    mockApi.get.mockResolvedValue([
      { ...PEOPLE[1] },
      { ...PEOPLE[0], id: 'p3', name: 'Ravi', balance: -300, balance_by_group: [] },
    ])
    renderPeople()
    expect(await screen.findByText(/You owe Ravi/)).toHaveTextContent('You owe Ravi ₹300')
    expect(screen.getByText('Settled')).toBeInTheDocument()
  })

  it('opens a person to the groups their balance is made of, each a link to the group', async () => {
    renderPeople()
    fireEvent.click(await screen.findByRole('button', { name: 'Open Karabi' }))
    const dialog = await screen.findByRole('dialog', { name: 'Karabi' })
    expect(within(dialog).getAllByText(/Karabi owes you/)[0]).toHaveTextContent('Karabi owes you ₹440')
    expect(within(dialog).getByRole('link', { name: 'Coorg stay' })).toHaveAttribute('href', '/people/groups?group=g1')
    expect(within(dialog).getByText(/^owes you/)).toHaveTextContent('owes you ₹440')
    expect(within(dialog).getByRole('button', { name: /3 payments in the ledger/ })).toBeInTheDocument()
  })

  it('lists a name that is only a tag read-only, with its balance and no way to edit or delete it', async () => {
    mockApi.get.mockResolvedValue([
      ...PEOPLE,
      { id: 'tag:Alice', name: 'Alice', tag_only: true, upi: null, relationship: null, balance: 150, balance_by_group: [{ group_id: 'g2', group_name: 'Dinner', net: 150 }], stats: { matched: 0, sent: 0, received: 0 } },
    ])
    renderPeople()
    expect(await screen.findByText(/Alice owes you/)).toHaveTextContent('Alice owes you ₹150')
    expect(screen.queryByRole('button', { name: 'Delete Alice' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Relationship for Alice' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open Alice' }))
    const dialog = await screen.findByRole('dialog', { name: 'Alice' })
    expect(within(dialog).getByRole('link', { name: 'Dinner' })).toBeInTheDocument()
  })

  it('keeps focus on the link pressed when the view changes, and the Groups view keeps its count', async () => {
    mockApi.get.mockImplementation(path => Promise.resolve(path.startsWith('/groups') ? [{ id: 'g1', name: 'Goa', labels: [], summary: { member_count: 0, settle_up: [] } }] : PEOPLE))
    renderPeople()
    await screen.findByText('Karabi')
    // The count reaches the header a render after the list: wait for it.
    expect(await screen.findByText('2 people')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Groups' })
    link.focus()
    fireEvent.click(link)
    expect(await screen.findByText('Goa')).toBeInTheDocument()
    expect(await screen.findByText('1 group')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Groups' })).toHaveFocus()
  })

  it('switches between People and Groups with links, and keeps one h1', async () => {
    renderPeople()
    await screen.findByText('Karabi')
    const nav = screen.getByRole('navigation', { name: 'People views' })
    expect(within(nav).getByRole('link', { name: 'People' })).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('link', { name: 'Groups' })).toHaveAttribute('href', '/people/groups')
    fireEvent.click(within(nav).getByRole('link', { name: 'Groups' }))
    expect(await screen.findByRole('searchbox', { name: 'Search groups' })).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(document.title).toBe('Groups - Finance Copilot')
    expect(screen.getByRole('link', { name: 'Groups' })).toHaveAttribute('aria-current', 'page')
  })

  it('offers Landlord and shows a relationship the list does not know', async () => {
    mockApi.get.mockResolvedValue([
      { id: 'p5', name: 'Amit', upi: 'amit', relationship: 'landlord', balance: 0, balance_by_group: [], stats: { matched: 1, sent: 100, received: 0 } },
      { id: 'p6', name: 'Zoya', upi: 'zoya', relationship: 'cousin', balance: 0, balance_by_group: [], stats: { matched: 1, sent: 100, received: 0 } },
    ])
    renderPeople()
    await waitFor(() => expect(screen.getByText('Amit')).toBeInTheDocument())
    const [amit, zoya] = screen.getAllByRole('combobox').filter(el => el.closest('tr'))
    expect(amit).toHaveValue('landlord')
    expect(zoya).toHaveValue('cousin')
  })

  it('editing the match sends only the match, so the relationship is left alone', async () => {
    mockApi.patch.mockResolvedValue({ ...PEOPLE[0], upi: 'karabi.b' })
    renderPeople()
    await waitFor(() => expect(screen.getByText('Karabi')).toBeInTheDocument())
    fireEvent.click(screen.getByText('karabi'))
    const box = screen.getByPlaceholderText('To help us better match')
    fireEvent.change(box, { target: { value: 'karabi.b' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/people/p1', { upi: 'karabi.b' }))
  })

  it('changing the relationship sends only the relationship', async () => {
    mockApi.patch.mockResolvedValue({ ...PEOPLE[0], relationship: 'friend' })
    renderPeople()
    await waitFor(() => expect(screen.getByText('Karabi')).toBeInTheDocument())
    const [select] = screen.getAllByRole('combobox').filter(el => el.closest('tr'))
    fireEvent.change(select, { target: { value: 'friend' } })
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/people/p1', { relationship: 'friend' }))
  })

  it('states what the figures count and over what period', async () => {
    renderPeople()
    await waitFor(() => expect(screen.getByText('Karabi')).toBeInTheDocument())
    expect(screen.getByRole('columnheader', { name: 'Balance' })).toBeInTheDocument()
    expect(screen.getByText(/Sent and Received are all the money/)).toBeInTheDocument()
    expect(screen.queryByText('Net')).not.toBeInTheDocument()
  })

  it('colours what you owe as a warning and what is owed to you as money in', async () => {
    mockApi.get.mockResolvedValue([
      PEOPLE[0],
      { ...PEOPLE[0], id: 'p3', name: 'Ravi', balance: -300, balance_by_group: [] },
    ])
    renderPeople()
    const owed = await screen.findByText(/Karabi owes you/)
    expect(owed).toHaveTextContent('Karabi owes you ₹440')
    expect(owed.className).toMatch(/positive/)
    const owe = screen.getByText(/You owe Ravi/)
    expect(owe).toHaveTextContent('You owe Ravi ₹300')
    expect(owe.className).toMatch(/warning/)
  })

  it('says Settled for a balance under half a rupee, never "₹0"', async () => {
    mockApi.get.mockResolvedValue([
      { ...PEOPLE[0], balance: 0.3, balance_by_group: [] },
      { ...PEOPLE[1], id: 'p4', name: 'Flat', balance: 0 },
    ])
    renderPeople()
    await waitFor(() => expect(screen.getByText('Flat')).toBeInTheDocument())
    expect(screen.getAllByText('Settled')).toHaveLength(2)
    expect(screen.queryByText(/owes you/)).not.toBeInTheDocument()
  })

  it('uses plain hyphens, not em dashes, for empty cells', async () => {
    renderPeople()
    await waitFor(() => expect(screen.getByText('NoMatch')).toBeInTheDocument())
    expect(document.body.textContent).not.toContain('\u2014')
  })

  it('names the page: one h1, the tab, a table with named columns', async () => {
    renderPeople()
    const table = await screen.findByRole('table', { name: 'People' })
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(document.title).toBe('People - Finance Copilot')
    expect(within(table).getAllByRole('columnheader').map(h => h.textContent)).toEqual([
      'Name', 'Balance', 'Payments', 'Statement match', 'Relationship', 'Actions',
    ])
    expect(within(table).getByRole('rowheader', { name: 'Karabi' })).toBeInTheDocument()
  })

  it('reaches the match, the payments and delete from the keyboard, each with a name', async () => {
    renderPeople()
    await screen.findByText('Karabi')
    expect(screen.getByRole('button', { name: 'Edit statement match for Karabi' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'View 3 payments for Karabi' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete Karabi' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Relationship for Karabi' })).toHaveValue('sister')
  })

  it('moves focus to the match field when editing starts, and Escape closes it without saving', async () => {
    renderPeople()
    await screen.findByText('Karabi')
    fireEvent.click(screen.getByRole('button', { name: 'Edit statement match for Karabi' }))
    const field = await screen.findByRole('textbox', { name: 'Statement match for Karabi' })
    await waitFor(() => expect(field).toHaveFocus())
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Statement match for Karabi' })).not.toBeInTheDocument()
    expect(mockApi.patch).not.toHaveBeenCalled()
  })

  it('explains the columns in words under the table', async () => {
    renderPeople()
    await screen.findByText('Karabi')
    expect(screen.getByText('What the columns mean')).toBeInTheDocument()
    expect(screen.getByText(/They are context, not a balance/)).toBeInTheDocument()
  })

  it('counts people with the right plural', async () => {
    mockApi.get.mockResolvedValue([PEOPLE[0]])
    renderPeople()
    expect(await screen.findByText('1 person')).toBeInTheDocument()
  })

  it('clicks the matched count through to filtered transactions', async () => {
    renderPeople()
    await waitFor(() => expect(screen.getByText('Karabi')).toBeInTheDocument())
    fireEvent.click(screen.getByText('3'))
    await waitFor(() => expect(screen.getByText('Transactions Page')).toBeInTheDocument())
  })

  it('opens the add-person modal instead of an inline form', async () => {
    renderPeople()
    await waitFor(() => expect(screen.getByText('Karabi')).toBeInTheDocument())
    // No modal heading until the trigger is clicked.
    expect(screen.queryByText('Add a person')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Add person/i }))
    expect(screen.getByText('Add a person')).toBeInTheDocument()
  })
})

describe('People when the API fails', () => {
  it('says the list could not load, never "No people yet", and recovers on Retry', async () => {
    mockApi.get.mockRejectedValue(new TypeError('Failed to fetch'))
    renderPeople()
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your people.")
    expect(screen.queryByText('No people yet')).not.toBeInTheDocument()
    mockApi.get.mockResolvedValue(PEOPLE)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Karabi')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('People duplicates', () => {
  it('shows the refusal inside the add dialog and keeps it open', async () => {
    mockApi.get.mockResolvedValue(PEOPLE)
    mockApi.post.mockRejectedValue(Object.assign(new Error('You already have Karabi with the match "karabi".'), { status: 409 }))
    renderPeople()
    await screen.findByText('Karabi')
    fireEvent.click(screen.getByRole('button', { name: /Add person/i }))
    const dialog = screen.getByRole('dialog', { name: 'Add a person' })
    fireEvent.change(within(dialog).getByPlaceholderText('e.g. Karabi'), { target: { value: 'Karabi' } })
    fireEvent.change(within(dialog).getByPlaceholderText(/UPI id or name/), { target: { value: 'karabi' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add person' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('You already have Karabi with the match "karabi".')
    expect(screen.getByRole('dialog', { name: 'Add a person' })).toBeInTheDocument()
    // Typing again clears the message.
    fireEvent.change(within(dialog).getByPlaceholderText('e.g. Karabi'), { target: { value: 'Karabi B' } })
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
  })
})
