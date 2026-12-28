import { describe, it, expect, afterEach } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import AppearanceSettings from './AppearanceSettings.jsx'
import { chooseTheme } from '../lib/theme.js'

afterEach(() => act(() => chooseTheme('system')))

describe('AppearanceSettings', () => {
  it('starts on the device theme and applies a choice at once', () => {
    render(<AppearanceSettings />)
    expect(screen.getByRole('radio', { name: /Same as this device/ })).toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: 'Light' }))
    expect(screen.getByRole('radio', { name: 'Light' })).toBeChecked()
    expect(document.documentElement.dataset.theme).toBe('light')
    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }))
    expect(document.documentElement.dataset.theme).toBe('dark')
  })
})
