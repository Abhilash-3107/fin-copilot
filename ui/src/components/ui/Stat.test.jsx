import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { PrivacyProvider } from '../../contexts/PrivacyContext.jsx'
import Stat from './Stat.jsx'

const wrap = ui => render(<PrivacyProvider>{ui}</PrivacyProvider>)

describe('Stat', () => {
  it('pairs a label with its value', () => {
    wrap(<Stat label="Kept" value="₹12,000" />)
    expect(screen.getByText('Kept').tagName).toBe('DT')
    expect(screen.getByText('₹12,000').tagName).toBe('DD')
  })

  it('shows what it moved by against a comparison, in the good direction', () => {
    wrap(<Stat label="In" value="x" delta={2400} deltaLabel="October" goodWhen="up" />)
    const delta = screen.getByText(/vs October/)
    expect(delta).toHaveTextContent('Up')
    expect(delta).toHaveTextContent('₹2,400')
    expect(delta).toHaveClass('text-positive')
  })

  it('reads a rise in spending as bad', () => {
    wrap(<Stat label="Out" value="x" delta={2400} deltaLabel="October" goodWhen="down" />)
    expect(screen.getByText(/vs October/)).toHaveClass('text-negative')
  })

  it('reads a fall in spending as good and a fall in income as bad', () => {
    const { unmount } = wrap(<Stat label="Out" value="x" delta={-900} deltaLabel="October" goodWhen="down" />)
    expect(screen.getByText(/vs October/)).toHaveClass('text-positive')
    expect(screen.getByText(/vs October/)).toHaveTextContent('Down')
    unmount()
    wrap(<Stat label="In" value="x" delta={-900} deltaLabel="October" goodWhen="up" />)
    expect(screen.getByText(/vs October/)).toHaveClass('text-negative')
  })

  it('says nothing is bad when nothing moved, in muted text', () => {
    wrap(<Stat label="In" value="x" delta={0.2} deltaLabel="October" />)
    const same = screen.getByText('same as October')
    expect(same).toHaveClass('text-muted')
  })

  it('shows no comparison when there is none', () => {
    wrap(<Stat label="In" value="x" delta={null} deltaLabel="October" />)
    expect(screen.queryByText(/October/)).not.toBeInTheDocument()
  })

  it('defaults to up being good', () => {
    wrap(<Stat label="In" value="x" delta={100} deltaLabel="October" />)
    expect(screen.getByText(/vs October/)).toHaveClass('text-positive')
  })

  it('takes a note under the figure', () => {
    wrap(<Stat label="Invested" value="x" sub="not part of Out" />)
    expect(screen.getByText('not part of Out')).toBeInTheDocument()
  })

  it('can be the one lead figure on a screen', () => {
    wrap(<Stat label="Kept" value="₹1" lead />)
    expect(screen.getByText('₹1')).toHaveClass('text-[2rem]')
  })

  it('can be a link', () => {
    wrap(<Stat as="a" href="/insights" label="In" value="x" />)
    expect(screen.getByRole('link')).toHaveAttribute('href', '/insights')
  })

  it('hides the compared amount in privacy mode', () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    wrap(<Stat label="In" value="x" delta={2400} deltaLabel="October" />)
    // The figure stays in the page but blurred, and a screen reader is told it is hidden.
    expect(screen.getByText(/vs October/).querySelector('[data-privacy-mask]')).not.toBeNull()
    expect(screen.getByText('Amount hidden')).toBeInTheDocument()
  })

  it('draws its own panel unless it is bare', () => {
    const { container, rerender } = wrap(<Stat label="Kept" value="x" />)
    expect(container.firstChild).toHaveClass('rounded-panel', 'bg-surface')
    expect(container.firstChild).not.toHaveClass('border')
    rerender(<PrivacyProvider><Stat label="Kept" value="x" bare /></PrivacyProvider>)
    const bare = container.firstChild
    expect(bare).not.toHaveClass('rounded-panel')
    expect(bare).not.toHaveClass('border')
    expect(bare).not.toHaveClass('bg-surface')
    // Still a tile: it keeps its padding and its content.
    expect(bare).toHaveClass('p-4')
    expect(screen.getByText('Kept').tagName).toBe('DT')
  })

  it('does not pass bare on to the element as an attribute', () => {
    const { container } = wrap(<Stat label="Kept" value="x" bare />)
    expect(container.firstChild).not.toHaveAttribute('bare')
  })
})
