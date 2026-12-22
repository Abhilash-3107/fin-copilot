import { createRef } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Field, Input, Select, Checkbox, Switch, SearchInput } from './Field.jsx'

describe('Field', () => {
  it('names its control with the label', () => {
    render(<Field label="Account name"><Input /></Field>)
    expect(screen.getByRole('textbox', { name: 'Account name' })).toBeInTheDocument()
    expect(screen.getByText('Account name').tagName).toBe('LABEL')
  })

  it('describes the control with the hint and the error, and flags it invalid only on error', () => {
    const { rerender } = render(<Field label="Amount" hint="In rupees"><Input /></Field>)
    const input = screen.getByRole('textbox', { name: 'Amount' })
    expect(input).toHaveAccessibleDescription('In rupees')
    expect(input).not.toHaveAttribute('aria-invalid')

    rerender(<Field label="Amount" hint="In rupees" error="Enter a number"><Input /></Field>)
    expect(input).toHaveAccessibleDescription('In rupees Enter a number')
    expect(input).toHaveAttribute('aria-invalid', 'true')
  })

  it('wires a select the same way', () => {
    render(
      <Field label="Account" error="Pick one">
        <Select><option>HDFC</option></Select>
      </Field>,
    )
    const select = screen.getByRole('combobox', { name: 'Account' })
    expect(select).toHaveAttribute('aria-invalid', 'true')
    expect(select).toHaveAccessibleDescription('Pick one')
  })

  it('keeps two fields apart', () => {
    render(
      <>
        <Field label="First" error="Bad first"><Input /></Field>
        <Field label="Second"><Input /></Field>
      </>,
    )
    expect(screen.getByRole('textbox', { name: 'First' })).toHaveAccessibleDescription('Bad first')
    expect(screen.getByRole('textbox', { name: 'Second' })).not.toHaveAttribute('aria-describedby')
  })

  it('can hide the label visually and still name the control', () => {
    render(<Field label="Search payee" hideLabel><Input /></Field>)
    expect(screen.getByText('Search payee')).toHaveClass('sr-only')
    expect(screen.getByRole('textbox', { name: 'Search payee' })).toBeInTheDocument()
  })

  it('marks the label of a required field without relying on colour', () => {
    render(<Field label="Name" required><Input /></Field>)
    expect(screen.getByRole('textbox', { name: /Name/ })).toBeRequired()
  })
})

describe('Input and Select on their own', () => {
  it('pass props and refs through and take an aria-label', () => {
    const ref = createRef()
    render(<Input ref={ref} aria-label="Min amount" placeholder="0" defaultValue="5" />)
    expect(ref.current).toBe(screen.getByRole('textbox', { name: 'Min amount' }))
    expect(ref.current).toHaveValue('5')
  })

  it('a select shows its options and reports a change', async () => {
    const onChange = vi.fn()
    render(<Select aria-label="Statement" onChange={onChange}><option value="a">A</option><option value="b">B</option></Select>)
    await userEvent.setup().selectOptions(screen.getByRole('combobox', { name: 'Statement' }), 'b')
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})

describe('Checkbox', () => {
  it('has a 4px corner, so a 16px box does not read as a circle', () => {
    const { container } = render(<Checkbox aria-label="Select row" indeterminate />)
    const box = screen.getByRole('checkbox', { name: 'Select row' })
    expect(box.className).toMatch(/\brounded-sm\b/)
    // The dash drawn over the box has the same corner, or its fill pokes out round the edge.
    expect(container.querySelector('span[aria-hidden].grid').className).toMatch(/\brounded-sm\b/)
    expect(container.innerHTML).not.toMatch(/rounded-control/)
  })

  it('is named by its inline label and toggles from the label', async () => {
    const onChange = vi.fn()
    render(<Checkbox label="Apply to all from this payee" onChange={onChange} />)
    await userEvent.setup().click(screen.getByText('Apply to all from this payee'))
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('checkbox', { name: 'Apply to all from this payee' })).toBeChecked()
  })

  it('can go without a visible label when given an aria-label', () => {
    render(<Checkbox aria-label="Select row" />)
    expect(screen.getByRole('checkbox', { name: 'Select row' })).not.toBeChecked()
  })

  it('shows a mixed state for select-all', () => {
    render(<Checkbox aria-label="Select all" indeterminate checked={false} onChange={() => {}} />)
    expect(screen.getByRole('checkbox', { name: 'Select all' })).toBePartiallyChecked()
  })
})

describe('Switch', () => {
  it('is a switch whose state is aria-checked, not its name', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Switch label="Pause rule" onChange={onChange} />)
    const sw = screen.getByRole('switch', { name: 'Pause rule' })
    expect(sw).not.toBeChecked()
    await user.click(sw)
    expect(sw).toBeChecked()
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('switch', { name: 'Pause rule' })).toBeInTheDocument()
  })

  it('toggles with Space from the keyboard', async () => {
    const user = userEvent.setup()
    render(<Switch aria-label="Local only" />)
    await user.tab()
    expect(screen.getByRole('switch', { name: 'Local only' })).toHaveFocus()
    await user.keyboard(' ')
    expect(screen.getByRole('switch', { name: 'Local only' })).toBeChecked()
  })

  it('can be controlled', () => {
    const { rerender } = render(<Switch aria-label="Local only" checked onChange={() => {}} />)
    expect(screen.getByRole('switch')).toBeChecked()
    rerender(<Switch aria-label="Local only" checked={false} onChange={() => {}} />)
    expect(screen.getByRole('switch')).not.toBeChecked()
  })
})

describe('SearchInput', () => {
  it('is a search box with a default name', () => {
    render(<SearchInput value="" onChange={() => {}} />)
    expect(screen.getByRole('searchbox', { name: 'Search' })).toBeInTheDocument()
  })

  it('takes its own name', () => {
    render(<SearchInput aria-label="Search payments" value="" onChange={() => {}} />)
    expect(screen.getByRole('searchbox', { name: 'Search payments' })).toBeInTheDocument()
  })

  it('offers Clear only when there is text and a handler, and clears', () => {
    const onClear = vi.fn()
    const { rerender } = render(<SearchInput value="" onChange={() => {}} onClear={onClear} />)
    expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument()
    rerender(<SearchInput value="swiggy" onChange={() => {}} onClear={onClear} />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('reports typing', async () => {
    const onChange = vi.fn()
    render(<SearchInput value="" onChange={onChange} />)
    await userEvent.setup().type(screen.getByRole('searchbox'), 'a')
    expect(onChange).toHaveBeenCalled()
  })
})
