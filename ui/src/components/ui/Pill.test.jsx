import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Tag } from 'lucide-react'
import Pill from './Pill.jsx'

describe('Pill', () => {
  it('shows its text', () => {
    render(<Pill>Balanced</Pill>)
    expect(screen.getByText('Balanced')).toBeInTheDocument()
  })

  it('takes every tone', () => {
    for (const tone of ['neutral', 'accent', 'positive', 'warning', 'negative']) {
      const { unmount } = render(<Pill tone={tone}>{tone}</Pill>)
      expect(screen.getByText(tone)).toBeInTheDocument()
      unmount()
    }
  })

  it('draws an icon as decoration', () => {
    render(<Pill icon={Tag}>Food</Pill>)
    expect(screen.getByText('Food').querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  it('does not carry its meaning in colour alone: the text is always there', () => {
    render(<Pill tone="negative">Out of balance</Pill>)
    expect(screen.getByText('Out of balance')).toBeVisible()
  })
})
