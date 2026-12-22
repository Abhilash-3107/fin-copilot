import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Inbox } from 'lucide-react'
import EmptyState from './EmptyState.jsx'
import Legacy from '../EmptyState.jsx'

describe('EmptyState', () => {
  it('says what is missing and what to do', () => {
    render(<EmptyState title="No groups yet" description="Group payments to see who owes what." action={<button>Make a group</button>} />)
    expect(screen.getByText('No groups yet')).toBeInTheDocument()
    expect(screen.getByText('Group payments to see who owes what.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Make a group' })).toBeInTheDocument()
  })

  it('works with a title alone', () => {
    render(<EmptyState title="Nothing here" />)
    expect(screen.getByText('Nothing here')).toBeInTheDocument()
  })

  it('draws an icon as decoration', () => {
    const { container } = render(<EmptyState icon={Inbox} title="Empty" />)
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })

  it('is still importable from its old path', () => {
    expect(Legacy).toBe(EmptyState)
  })
})
