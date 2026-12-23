import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import CategoryIcon from './CategoryIcon.jsx'

// The top-level categories the database starts with (migrations 006 and 018).
const SEEDED = [
  'Food & Dining', 'Shopping', 'Transport', 'Bills & Utilities', 'Housing', 'Health',
  'Entertainment', 'Travel', 'Education', 'Finances', 'Investments', 'Personal Care',
  'Gifts & Donations', 'Transfers', 'Self Transfers', 'Income', 'Uncategorized',
]

const draw = category => render(<CategoryIcon category={category} />).container.querySelector('svg')

describe('CategoryIcon', () => {
  it('draws a different shape for every category the app starts with', () => {
    const shapes = SEEDED.map(c => draw(c).innerHTML)
    expect(new Set(shapes).size).toBe(SEEDED.length)
  })

  it('draws the same neutral shape for a category a person added, or none', () => {
    const neutral = draw('Pets').innerHTML
    expect(draw('Boat upkeep').innerHTML).toBe(neutral)
    expect(draw(undefined).innerHTML).toBe(neutral)
    expect(draw('toString').innerHTML).toBe(neutral)
    expect(SEEDED.map(c => draw(c).innerHTML)).not.toContain(neutral)
  })

  it('is one weight, takes the text colour and is hidden from screen readers', () => {
    for (const category of [...SEEDED, 'Pets']) {
      const svg = draw(category)
      expect(svg.getAttribute('stroke-width')).toBe('1.75')
      expect(svg.getAttribute('stroke')).toBe('currentColor')
      expect(svg.getAttribute('aria-hidden')).toBe('true')
    }
  })

  it('passes a class through', () => {
    const { container } = render(<CategoryIcon category="Travel" className="text-muted" />)
    expect(container.querySelector('svg').getAttribute('class')).toContain('text-muted')
  })
})
