import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const { mockApi, token } = vi.hoisted(() => ({
  mockApi: { get: vi.fn() },
  token: { value: '' },
}))
vi.mock('../lib/api.js', () => ({
  api: mockApi,
  getApiToken: () => token.value,
  setApiToken: value => { token.value = value },
}))

import TokenGate from './TokenGate.jsx'

function serve({ authRequired, accepts = 'right' }) {
  mockApi.get.mockImplementation(path => {
    if (path === '/health') return Promise.resolve({ auth_required: authRequired })
    if (path === '/config') return token.value === accepts ? Promise.resolve({}) : Promise.reject(new Error('401'))
    return Promise.reject(new Error(`unexpected ${path}`))
  })
}

describe('TokenGate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    token.value = ''
  })

  it('lets the app through when no token is set', async () => {
    serve({ authRequired: false })
    render(<TokenGate><p>the app</p></TokenGate>)
    expect(await screen.findByText('the app')).toBeInTheDocument()
  })

  it('asks for the token in a labelled field under its own heading, and says when it is refused', async () => {
    serve({ authRequired: true })
    render(<TokenGate><p>the app</p></TokenGate>)
    expect(await screen.findByRole('heading', { level: 1, name: 'Access token required' })).toBeInTheDocument()
    const field = screen.getByLabelText('Access token')
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeDisabled()
    fireEvent.change(field, { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }))
    expect(await screen.findByText('That token was not accepted.')).toBeInTheDocument()
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(field).toHaveAccessibleDescription('That token was not accepted.')
    expect(screen.queryByText('the app')).not.toBeInTheDocument()
  })

  it('opens the app once the token is accepted', async () => {
    serve({ authRequired: true })
    render(<TokenGate><p>the app</p></TokenGate>)
    fireEvent.change(await screen.findByLabelText('Access token'), { target: { value: 'right' } })
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(screen.getByText('the app')).toBeInTheDocument())
  })
})
