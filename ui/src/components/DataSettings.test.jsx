import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), put: vi.fn(), upload: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, downloadFile: vi.fn(), ApiError: class extends Error {} }))
const toast = vi.fn()
const reloadWithToast = vi.fn()
vi.mock('../contexts/ToastContext.jsx', () => ({
  ToastProvider: ({ children }) => children,
  useToast: () => toast,
  reloadWithToast: (...args) => reloadWithToast(...args),
}))

const { demoCtx } = vi.hoisted(() => ({ demoCtx: { sample: false, mixed: false, hosted: false, refresh: () => {} } }))
vi.mock('../contexts/DemoDataContext.jsx', () => ({
  useDemoData: () => demoCtx,
}))

// Its own tests cover it; here it would load after a test has ended.
vi.mock('./RestorePoints.jsx', () => ({ default: () => null }))

import DataSettings from './DataSettings.jsx'

function pick(name = 'finance-copilot-backup.db') {
  const file = new File(['SQLite format 3'], name, { type: 'application/x-sqlite3' })
  fireEvent.change(screen.getByLabelText('Backup file to restore'), { target: { files: [file] } })
  return file
}

describe('DataSettings restore', () => {
  beforeEach(() => vi.clearAllMocks())

  it('asks before replacing anything, naming the file', () => {
    render(<DataSettings />)
    pick('march.db')
    expect(screen.getByText('Restore from this backup?')).toBeInTheDocument()
    expect(screen.getByText(/contents of march\.db/)).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveTextContent('first saved as a restore point in the app\'s restore-points folder')
    expect(mockApi.upload).not.toHaveBeenCalled()
  })

  it('uploads on confirm and reports where the old data went', async () => {
    mockApi.upload.mockResolvedValue({ transactions: 668, safety_copy: 'restore-points/20261101-050000-000000.db' })
    render(<DataSettings />)
    const file = pick()
    fireEvent.click(screen.getByText('Replace and restore'))
    await waitFor(() => expect(mockApi.upload).toHaveBeenCalledWith('/data/restore', expect.any(FormData)))
    expect(mockApi.upload.mock.calls[0][1].get('file')).toBe(file)
    // The app reloads after a restore; the message is carried across it.
    await waitFor(() => expect(reloadWithToast).toHaveBeenCalledWith(
      expect.stringContaining('restore-points/20261101-050000-000000.db'), 'success'))
  })

  it('says the API key is kept unless the backup uses another address', () => {
    render(<DataSettings />)
    pick()
    expect(screen.getByRole('dialog')).toHaveTextContent('API key is kept, unless the backup uses another address.')
  })

  it('says when the key was removed, and where to enter it, until closed', async () => {
    mockApi.upload.mockResolvedValue({ transactions: 1, safety_copy: 'restore-points/x.db', key_removed: true })
    render(<DataSettings />)
    pick()
    fireEvent.click(screen.getByText('Replace and restore'))
    await waitFor(() => expect(reloadWithToast).toHaveBeenCalledWith(
      expect.stringContaining('API key was removed because this backup uses another address. Enter it again in Settings > Categorising.'),
      'info', 0))
  })

  it('does nothing when cancelled', () => {
    render(<DataSettings />)
    pick()
    fireEvent.click(screen.getByText('Cancel'))
    expect(screen.queryByText('Restore from this backup?')).not.toBeInTheDocument()
    expect(mockApi.upload).not.toHaveBeenCalled()
  })
})

describe('DataSettings sample data', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.assign(demoCtx, { sample: false, removable: false, mixed: false, hosted: false })
  })

  it('offers to remove sample data while the ledger has it', () => {
    demoCtx.sample = true
    demoCtx.removable = true
    render(<DataSettings />)
    expect(screen.getByText('Sample data')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove sample data' })).toBeInTheDocument()
  })

  it('says so when real statements sit next to the sample data', () => {
    demoCtx.sample = true
    demoCtx.removable = true
    demoCtx.mixed = true
    render(<DataSettings />)
    expect(screen.getByText(/next to your own statements/)).toBeInTheDocument()
  })

  it('has no sample-data section on a ledger without it', () => {
    render(<DataSettings />)
    expect(screen.queryByText('Sample data')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove sample data' })).not.toBeInTheDocument()
  })

  it('has no remove action on the hosted demo, where the API refuses it', () => {
    Object.assign(demoCtx, { sample: true, removable: false, hosted: true })
    render(<DataSettings />)
    expect(screen.queryByText('Sample data')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove sample data' })).not.toBeInTheDocument()
  })
})

const BOX = "Also delete the saved copies. This can't be undone."

function openDelete() {
  fireEvent.click(screen.getByRole('button', { name: 'Delete all data' }))
  return screen.getByRole('dialog', { name: 'Delete all data?' })
}

const confirmDelete = () => fireEvent.click(screen.getByRole('button', { name: 'Delete everything' }))

describe('DataSettings delete all', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.post.mockResolvedValue({ deleted: {}, copies_left: [] })
  })

  it('says a copy stays unless the saved copies are deleted too', () => {
    render(<DataSettings />)
    expect(openDelete()).toHaveTextContent(
      "Your category list is kept. Copies of your data stay in the app's data folder unless you delete the saved copies too. Copies made by older versions can include your API key.",
    )
    expect(screen.queryByText(/cannot be undone|permanently/i)).not.toBeInTheDocument()
  })

  it('has the box unticked, and sends that', async () => {
    render(<DataSettings />)
    openDelete()
    expect(screen.getByRole('checkbox', { name: BOX })).not.toBeChecked()
    confirmDelete()
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/data/delete-all', { delete_saved_copies: false }))
    await waitFor(() => expect(reloadWithToast).toHaveBeenCalledWith('All data and settings deleted. Your categories are kept.', 'info'))
  })

  it('sends the tick', async () => {
    render(<DataSettings />)
    openDelete()
    fireEvent.click(screen.getByRole('checkbox', { name: BOX }))
    confirmDelete()
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/data/delete-all', { delete_saved_copies: true }))
    await waitFor(() => expect(reloadWithToast).toHaveBeenCalled())
  })

  it('is unticked again each time the dialog opens', () => {
    render(<DataSettings />)
    openDelete()
    fireEvent.click(screen.getByRole('checkbox', { name: BOX }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    openDelete()
    expect(screen.getByRole('checkbox', { name: BOX })).not.toBeChecked()
  })

  it('names the copies that could not be removed, in a warning that stays', async () => {
    mockApi.post.mockResolvedValue({ deleted: {}, copies_left: ['20261224-101500-000001.db', 'pre-restore-20260101-000000.db'] })
    render(<DataSettings />)
    openDelete()
    fireEvent.click(screen.getByRole('checkbox', { name: BOX }))
    confirmDelete()
    await waitFor(() => expect(reloadWithToast).toHaveBeenCalledWith(
      expect.stringMatching(/20261224-101500-000001\.db, pre-restore-20260101-000000\.db/), 'error', 0))
  })

  const TRACES = "Your data is deleted, but traces of it can stay in the app's data folder while another program has finance.db open. Close that program, then restart Finance Copilot."

  it('says when traces can stay, until closed', async () => {
    mockApi.post.mockResolvedValue({ deleted: {}, copies_left: [], traces_left: true })
    render(<DataSettings />)
    openDelete()
    fireEvent.click(screen.getByRole('checkbox', { name: BOX }))
    confirmDelete()
    await waitFor(() => expect(reloadWithToast).toHaveBeenCalledWith(TRACES, 'error', 0))
  })

  it('says both in one message', async () => {
    mockApi.post.mockResolvedValue({ deleted: {}, copies_left: ['a.db'], traces_left: true })
    render(<DataSettings />)
    openDelete()
    fireEvent.click(screen.getByRole('checkbox', { name: BOX }))
    confirmDelete()
    await waitFor(() => expect(reloadWithToast).toHaveBeenCalledTimes(1))
    const [message, type, duration] = reloadWithToast.mock.calls[0]
    expect(message.startsWith(TRACES)).toBe(true)
    expect(message).toContain('could not be removed: a.db.')
    expect([type, duration]).toEqual(['error', 0])
  })

  it('says nothing of traces when the box was not ticked', async () => {
    mockApi.post.mockResolvedValue({ deleted: {}, copies_left: [], traces_left: true })
    render(<DataSettings />)
    openDelete()
    confirmDelete()
    await waitFor(() => expect(reloadWithToast).toHaveBeenCalledWith('All data and settings deleted. Your categories are kept.', 'info'))
  })
})
