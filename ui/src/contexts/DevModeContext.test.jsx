import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'

// A plain function, not a spy: a spy keeps the promise it returned, and a rejected one is reported as unhandled.
const { server } = vi.hoisted(() => ({ server: { answer: null, calls: [] } }))
vi.mock('../lib/api.js', () => ({ api: { get: path => { server.calls.push(path); return server.answer() } } }))

import { DevModeProvider, useDevMode, useSetDevMode } from './DevModeContext.jsx'

function Probe() {
  const on = useDevMode()
  const set = useSetDevMode()
  return <button onClick={() => set(!on)}>{on ? 'on' : 'off'}</button>
}

beforeEach(() => { server.calls = []; server.answer = () => Promise.resolve({ dev_mode: false }) })

describe('DevModeContext', () => {
  it('is off outside a provider', () => {
    render(<Probe />)
    expect(screen.getByText('off')).toBeInTheDocument()
  })

  it('follows /config', async () => {
    server.answer = () => Promise.resolve({ dev_mode: true })
    render(<DevModeProvider><Probe /></DevModeProvider>)
    await waitFor(() => expect(screen.getByText('on')).toBeInTheDocument())
    expect(server.calls).toEqual(['/config'])
  })

  it('stays off when the setting did not load', async () => {
    server.answer = () => Promise.reject(new Error('down'))
    render(<DevModeProvider><Probe /></DevModeProvider>)
    await act(async () => {})
    expect(screen.getByText('off')).toBeInTheDocument()
  })

  it('lets Settings change it for every screen', async () => {
    render(<DevModeProvider><Probe /></DevModeProvider>)
    await act(async () => {})
    act(() => screen.getByText('off').click())
    expect(screen.getByText('on')).toBeInTheDocument()
  })
})
