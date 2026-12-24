import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi, toast } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }, toast: vi.fn(),
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
vi.mock('../contexts/ToastContext.jsx', () => ({ ToastProvider: ({ children }) => children, useToast: () => toast }))

import AssistantSettings from './AssistantSettings.jsx'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'

const ADDRESS = 'http://127.0.0.1:8017/mcp'
const TOKEN = 'fc_secret_token_123'
let status
beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  sessionStorage.clear()
  status = { mode: 'off', has_token: false, address: ADDRESS, available: true, unavailable_reason: null }
  mockApi.get.mockImplementation(path => Promise.resolve(path === '/assistant' ? { ...status } : []))
  mockApi.put.mockImplementation((path, { mode }) => {
    const token = status.mode === 'off' && mode !== 'off' ? TOKEN : null
    status = { ...status, mode, has_token: mode !== 'off' }
    return Promise.resolve({ ...status, token })
  })
  mockApi.post.mockImplementation(() => Promise.resolve({ ...status, token: 'fc_second_token' }))
})

const show = () => render(<PrivacyProvider><AssistantSettings /></PrivacyProvider>)
const radio = name => screen.findByRole('radio', { name })
const snippet = client => screen.getByRole('region', { name: `Setup for ${client}` }).textContent

describe('access', () => {
  it('is three choices, each with a line, and Off at first', async () => {
    show()
    expect(await radio(/^Off/)).toBeChecked()
    expect(screen.getAllByRole('radio')).toHaveLength(3)
    expect(screen.getByText(/What an assistant reads here goes to the company that runs its model/)).toBeInTheDocument()
    expect(screen.getByText(/could change your files without asking here/)).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /^Setup for/ })).toBeNull()
  })

  it('shows the token once, in the snippets too, and stores it nowhere', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    show()
    await userEvent.click(await radio(/^Read and change/))
    expect(mockApi.put).toHaveBeenCalledWith('/assistant/mode', { mode: 'change' })
    expect(await screen.findByText(TOKEN)).toBeInTheDocument()
    expect(snippet('Claude Code')).toContain(`claude mcp add --transport http --scope user finance-copilot ${ADDRESS}`)
    expect(snippet('Claude Code')).toContain(`--header "Authorization: Bearer ${TOKEN}"`)
    expect(snippet('Codex')).toContain(`http_headers = { Authorization = "Bearer ${TOKEN}" }`)
    expect(snippet('Cursor')).toContain(`"Authorization": "Bearer ${TOKEN}"`)
    expect(screen.getByText(/holds a secret/)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/tested/i)
    expect(JSON.stringify([...setItem.mock.calls, { ...localStorage }, { ...sessionStorage }, location.href])).not.toContain(TOKEN)
    setItem.mockRestore()
  })

  it('keeps the token when the choice moves between Read and Read and change', async () => {
    show()
    await userEvent.click(await radio(/^Read(?! and)/))
    await screen.findByText(TOKEN)
    await userEvent.click(await radio(/^Read and change/))
    await waitFor(() => expect(mockApi.put).toHaveBeenCalledTimes(2))
    expect(screen.getByText(TOKEN)).toBeInTheDocument()
    await userEvent.click(await radio(/^Off/))
    await waitFor(() => expect(screen.queryByText(TOKEN)).toBeNull())
  })

  it('holds a placeholder once the token is gone from the screen', async () => {
    status = { ...status, mode: 'read', has_token: true }
    show()
    await radio(/^Off/)
    expect(snippet('Claude Code')).toContain('--header "Authorization: Bearer <token>"')
    expect(snippet('Codex')).toContain('bearer_token_env_var = "FINANCE_COPILOT_MCP_TOKEN"')
    expect(snippet('Codex')).toContain('default_tools_approval_mode = "writes"')
    expect(snippet('Cursor')).toContain('Bearer ${env:FINANCE_COPILOT_MCP_TOKEN}')
    expect(screen.queryByText(/holds a secret/)).toBeNull()
  })

  it('makes a new token only after being asked twice', async () => {
    status = { ...status, mode: 'change', has_token: true }
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Make a new token' }))
    const dialog = screen.getByRole('dialog', { name: 'Make a new token?' })
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    expect(dialog).toHaveTextContent('stops working at once')
    expect(mockApi.post).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make a new token' }))
    expect(mockApi.post).toHaveBeenCalledWith('/assistant/token')
    expect(await screen.findByText('fc_second_token')).toBeInTheDocument()
  })

  it('copies', async () => {
    const user = userEvent.setup()
    show()
    await user.click(await radio(/^Read and change/))
    await user.click(await screen.findByRole('button', { name: 'Copy token' }))
    expect(await navigator.clipboard.readText()).toBe(TOKEN)
    await user.click(screen.getByRole('button', { name: 'Copy setup for Cursor' }))
    expect(JSON.parse(await navigator.clipboard.readText()).mcpServers['finance-copilot'].url).toBe(ADDRESS)
  })

  it('says why it cannot be turned on here, and still lets it be turned off', async () => {
    status = { mode: 'change', has_token: true, address: null, available: false, unavailable_reason: 'Open Finance Copilot on this computer.' }
    show()
    expect(await screen.findByText('Open Finance Copilot on this computer.')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /^Read(?! and)/ })).toBeDisabled()
    expect(screen.queryByRole('region', { name: /^Setup for/ })).toBeNull()
    await userEvent.click(screen.getByRole('radio', { name: /^Off/ }))
    expect(mockApi.put).toHaveBeenCalledWith('/assistant/mode', { mode: 'off' })
  })
})
