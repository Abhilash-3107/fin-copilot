import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Card, CardHeader, Section } from './Card.jsx'

describe('Card', () => {
  it('holds its children', () => {
    render(<Card><p>Inside</p></Card>)
    expect(screen.getByText('Inside')).toBeInTheDocument()
  })

  it('can render as another element and take a class', () => {
    render(<Card as="li" className="mine">Row</Card>)
    const el = screen.getByText('Row')
    expect(el.tagName).toBe('LI')
    expect(el).toHaveClass('mine')
  })
})

describe('CardHeader', () => {
  it('is a real heading at the level it is given, h2 by default', () => {
    render(<><CardHeader title="Where it went" /><CardHeader title="Detail" level={3} /></>)
    expect(screen.getByRole('heading', { level: 2, name: 'Where it went' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Detail' })).toBeInTheDocument()
  })

  it('shows a note and actions beside the title', () => {
    render(<CardHeader title="Where it went" meta="October" actions={<button>Show all</button>} />)
    expect(screen.getByText('October')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Show all' })).toBeInTheDocument()
  })
})

describe('Section', () => {
  it('is a region named by its heading', () => {
    render(<Section title="Rules you taught" level={3}><p>None yet</p></Section>)
    const region = screen.getByRole('region', { name: 'Rules you taught' })
    expect(region).toContainElement(screen.getByRole('heading', { level: 3, name: 'Rules you taught' }))
    expect(region).toContainElement(screen.getByText('None yet'))
  })

  it('takes actions in the header', () => {
    render(<Section title="Rules" actions={<button>Add rule</button>}>x</Section>)
    expect(screen.getByRole('button', { name: 'Add rule' })).toBeInTheDocument()
  })
})
