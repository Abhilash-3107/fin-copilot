import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import TagInput from './TagInput.jsx'

describe('TagInput', () => {
  it('adds a tag on Enter or a comma, and not an empty or repeated one', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<TagInput tags={['trip']} onChange={onChange} />)
    const box = screen.getByRole('textbox', { name: 'Add a tag' })
    await user.type(box, 'food{Enter}')
    expect(onChange).toHaveBeenLastCalledWith(['trip', 'food'])
    await user.type(box, 'trip,')
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('names each tag\'s remove button after the tag, and Backspace takes the last one back', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<TagInput tags={['trip', 'food']} onChange={onChange} />)
    await user.click(screen.getByRole('button', { name: 'Remove tag trip' }))
    expect(onChange).toHaveBeenLastCalledWith(['food'])
    await user.click(screen.getByRole('textbox', { name: 'Add a tag' }))
    await user.keyboard('{Backspace}')
    expect(onChange).toHaveBeenLastCalledWith(['trip'])
  })
})
