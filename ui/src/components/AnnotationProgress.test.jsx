import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from '../test/router.jsx'
import AnnotationProgress from './AnnotationProgress.jsx'

describe('AnnotationProgress', () => {
  it('renders nothing when no job is running', () => {
    render(
      <MemoryRouter>
        <AnnotationProgress job={null} />
      </MemoryRouter>
    )
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('links the running-job card to the ledger', () => {
    render(
      <MemoryRouter>
        <AnnotationProgress job={{ kind: 'annotate', status: 'running', processed: 40, total: 120 }} />
      </MemoryRouter>
    )
    const link = screen.getByRole('link', { name: /categorising your transactions/i })
    expect(link).toHaveAttribute('href', '/transactions')
    expect(screen.getByText('40 of 120')).toBeInTheDocument()
  })

  it('names a re-embed for what it is, not "sorting"', () => {
    render(
      <MemoryRouter>
        <AnnotationProgress job={{ kind: 'reembed', status: 'running', processed: 544, total: 668 }} />
      </MemoryRouter>
    )
    expect(screen.getByRole('link', { name: /updating matching/i })).toHaveAttribute('href', '/settings/categorising')
    expect(screen.queryByText(/sorting/i)).not.toBeInTheDocument()
  })

  it('names a model download, in megabytes of the whole file, and leads to the AI settings', () => {
    render(
      <MemoryRouter>
        <AnnotationProgress job={{ kind: 'model_download', status: 'running', processed: 1288490189, total: 2899102925 }} />
      </MemoryRouter>
    )
    expect(screen.getByRole('link', { name: /downloading the ai model/i })).toHaveAttribute('href', '/settings/categorising')
    expect(screen.getByText('1.2 GB of 2.7 GB')).toBeInTheDocument()
    expect(screen.queryByText(/sorting/i)).not.toBeInTheDocument()
  })

  it('does not crash the app for a job kind it has never heard of', () => {
    render(
      <MemoryRouter>
        <AnnotationProgress job={{ kind: 'something_new', status: 'running', processed: 1, total: 4 }} />
      </MemoryRouter>
    )
    expect(screen.getByRole('link', { name: /working in the background/i })).toBeInTheDocument()
    expect(screen.getByText('1 of 4')).toBeInTheDocument()
  })

  it('is a progress bar to a screen reader, with its value, and none while the batch is not yet counted', () => {
    const { rerender } = render(
      <MemoryRouter>
        <AnnotationProgress job={{ kind: 'annotate', status: 'running', processed: 40, total: 160 }} />
      </MemoryRouter>
    )
    const bar = screen.getByRole('progressbar', { name: 'Categorising your transactions' })
    expect(bar).toHaveAttribute('aria-valuenow', '25')
    expect(bar).toHaveAttribute('aria-valuemin', '0')
    expect(bar).toHaveAttribute('aria-valuemax', '100')

    rerender(
      <MemoryRouter>
        <AnnotationProgress job={{ kind: 'annotate', status: 'queued', processed: 0, total: 0 }} />
      </MemoryRouter>
    )
    expect(screen.getByRole('progressbar', { name: 'Categorising your transactions' })).not.toHaveAttribute('aria-valuenow')
  })

  it('on a phone is one line in the flow of the screen, with its count and a progress bar', () => {
    const { container } = render(
      <MemoryRouter>
        <AnnotationProgress slim job={{ status: 'running', processed: 12, total: 40, kind: 'annotate' }} />
      </MemoryRouter>,
    )
    const line = container.querySelector('a')
    expect(line).toHaveTextContent('Categorising your transactions12 of 40')
    expect(line.className).not.toMatch(/\bfixed\b/)
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '30')
  })
})
