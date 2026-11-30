import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('../lib/api.js', () => ({ api: { delete: vi.fn() }, ApiError: class extends Error {} }))
vi.mock('../contexts/ToastContext.jsx', () => ({
  reloadWithToast: vi.fn(),
  useToast: () => () => {},
}))

import RemoveSampleData from './RemoveSampleData.jsx'

describe('RemoveSampleData', () => {
  it('is a kit button when the caller brings no styling', () => {
    render(<RemoveSampleData />)
    const button = screen.getByRole('button', { name: 'Remove sample data' })
    expect(button).toHaveAttribute('type', 'button')
    // The kit button's shape: its own height and radius, not a bare element.
    expect(button.className).toMatch(/rounded-control/)
  })

  it('is a bare button in the classes the caller gives it, so a strip can draw it its own way', () => {
    render(<RemoveSampleData className="strip-button" />)
    expect(screen.getByRole('button', { name: 'Remove sample data' }).className).toBe('strip-button')
  })
})
