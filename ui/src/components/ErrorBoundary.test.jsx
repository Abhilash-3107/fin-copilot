import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import ErrorBoundary from './ErrorBoundary.jsx'

function Broken({ fail }) {
  if (fail) throw new Error('the page fell over')
  return <p>fine</p>
}

afterEach(() => vi.restoreAllMocks())

describe('ErrorBoundary', () => {
  it('says what broke as an alert with a heading, and offers Reload', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<ErrorBoundary resetKey="/a"><Broken fail /></ErrorBoundary>)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('the page fell over')
    expect(screen.getByRole('heading', { level: 1, name: 'Something broke on this page' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
  })

  it('clears the error when the route changes', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { rerender } = render(<ErrorBoundary resetKey="/a"><Broken fail /></ErrorBoundary>)
    expect(screen.getByRole('alert')).toBeInTheDocument()
    rerender(<ErrorBoundary resetKey="/b"><Broken fail={false} /></ErrorBoundary>)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('fine')).toBeInTheDocument()
  })

  it('reloads the page from the button', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const reload = vi.fn()
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload })
    render(<ErrorBoundary resetKey="/a"><Broken fail /></ErrorBoundary>)
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
