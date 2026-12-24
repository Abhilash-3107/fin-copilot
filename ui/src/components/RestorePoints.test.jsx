import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi, toast, reload } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn() }, toast: vi.fn(), reload: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
vi.mock('../contexts/ToastContext.jsx', () => ({
  ToastProvider: ({ children }) => children, useToast: () => toast, reloadWithToast: reload,
}))

import RestorePoints from './RestorePoints.jsx'

const POINT = {
  id: '20261224-100000-000000', created_at: '2026-12-24 10:00:00', label: 'Before deleting Kotak - Oct 2026',
  statements: 2, payments: 120,
}
const change = (id, at, status = 'applied') => ({ id, created_at: at, status })
let points, changes
beforeEach(() => {
  vi.clearAllMocks()
  points = [POINT]
  changes = [change('c', '2026-12-24 11:00:00'), change('b', '2026-12-24 10:30:00', 'reverted'),
    change('d', '2026-12-24 10:00:00'), change('a', '2026-12-24 09:00:00')]
  mockApi.get.mockImplementation(path => Promise.resolve(path === '/data/restore-points' ? points : changes))
  mockApi.post.mockResolvedValue({})
})

const ask = async () => userEvent.click(await screen.findByRole('button', { name: /^Go back to this/ }))

describe('restore points', () => {
  it('lists when, what for and how much', async () => {
    render(<RestorePoints />)
    const row = (await screen.findByText(POINT.label)).closest('li')
    expect(row).toHaveTextContent('2 statements, 120 transactions')
    expect(row).toHaveTextContent('24 Dec 2026')
  })

  it('says how many changes made since would be lost, and that today is saved first', async () => {
    render(<RestorePoints />)
    await ask()
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('2 changes you made since then will be lost')
    expect(dialog).toHaveTextContent('saved first')
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('does not count the deletion the point was saved for', async () => {
    points = [{ ...POINT, reason: 'delete_statement' }]
    changes = [change('b', '2026-12-24 10:30:00'), change('del', '2026-12-24 10:00:01'), change('a', '2026-12-24 09:00:00')]
    render(<RestorePoints />)
    await ask()
    expect(await screen.findByRole('dialog')).toHaveTextContent('1 change you made since then')
  })

  it('counts across pages', async () => {
    const page = Array.from({ length: 200 }, (_, i) => change(`p${i}`, '2026-12-24 12:00:00'))
    mockApi.get.mockImplementation(path => Promise.resolve(
      path === '/data/restore-points' ? points : path.includes('before=p199') ? changes : page))
    render(<RestorePoints />)
    await ask()
    expect(await screen.findByRole('dialog')).toHaveTextContent('202 changes you made since then')
  })

  it('goes back on confirm and reloads', async () => {
    render(<RestorePoints />)
    await ask()
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Go back' }))
    expect(mockApi.post).toHaveBeenCalledWith(`/data/restore-points/${POINT.id}/restore`)
    await waitFor(() => expect(reload).toHaveBeenCalledWith(expect.stringMatching(/^Gone back to 24 Dec 2026/), 'success'))
  })

  it('says why when it is refused', async () => {
    mockApi.post.mockRejectedValue(Object.assign(new Error('Finance Copilot is busy.'), { status: 409 }))
    render(<RestorePoints />)
    await ask()
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Go back' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Couldn't go back. Finance Copilot is busy.", 'error', { duration: 0 }))
  })

  it('has words for none, and for a list that did not load', async () => {
    points = []
    render(<RestorePoints />)
    expect(await screen.findByText('No restore points yet')).toBeInTheDocument()
  })

  it('offers Retry when the list did not load', async () => {
    mockApi.get.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }))
    render(<RestorePoints />)
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(POINT.label)).toBeInTheDocument()
  })
})
