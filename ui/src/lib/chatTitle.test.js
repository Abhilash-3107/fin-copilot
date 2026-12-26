import { describe, it, expect } from 'vitest'
import { chatTitle } from './chatTitle.js'

const asked = (...words) => words.map(text => ({ role: 'user', text }))

describe('the title of a conversation', () => {
  it.each(['hi', 'Hello!', 'hey there', 'Good morning 👋', 'thanks', 'Hiii.'])('is not "%s" once something was asked', greeting => {
    expect(chatTitle(greeting, asked(greeting, '  How much\non food?'))).toBe('How much on food?')
  })

  it('is the greeting while nothing else was said', () => {
    expect(chatTitle('hi', asked('hi'))).toBe('hi')
    expect(chatTitle('', asked('hi', 'and?'))).toBe('')
  })

  it.each(['Hi, how much on food?', 'History of rent', 'thank you for nothing, show March'])('keeps "%s"', title => {
    expect(chatTitle(title, asked(title, 'Other'))).toBe(title)
  })

  it('is as long as the server keeps one', () => {
    expect(chatTitle('hi', asked('hi', 'x'.repeat(100)))).toHaveLength(60)
  })
})
