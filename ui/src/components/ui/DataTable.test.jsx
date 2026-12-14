import { describe, it, expect, vi } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import DataTable from './DataTable.jsx'

const rows = [
  { id: 1, date: '12 Nov', payee: 'Swiggy', amount: 450 },
  { id: 2, date: '10 Nov', payee: 'Zomato', amount: 320 },
]
const columns = [
  { key: 'date', header: 'Date', sortable: true },
  { key: 'payee', header: 'Payee', rowHeader: true, stackRole: 'title' },
  { key: 'amount', header: 'Amount', align: 'right', stackRole: 'amount', cell: r => `₹${r.amount}` },
]

function setup(props = {}) {
  return render(<DataTable caption="Payments" columns={columns} rows={rows} rowKey={r => r.id} {...props} />)
}

describe('DataTable structure', () => {
  it('is a table named by its caption, with column headers that have scope', () => {
    setup()
    const table = screen.getByRole('table', { name: 'Payments' })
    const headers = within(table).getAllByRole('columnheader')
    expect(headers.map(h => h.textContent)).toEqual(['Date', 'Payee', 'Amount'])
    for (const h of headers) expect(h).toHaveAttribute('scope', 'col')
  })

  it('renders each row, using cell() when given and the key otherwise', () => {
    setup()
    expect(screen.getByRole('cell', { name: '12 Nov' })).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: '₹450' })).toBeInTheDocument()
  })

  it('makes a row header cell a th with scope row', () => {
    setup()
    const header = screen.getByRole('rowheader', { name: 'Swiggy' })
    expect(header).toHaveAttribute('scope', 'row')
  })

  it('right-aligns a numeric column with tabular figures', () => {
    setup()
    expect(screen.getByRole('cell', { name: '₹450' })).toHaveClass('text-right', 'num')
  })

  it('shows the empty node instead of an empty table', () => {
    render(<DataTable caption="Payments" columns={columns} rows={[]} rowKey={r => r.id} empty={<p>No payments</p>} />)
    expect(screen.getByText('No payments')).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })

  it('is named once: the table by its caption element, the scroll region by that caption', () => {
    setup()
    const table = screen.getByRole('table', { name: 'Payments' })
    const caption = table.querySelector('caption')
    expect(caption).toHaveTextContent('Payments')
    expect(table).not.toHaveAttribute('aria-label')
    const region = screen.getByRole('region', { name: 'Payments' })
    expect(region).not.toHaveAttribute('aria-label')
    expect(region).toHaveAttribute('aria-labelledby', caption.id)
  })

  it('keeps that single name in stack mode, where the table roles are written out', () => {
    setup({ stackBelow: true })
    expect(screen.getByRole('table', { name: 'Payments' })).not.toHaveAttribute('aria-label')
    expect(screen.getByRole('region', { name: 'Payments' })).toBeInTheDocument()
  })

  it('keeps horizontal overflow inside its own wrapper, which can be scrolled from the keyboard', () => {
    setup()
    const region = screen.getByRole('region', { name: 'Payments' })
    expect(region).toHaveClass('overflow-x-auto')
    expect(region).toHaveAttribute('tabindex', '0')
    expect(region).toContainElement(screen.getByRole('table'))
  })
})

describe('DataTable sorting', () => {
  it('marks a sortable column aria-sort, none until it is the sorted one', () => {
    const { rerender } = setup({ sort: { key: 'date', dir: 'desc' }, onSort: () => {} })
    expect(screen.getByRole('columnheader', { name: /Date/ })).toHaveAttribute('aria-sort', 'descending')
    expect(screen.getByRole('columnheader', { name: 'Payee' })).not.toHaveAttribute('aria-sort')
    rerender(<DataTable caption="Payments" columns={columns} rows={rows} rowKey={r => r.id} sort={{ key: 'date', dir: 'asc' }} onSort={() => {}} />)
    expect(screen.getByRole('columnheader', { name: /Date/ })).toHaveAttribute('aria-sort', 'ascending')
    rerender(<DataTable caption="Payments" columns={columns} rows={rows} rowKey={r => r.id} sort={{ key: 'other', dir: 'asc' }} onSort={() => {}} />)
    expect(screen.getByRole('columnheader', { name: /Date/ })).toHaveAttribute('aria-sort', 'none')
  })

  it('sorts from a real button in the header, by mouse and keyboard', async () => {
    const user = userEvent.setup()
    const onSort = vi.fn()
    setup({ onSort })
    const button = within(screen.getByRole('columnheader', { name: /Date/ })).getByRole('button', { name: /Date/ })
    await user.click(button)
    expect(onSort).toHaveBeenCalledWith('date')
    button.focus()
    await user.keyboard('{Enter}')
    expect(onSort).toHaveBeenCalledTimes(2)
  })

  it('leaves a column that is not sortable as plain text', () => {
    setup({ onSort: () => {} })
    expect(within(screen.getByRole('columnheader', { name: 'Payee' })).queryByRole('button')).not.toBeInTheDocument()
  })
})

describe('DataTable rows that open', () => {
  it('are focusable and open with Enter or click', async () => {
    const user = userEvent.setup()
    const onRowClick = vi.fn()
    setup({ onRowClick })
    const row = screen.getByRole('row', { name: /Swiggy/ })
    expect(row).toHaveAttribute('tabindex', '0')
    await user.click(row)
    expect(onRowClick).toHaveBeenLastCalledWith(rows[0])
    row.focus()
    await user.keyboard('{Enter}')
    expect(onRowClick).toHaveBeenCalledTimes(2)
  })

  it('leaves rows out of the tab order without onRowClick', () => {
    setup()
    expect(screen.getByRole('row', { name: /Swiggy/ })).not.toHaveAttribute('tabindex')
  })

  it('does not open the row for a click or Enter on a control inside it', async () => {
    const user = userEvent.setup()
    const onRowClick = vi.fn()
    const onDelete = vi.fn()
    const withButton = [...columns, { key: 'x', header: 'Actions', cell: () => <button onClick={onDelete}>Delete</button> }]
    render(<DataTable caption="P" columns={withButton} rows={rows} rowKey={r => r.id} onRowClick={onRowClick} />)
    const button = screen.getAllByRole('button', { name: 'Delete' })[0]
    await user.click(button)
    button.focus()
    await user.keyboard('{Enter}')
    expect(onDelete).toHaveBeenCalledTimes(2)
    expect(onRowClick).not.toHaveBeenCalled()
  })

  it('marks the open row as current, not as selected (a row is not a selectable option)', () => {
    setup({ onRowClick: () => {}, selectedKey: 2 })
    expect(screen.getByRole('row', { name: /Zomato/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('row', { name: /Swiggy/ })).not.toHaveAttribute('aria-current')
    expect(document.querySelector('[aria-selected]')).toBeNull()
  })

  it('ignores a key that is not Enter', () => {
    const onRowClick = vi.fn()
    setup({ onRowClick })
    fireEvent.keyDown(screen.getByRole('row', { name: /Swiggy/ }), { key: 'a' })
    expect(onRowClick).not.toHaveBeenCalled()
  })
})

describe('DataTable stackBelow', () => {
  it('labels every cell with its column so a stacked row still reads', () => {
    setup({ stackBelow: true })
    const cell = screen.getByRole('cell', { name: '12 Nov' })
    expect(cell).toHaveAttribute('data-label', 'Date')
  })

  it('keeps the table roles explicit so a stacked layout is still a table to a screen reader', () => {
    setup({ stackBelow: true })
    expect(screen.getByRole('table', { name: 'Payments' })).toBeInTheDocument()
    expect(screen.getAllByRole('row')).toHaveLength(3)
  })

  it('puts the title and the amount first in the stack, always shown', () => {
    setup({ stackBelow: true })
    const amount = screen.getByRole('cell', { name: '₹450' })
    expect(amount).toHaveAttribute('data-stack', 'amount')
    expect(amount.className).not.toMatch(/max-sm:hidden/)
    expect(screen.getByRole('rowheader', { name: 'Swiggy' })).toHaveAttribute('data-stack', 'title')
  })

  it('puts a trailing action cell in the end slot of the stack, named for what it is', () => {
    const withActions = [
      { key: 'payee', header: 'Payee', rowHeader: true, stackRole: 'title' },
      { key: 'actions', header: 'Actions', align: 'right', stackRole: 'end', cell: () => <button type="button">Remove</button> },
    ]
    render(<DataTable caption="Payments" columns={withActions} rows={rows} rowKey={r => r.id} stackBelow />)
    const end = screen.getAllByRole('cell')[0]
    expect(end).toHaveAttribute('data-stack', 'end')
    // The same slot an amount takes, beside the title and never in a labelled line below.
    expect(end.className).toMatch(/max-sm:col-start-2/)
    expect(end.className).toMatch(/max-sm:row-start-1/)
    expect(end.className).not.toMatch(/before:content/)
  })

  it('puts a lead control in a cell of its own at the card corner and indents the title, so the title keeps its name', () => {
    const withLead = [
      { key: 'pick', header: <input type="checkbox" aria-label="Select all" />, label: 'Select', stackRole: 'lead', cell: r => <input type="checkbox" aria-label={`Select ${r.id}`} /> },
      ...columns,
    ]
    render(<DataTable caption="Payments" columns={withLead} rows={rows} rowKey={r => r.id} stackBelow />)
    const lead = screen.getByRole('checkbox', { name: 'Select 1' }).closest('td')
    expect(lead).toHaveAttribute('data-stack', 'lead')
    expect(lead.className).toMatch(/max-sm:absolute/)
    expect(lead.className).not.toMatch(/before:content/)
    const title = screen.getByRole('rowheader', { name: 'Swiggy' })
    expect(title.className).toMatch(/max-sm:pl-8/)
    expect(title.closest('tr').className).toMatch(/max-sm:relative/)
  })

  it('labels a cell from `label` when the header is a node, never "[object Object]"', () => {
    const withNode = [
      { key: 'pick', header: <input type="checkbox" aria-label="Select all" />, label: 'Select', cell: () => <input type="checkbox" aria-label="Select one" /> },
      ...columns,
    ]
    render(<DataTable caption="Payments" columns={withNode} rows={rows} rowKey={r => r.id} stackBelow />)
    const [first] = screen.getAllByRole('cell')
    expect(first).toHaveAttribute('data-label', 'Select')
    expect(screen.getByRole('checkbox', { name: 'Select all' })).toBeInTheDocument()
  })

  it('leaves a stackHidden column out of the stack, with no label line of its own', () => {
    const cols = columns.map(c => (c.key === 'date' ? { ...c, stackHidden: true } : c))
    render(<DataTable caption="Payments" columns={cols} rows={rows} rowKey={r => r.id} stackBelow />)
    const cell = screen.getByRole('cell', { name: '12 Nov' })
    expect(cell.className).toMatch(/max-sm:hidden/)
    expect(cell.className).not.toMatch(/max-sm:flex/)
  })

  it('adds no stack markup when not asked', () => {
    setup()
    expect(screen.getByRole('cell', { name: '12 Nov' })).not.toHaveAttribute('data-label')
  })
})

describe('DataTable vertical alignment', () => {
  it('aligns cells to the first text line, and a column can ask for the top instead', () => {
    const cols = columns.map(c => (c.key === 'date' ? { ...c, valign: 'top' } : c))
    render(<DataTable caption="Payments" columns={cols} rows={rows} rowKey={r => r.id} />)
    const date = screen.getByRole('cell', { name: '12 Nov' })
    expect(date).toHaveClass('align-top')
    expect(date).not.toHaveClass('align-baseline')
    expect(screen.getByRole('rowheader', { name: 'Swiggy' })).toHaveClass('align-baseline')
  })
})
