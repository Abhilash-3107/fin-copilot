import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import AnswerText from './AnswerText.jsx'
import { MemoryRouter } from '../../test/router.jsx'
import { PrivacyProvider } from '../../contexts/PrivacyContext.jsx'

const show = (props, hidden = false) => {
  if (hidden) localStorage.setItem('fc_privacy_hidden', '1')
  return render(<MemoryRouter><PrivacyProvider><AnswerText {...props} /></PrivacyProvider></MemoryRouter>)
}
const figure = (text, part, found = true) => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length, found })

describe('AnswerText', () => {
  it.each(['- אחד\n- שתיים', '1. خوراک\n2. کرایہ'])('lays out a right-to-left list from the right: %s', source => {
    const { container } = show({ text: source, figures: null })
    expect(container.querySelector('ul, ol')).toHaveAttribute('dir', 'rtl')
  })

  it('leaves a list that reads from the left as it is', () => {
    const { container } = show({ text: '- ₹5 for tea\n- אחד', figures: null })
    expect(container.querySelector('ul')).not.toHaveAttribute('dir')
  })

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

  it('never draws HTML or a picture from the text', () => {
    const text = '<img src=x onerror=alert(1)><script>alert(2)</script> ![a](https://evil.example/p.png) '
      + '<a href="https://evil.example">here</a>\n\n<div>block</div>'
    const { container } = show({ text, figures: [] })
    expect(container.querySelector('img, script, a, iframe, div div div')).toBeNull()
    expect(container.textContent).toContain('<script>alert(2)</script>')
    expect(container.textContent).toContain('![a](https://evil.example/p.png)')
    expect(container.textContent).toContain('<div>block</div>')
  })

  it('opens only http and https links, in a new tab, and says where one leads', () => {
    const { container } = show({ text: '[Guide](https://example.org/a) [same site https://docs.example.com](https://docs.example.com)', figures: [] })
    const [first, second] = container.querySelectorAll('a')
    expect(first).toHaveAttribute('href', 'https://example.org/a')
    expect(first).toHaveAttribute('target', '_blank')
    expect(first.getAttribute('rel')).toContain('noopener')
    expect(container.textContent).toContain('(example.org)')
    expect(second.parentElement.textContent.match(/docs\.example\.com/g)).toHaveLength(1)
  })

  it.each([
    '[x](javascript:alert(1))', '[x](data:text/html,hi)', '[x](mailto:a@example.org)', '[x](//evil.example)', '[x](vbscript:x)',
  ])('leaves %s as characters', text => {
    const { container } = show({ text, figures: [] })
    expect(container.querySelector('a')).toBeNull()
    expect(container.textContent).toBe(text)
  })

  it('takes a link to a page of the app there', () => {
    const { container } = show({ text: '[food](/transactions?month=2026-03)', figures: [] })
    expect(container.querySelector('a')).toHaveAttribute('href', '/transactions?month=2026-03')
    expect(container.querySelector('a')).not.toHaveAttribute('target')
  })

  it('draws headings, code, a quote and emphasis', () => {
    const { container } = show({
      text: '## The year\n\n*left out* ~~gone~~ `col A`\n\n> a note\n\n```Formula\n=SUM(A:A)\n```\n\n---', figures: [],
    })
    expect(screen.getByRole('heading', { name: 'The year' })).toBeInTheDocument()
    expect(container.querySelector('em').textContent).toBe('left out')
    expect(container.querySelector('del').textContent).toBe('gone')
    expect(container.querySelector('blockquote').textContent).toContain('a note')
    expect(container.querySelector('pre code').textContent).toBe('=SUM(A:A)\n')
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeInTheDocument()
    expect(container.textContent).toContain('Formula')
    expect(container.querySelector('hr')).not.toBeNull()
  })

  it('lines number columns up on the right, told or not', () => {
    const { container } = show({ text: '| Name | Spent | Note |\n|---|---|---|\n| Rent | ₹1,250 | x |\n| Food | -₹12 | y |', figures: [] })
    const [name, spent, note] = container.querySelectorAll('thead th')
    expect(spent.className).toContain('r')
    expect(name.className).not.toContain('r')
    expect(note.className).not.toContain('r')
  })

  it('hides digits in code, links, tables and the copy of code', async () => {
    const written = []
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async t => written.push(t) } })
    const text = '`₹450` [pay 450](https://evil.example/?a=450)\n\n```\nspent 450\n```\n\n| a 450 |\n|---|\n| 450 |'
    const { container } = show({ text, figures: [] }, true)
    expect(container.textContent).not.toContain('450')
    expect([...container.querySelectorAll('a')].map(a => a.getAttribute('href') + a.title)).not.toContain('450')
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }))
    await waitFor(() => expect(written).toEqual(['spent •••']))
  })

  it('shows no marks of what has only half arrived', () => {
    const text = '## Head\n\nYou **spent *a lot* more** on `GREEN MKT` and ~~less~~ [see it](/transactions).\n\n- one **two**\n'
      + '  - deeper\n\n1. three\n\n> quoted **bold**\n\n| Name | Spent |\n| --- | ---: |\n| Food | 12 |\n| Rent | 13 |\n\n'
      + '```Formula\n=A1\n```\n\ndone'
    for (let n = 1; n <= text.length; n++) {
      const { container, unmount } = show({ text: text.slice(0, n), figures: null, live: true })
      const copy = container.cloneNode(true)
      for (const code of copy.querySelectorAll('pre')) code.remove()
      expect(copy.textContent, JSON.stringify(text.slice(0, n))).not.toMatch(/[*`|~]|\]\(|\[|##|^>/)
      unmount()
    }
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
    // Dots like every other digit here, not a blur beside them.
    expect([...container.querySelectorAll('bdi')].map(n => n.textContent)).toContain('₹•,•••')
    expect(container.querySelector('[data-privacy-mask]')).toBeNull()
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

  it('keeps a wide table inside its own scroll, the first column in place', () => {
    show({ text: '| a | b | c | d | e | f |\n|-|-|-|-|-|-|\n| 1 | 2 | 3 | 4 | 5 | 6 |', figures: [] })
    expect(screen.getByRole('table').parentElement).toHaveClass('md-table', 'wide')
  })
})
