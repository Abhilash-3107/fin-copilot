import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import Kbd from './Kbd.jsx'

describe('Kbd', () => {
  it('is a kbd element holding the key', () => {
    render(<Kbd>Esc</Kbd>)
    expect(screen.getByText('Esc').tagName).toBe('KBD')
  })

  it('has the 4px corner of a key, not the 6px of a control', () => {
    render(<Kbd>K</Kbd>)
    expect(screen.getByText('K').className).toMatch(/\brounded-sm\b/)
    expect(screen.getByText('K').className).not.toMatch(/rounded-control/)
  })

  it('is hidden on a touch screen, where there is no keyboard to press it on', () => {
    render(<Kbd>K</Kbd>)
    expect(screen.getByText('K').className).toMatch(/pointer-coarse:hidden/)
  })

  it('can stay on a touch screen', () => {
    render(<Kbd always>K</Kbd>)
    expect(screen.getByText('K').className).not.toMatch(/pointer-coarse:hidden/)
  })
})
