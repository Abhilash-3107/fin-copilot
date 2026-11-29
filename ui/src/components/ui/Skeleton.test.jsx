import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import Skeleton from './Skeleton.jsx'

describe('Skeleton', () => {
  it('is hidden from a screen reader when it carries no label', () => {
    const { container } = render(<Skeleton className="h-4 w-24" />)
    expect(container.firstChild).toHaveAttribute('aria-hidden', 'true')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('announces loading once when given a label, however many bars it draws', () => {
    render(<Skeleton lines={3} label="Loading payments" />)
    expect(screen.getByRole('status')).toHaveTextContent('Loading payments')
    expect(screen.getAllByTestId('skeleton-bar')).toHaveLength(3)
  })

  it('does not shimmer', () => {
    const { container } = render(<Skeleton lines={2} />)
    expect(container.innerHTML).not.toMatch(/animate-/)
  })
})
