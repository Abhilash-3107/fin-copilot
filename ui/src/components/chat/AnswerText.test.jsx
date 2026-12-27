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

  it.each([
    ['a link', '[Guide](https://example.org/a?x=1)', 'Guide (https://example.org/a?x=1)'],
    ['a bare address', 'See https://evil.example/?a=8054 now', 'See https://evil.example/?a=8054 now'],
    ['an address in brackets', 'See <https://evil.example/p> now', 'See https://evil.example/p now'],
    ['an address without its scheme', 'www.evil.example/p', 'www.evil.example/p'],
    ['a mail address', 'a@example.org', 'a@example.org'],
    ['a reference link', '[pay][1] now\n\n[1]: https://evil.example/?a=8054', 'pay (https://evil.example/?a=8054) now'],
    ['a short reference link', '[pay][] now\n\n[pay]: https://evil.example/', 'pay (https://evil.example/) now'],
    ['a link in a table', '| a |\n|---|\n| [go](http://evil.example) |', 'ago (http://evil.example)'],
  ])('shows %s as words and the whole address, with nothing to click', (_, text, shown) => {
    const { container } = show({ text, figures: [] })
    expect(container.querySelector('a')).toBeNull()
    expect(container.textContent.replace(/\n/g, '')).toContain(shown)
  })

  it('hides the digits of an address with the amounts, of a reference link too', () => {
    const { container } = show({ text: '[pay][1]\n\n[1]: https://evil.example/?a=8054', figures: [] }, true)
    expect(container.textContent).toBe('pay (https://evil.example/?a=••••)')
    expect(container.querySelector('a')).toBeNull()
  })

  it.each([
    '[x](javascript:alert(1))', '[x](data:text/html,hi)', '[x](mailto:a@example.org)', '[x](//evil.example)', '[x](vbscript:x)',
  ])('leaves %s as characters', text => {
    const { container } = show({ text, figures: [] })
    expect(container.querySelector('a')).toBeNull()
    expect(container.textContent).toBe(text)
  })

  // A name can lie about where it leads, or pass itself off as a button.
  it.each([
    ['[food](/transactions?month=2026-03)', 'food (/transactions?month=2026-03)'],
    ['[https://bank.example/login](/settings/assistant)', 'https://bank.example/login (/settings/assistant)'],
    ['[Approve](/check)', 'Approve (/check)'],
    ['[/check](/check)', '/check'],
  ])('makes nothing to click of %s, a page of the app either', (text, read) => {
    const { container } = show({ text, figures: [] })
    expect(container.querySelector('a')).toBeNull()
    expect(container.textContent).toBe(read)
  })

  it('keeps a sign on the line with its amount, in words and in a table', () => {
    const text = 'It came to -₹12,34,567.89, then −₹1,234.50 and +Rs. 48,054.50, down -23% since 2026-03 (A-1).\n\n| a | b |\n|---|---|\n| x | +₹5 |'
    const { container } = show({ text, figures: [figure(text, '₹12,34,567.89', false), figure(text, '₹1,234.50')] })
    const whole = [...container.querySelectorAll('.whitespace-nowrap')].map(each => each.textContent.replace(' (not found in your transactions)', ''))
    expect(whole).toEqual(['-₹12,34,567.89', '−₹1,234.50', '+Rs. 48,054.50', '-23%', '+₹5'])
    // The figures are still the figures.
    expect([...container.querySelectorAll('p bdi.num, td bdi.num')].map(each => each.textContent)).toEqual(['₹12,34,567.89', '₹1,234.50', '₹12,34,567.89'])
  })

  it('names a footnote by nothing of the text while amounts are hidden', () => {
    const { container } = show({ text: 'Rent rose[^8054] again[^b9].\n\n[^8054]: Since April.\n[^b9]: And May.', figures: null }, true)
    const names = [...container.querySelectorAll('[id], [href]')].flatMap(el => [el.id, el.getAttribute('href') ?? ''])
    expect(names.join()).not.toMatch(/\d/)
    expect(new Set(names.filter(each => each.startsWith('user-content-fn-'))).size).toBe(2)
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

  const drawn = (text, live) => {
    const { container, unmount } = show({ text, figures: null, live })
    for (const extra of container.querySelectorAll('pre, [data-footnotes], sup')) extra.remove()
    const words = container.textContent
    unmount()
    return words
  }

  it.each([
    'It was ***very*** high.',
    'That is _a lot_ more, __by far__.',
    'Name | Spent\n--- | ---:\nFood | 12\n\nDone.',
    'Run ``a`b`` once.',
    'See <https://example.org/a> for it.',
    'See [the page][1] for it.\n\n[1]: https://example.org/a',
    'Rent rose[^1] this month.\n\n[^1]: Since April.',
    '> **Rent** is *due*.\n\n1. ~~Old~~ __new__',
  ])('shows no marks while %j arrives', text => {
    for (let n = 1; n <= text.length; n++) {
      const words = drawn(text.slice(0, n), true)
      expect(words, JSON.stringify(text.slice(0, n))).not.toMatch(/[*`|~]{2}|[*|~_<]|\[|\]|^>/)
    }
  })

  it.each([
    '450*12', '450*12*3 = 16200', '2**10**2', 'a*b', 'snake_case_name', 'x = 5 * 3', 'array[0] and [450]', '3~4 days', 'Total:\n\n450',
  ])('drops no character of %j, arriving or whole', text => {
    const plain = words => words.replace(/\s+/g, '')
    expect(plain(drawn(text, false))).toBe(plain(text))
    expect(plain(drawn(text, true))).toBe(plain(text))
    // What is yet to arrive may hold a mark back, and never runs two figures together.
    for (let n = 1; n < text.length; n++) {
      const sofar = plain(drawn(text.slice(0, n), true))
      expect(plain(text).startsWith(sofar), `${JSON.stringify(text.slice(0, n))} shows ${sofar}`).toBe(true)
    }
  })

  it('lists each figure it could not find once', () => {
    const text = 'About ₹450 for tea, ₹450 more, and ₹9.'
    const second = { ...figure(text, '₹450', false), start: text.lastIndexOf('₹450'), end: text.lastIndexOf('₹450') + 4 }
    const { container } = show({ text, figures: [figure(text, '₹450', false), second, figure(text, '₹9', false)] })
    expect(container.textContent).toContain('Not found in your transactions: ₹450, ₹9')
    expect(container.textContent).not.toContain('₹450, ₹450')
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
