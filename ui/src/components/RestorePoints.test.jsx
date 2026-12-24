import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, within, waitFor, act } from '@testing-library/react'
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
let points, lost
beforeEach(() => {
  vi.clearAllMocks()
  points = [POINT]
  lost = () => Promise.resolve({ changes: 2 })
  mockApi.get.mockImplementation(path => (path === '/data/restore-points' ? Promise.resolve(points) : lost(path)))
  mockApi.post.mockResolvedValue({})
})

const ask = async () => userEvent.click(await screen.findByRole('button', { name: /^Go back to this/ }))
const opened = async () => {
  render(<RestorePoints />)
  await ask()
  return screen.findByRole('dialog')
}
const ALSO = 'along with statements added, categorising done and settings changed since.'

describe('restore points', () => {
  it('lists when, what for and how much, and counts nothing until asked', async () => {
    render(<RestorePoints />)
    const row = (await screen.findByText(POINT.label)).closest('li')
    expect(row).toHaveTextContent('2 statements, 120 transactions')
    expect(row).toHaveTextContent('24 Dec 2026')
    expect(mockApi.get).toHaveBeenCalledTimes(1)
  })

  it('asks for the one point, and says how many changes would be lost', async () => {
    const dialog = await opened()
    expect(mockApi.get).toHaveBeenLastCalledWith(`/data/restore-points/${POINT.id}/lost`)
    await waitFor(() => expect(dialog).toHaveTextContent(`2 changes you made since then will be lost, ${ALSO}`))
    expect(dialog).toHaveTextContent('saved first')
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('says there are none only when that is known', async () => {
    lost = () => Promise.resolve({ changes: 0 })
    const dialog = await opened()
    await waitFor(() => expect(dialog).toHaveTextContent('You have made no changes since then'))
  })

  it.each([
    ['cannot be known', () => Promise.resolve({ changes: null })],
    ['could not be asked', () => Promise.reject(Object.assign(new Error('boom'), { status: 500 }))],
  ])('says they will be lost when the number %s', async (_name, answer) => {
    lost = answer
    const dialog = await opened()
    await waitFor(() => expect(dialog).toHaveTextContent(`Changes you made since then will be lost, ${ALSO}`))
    expect(dialog).not.toHaveTextContent('no changes')
    expect(within(dialog).getByRole('button', { name: 'Go back' })).toBeEnabled()
  })

  it('waits while it counts', async () => {
    let answer
    lost = () => new Promise(resolve => { answer = resolve })
    const dialog = await opened()
    expect(dialog).toHaveTextContent('Counting the changes you made since then')
    const go = within(dialog).getByRole('button', { name: 'Go back' })
    expect(go).toBeDisabled()
    await act(async () => answer({ changes: 1 }))
    expect(go).toBeEnabled()
    expect(dialog).toHaveTextContent('1 change you made since then will be lost')
  })

  it('goes back on confirm and reloads', async () => {
    render(<RestorePoints />)
    await ask()
    const go = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Go back' })
    await waitFor(() => expect(go).toBeEnabled())
    await userEvent.click(go)
    expect(mockApi.post).toHaveBeenCalledWith(`/data/restore-points/${POINT.id}/restore`)
    await waitFor(() => expect(reload).toHaveBeenCalledWith(expect.stringMatching(/^Gone back to 24 Dec 2026/), 'success'))
  })

  it('says the API key is kept unless the copy uses another address', async () => {
    const dialog = await opened()
    expect(dialog).toHaveTextContent('API key is kept, unless that copy uses another address.')
  })

  it('says when the key was removed, and where to enter it, until closed', async () => {
    mockApi.post.mockResolvedValue({ key_removed: true })
    const dialog = await opened()
    const go = within(dialog).getByRole('button', { name: 'Go back' })
    await waitFor(() => expect(go).toBeEnabled())
    await userEvent.click(go)
    await waitFor(() => expect(reload).toHaveBeenCalledWith(
      expect.stringContaining('API key was removed because that copy uses another address. Enter it again in Settings > Categorising.'),
      'info', 0))
  })

  it('says why when it is refused', async () => {
    mockApi.post.mockRejectedValue(Object.assign(new Error('Finance Copilot is busy.'), { status: 409 }))
    render(<RestorePoints />)
    await ask()
    const go = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Go back' })
    await waitFor(() => expect(go).toBeEnabled())
    await userEvent.click(go)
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
