import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import AnswerText from './AnswerText.jsx'
import { PrivacyProvider } from '../../contexts/PrivacyContext.jsx'

const show = (props, hidden = false) => {
  if (hidden) localStorage.setItem('fc_privacy_hidden', '1')
  return render(<PrivacyProvider><AnswerText {...props} /></PrivacyProvider>)
}
const figure = (text, part, found = true) => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length, found })

describe('AnswerText', () => {
  it('draws bold, lists and tables', () => {
    const { container } = show({
      text: 'You spent **a lot**.\n\n- Food\n- Rent\n\n1. one\n2. two\n\n| Name | Spent |\n| --- | ---: |\n| Food | 12 |',
      figures: [],
    })
    expect(container.querySelector('strong').textContent).toBe('a lot')
    expect(container.querySelectorAll('ul li')).toHaveLength(2)
    expect(container.querySelectorAll('ol li')).toHaveLength(2)
    expect(screen.getByRole('table')).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Spent' })).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: '12' })).toBeInTheDocument()
    expect(container.textContent).not.toContain('**')
    expect(container.textContent).not.toContain('---')
  })

  it('never draws HTML, an image or a link from the text', () => {
    const text = '<img src=x onerror=alert(1)><script>alert(2)</script> ![a](https://evil.example/p.png) '
      + '[click](https://evil.example) <a href="https://evil.example">here</a>'
    const { container } = show({ text, figures: [] })
    expect(container.querySelector('img, script, a, iframe')).toBeNull()
    expect(container.textContent).toContain('<script>alert(2)</script>')
  })

  it('marks a figure no result holds, and says so in words', () => {
    const text = 'Food was **₹8,054**, rent ₹9,999.'
    const { container } = show({ text, figures: [figure(text, '₹8,054'), figure(text, '₹9,999', false)] })
    const odd = container.querySelector('[data-unfound]')
    expect(odd.textContent).toContain('₹9,999')
    expect(odd.className).toContain('decoration-dotted')
    expect(container.querySelectorAll('[data-unfound]')).toHaveLength(1)
    expect(screen.getByText(/^Not found in your transactions:/)).toHaveTextContent('₹9,999')
    // The bold figure is still one figure, in its own direction.
    expect(container.querySelector('strong bdi').textContent).toBe('₹8,054')
  })

  it('counts figures as JavaScript counts, after an emoji and inside a table', () => {
    const text = '🍕 ₹10\n\n| a |\n|---|\n| ₹20 |'
    const { container } = show({ text, figures: [figure(text, '₹10', false), figure(text, '₹20')] })
    expect(container.querySelector('[data-unfound] bdi').textContent).toBe('₹10')
    expect(container.querySelector('td bdi').textContent).toBe('₹20')
  })

  it('hides figures when amounts are hidden, and the words under them', () => {
    const text = 'You paid ₹8,054 and ₹9,999 on 3 March.'
    const { container } = show({ text, figures: [figure(text, '₹8,054'), figure(text, '₹9,999', false)] }, true)
    const masks = [...container.querySelectorAll('[data-privacy-mask]')].map(n => n.textContent)
    expect(masks).toContain('₹•,•••')
    for (const node of container.querySelectorAll('[data-privacy-mask]')) node.remove()
    expect(container.textContent).not.toMatch(/8,054|9,999/)
    expect(container.textContent).toContain('• March')
    expect(container.textContent).not.toMatch(/\d/)
  })

  it('hides money the figures list missed', () => {
    const { container } = show({ text: 'About Rs 500 more.', figures: [] }, true)
    expect(container.textContent).not.toContain('500')
  })

  it('shows every digit as a dot while the text arrives, or when the figures are unknown', () => {
    const { container } = show({ text: '₹8,054 on 3 March, about 12', figures: null }, true)
    expect(container.textContent).not.toMatch(/\d/)
    expect(container.textContent).toContain('•')
  })

  it('takes out direction overrides, so a name cannot reorder an amount', () => {
    const { container } = show({ text: 'Paid \u202Eevil ₹10', figures: [] })
    expect(container.textContent).toBe('Paid evil ₹10')
    expect(container.querySelector('p').getAttribute('dir')).toBe('auto')
  })

  it('keeps the hidden words of a wide table inside its own scroll', () => {
    show({ text: '| a |\n|---|\n| ₹20 |', figures: [] })
    expect(screen.getByRole('table').parentElement).toHaveClass('relative', 'overflow-x-auto')
  })
})
