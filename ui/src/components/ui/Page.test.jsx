import { describe, it, expect, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Page, PageHeader, COLUMN } from './Page.jsx'

afterEach(() => { document.title = 'Finance Copilot' })

describe('PageHeader', () => {
  it('is the one h1, with a subtitle and actions', () => {
    render(<PageHeader title="Money Map" subtitle="Where October went" actions={<button>Export</button>} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Money Map' })).toBeInTheDocument()
    expect(screen.getByText('Where October went')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export' })).toBeInTheDocument()
  })

  it('names the tab after the page', () => {
    render(<PageHeader title="Money Map" />)
    expect(document.title).toBe('Money Map - Finance Copilot')
  })

  it('follows a changing title and puts the old one back when it goes', () => {
    document.title = 'Finance Copilot'
    const { rerender, unmount } = render(<PageHeader title="People" />)
    expect(document.title).toBe('People - Finance Copilot')
    rerender(<PageHeader title="Groups" />)
    expect(document.title).toBe('Groups - Finance Copilot')
    unmount()
    expect(document.title).toBe('Finance Copilot')
  })

  it('can name the tab differently from the visible title', () => {
    render(<PageHeader title="Hello, Abhilash" documentTitle="Dashboard" />)
    expect(document.title).toBe('Dashboard - Finance Copilot')
  })

  it('is not a main landmark and holds no page chrome', () => {
    render(<Page><PageHeader title="Settings" /></Page>)
    expect(screen.queryByRole('main')).not.toBeInTheDocument()
  })
})

describe('Page', () => {
  it('holds its children', () => {
    render(<Page><p>Body</p></Page>)
    expect(screen.getByText('Body')).toBeInTheDocument()
  })

  // One column for every screen, so the top bar (which draws the same COLUMN) and every
  // block of a page share their edges. A reading width belongs to the one block that
  // needs it, never to a page.
  it('is the shell column, and takes no width of its own', () => {
    render(<Page width="narrow" data-testid="p">x</Page>)
    const classes = screen.getByTestId('p').className
    for (const name of COLUMN.split(' ')) expect(classes).toContain(name)
    expect(classes).not.toMatch(/max-w-3xl/)
  })
})
