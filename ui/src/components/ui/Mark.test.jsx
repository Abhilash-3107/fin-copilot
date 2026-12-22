import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import Mark from './Mark'

describe('Mark', () => {
  it('is decorative unless it is given a title', () => {
    const { container } = render(<Mark />)
    const svg = container.querySelector('svg')
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    expect(svg).not.toHaveAttribute('role')
  })

  it('is named when it is given a title', () => {
    const { getByRole } = render(<Mark title="Finance Copilot" />)
    expect(getByRole('img', { name: 'Finance Copilot' })).toBeInTheDocument()
  })

  it('draws four ledger rules in the colour of the text around it', () => {
    const { container } = render(<Mark className="size-6" />)
    const paths = container.querySelectorAll('path')
    const rules = [...paths].flatMap(p => p.getAttribute('d').match(/M/g))
    expect(rules).toHaveLength(4)
    for (const p of paths) expect(p.closest('[stroke]').getAttribute('stroke')).toBe('currentColor')
    expect(container.querySelector('svg')).toHaveClass('size-6')
  })
})
