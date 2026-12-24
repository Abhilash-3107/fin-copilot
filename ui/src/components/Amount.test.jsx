import { describe, it, expect, beforeEach } from 'vitest'
import { render, renderHook, screen, fireEvent } from '@testing-library/react'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import Amount, { Percent, formatRupees, formatRupeesCompact, maskRupees, useMoney, HIDDEN_FIGURE } from './Amount.jsx'

function renderWithPrivacy(ui) {
  return render(<PrivacyProvider>{ui}</PrivacyProvider>)
}

beforeEach(() => {
  localStorage.clear()
})

describe('formatRupees', () => {
  it('formats a plain magnitude with en-IN grouping', () => {
    expect(formatRupees(123456.5, { decimals: 2 })).toBe('₹1,23,456.50')
  })

  it('drops decimals when asked', () => {
    expect(formatRupees(1234.9, { decimals: 0 })).toBe('₹1,235')
  })

  it('prefixes a minus for debits and a plus for credits', () => {
    expect(formatRupees(250, { decimals: 2, debitCredit: 'debit' })).toBe('−₹250.00')
    expect(formatRupees(250, { decimals: 2, debitCredit: 'credit' })).toBe('+₹250.00')
  })

  it('renders the magnitude regardless of the raw value sign', () => {
    expect(formatRupees(-250, { decimals: 0, debitCredit: 'debit' })).toBe('−₹250')
  })

  it('keeps the minus on a plain negative value', () => {
    // A Kept tile in a month that went over, or a category net after a big
    // refund, must not read as a positive amount.
    expect(formatRupees(-20543, { decimals: 0 })).toBe('−₹20,543')
    expect(formatRupees(20543, { decimals: 0 })).toBe('₹20,543')
  })
})

describe('<Amount> polarity', () => {
  // Red is for a change in the bad direction, never for a plain debit.
  it('shows a debit in the surrounding ink with a minus, never red or green', () => {
    renderWithPrivacy(<Amount value={250} debitCredit="debit" />)
    const el = screen.getByText('−₹250.00')
    expect(el.className).not.toMatch(/red|green|emerald/)
  })

  it('shows a credit in green with a plus', () => {
    renderWithPrivacy(<Amount value={250} debitCredit="credit" />)
    expect(screen.getByText('+₹250.00')).toHaveClass('text-positive')
  })

  it('leaves a plain figure in the surrounding ink', () => {
    renderWithPrivacy(<Amount value={250} />)
    expect(screen.getByText('₹250.00').className).not.toMatch(/red|green|emerald/)
  })

  it('keeps a credit green when privacy mode blurs it', () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    const { container } = renderWithPrivacy(<Amount value={250} debitCredit="credit" />)
    expect(container.firstChild).toHaveClass('text-positive')
  })
})

describe('<Amount> tone', () => {
  it('uses tabular figures so a column of amounts lines up', () => {
    renderWithPrivacy(<Amount value={250} />)
    expect(screen.getByText('₹250.00')).toHaveClass('num')
    expect(screen.getByText('₹250.00')).toHaveClass('num')
  })

  it('is auto by default: positive for money in, plain ink for money out', () => {
    renderWithPrivacy(<><Amount value={1} debitCredit="credit" /><Amount value={2} debitCredit="debit" /></>)
    expect(screen.getByText('+₹1.00')).toHaveClass('text-positive')
    expect(screen.getByText('−₹2.00').className).not.toMatch(/text-(positive|negative)/)
  })

  it('can be neutral even for money in', () => {
    renderWithPrivacy(<Amount value={250} debitCredit="credit" tone="neutral" />)
    expect(screen.getByText('+₹250.00').className).not.toMatch(/text-(positive|negative)/)
  })

  it('can be told positive, negative or muted outright', () => {
    renderWithPrivacy(<><Amount value={1} tone="positive" /><Amount value={2} tone="negative" /><Amount value={3} tone="muted" /></>)
    expect(screen.getByText('₹1.00')).toHaveClass('text-positive')
    expect(screen.getByText('₹2.00')).toHaveClass('text-negative')
    expect(screen.getByText('₹3.00')).toHaveClass('text-muted')
  })

  it('keeps tone and tabular figures when the figure is blurred', () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    const { container } = renderWithPrivacy(<Amount value={250} tone="negative" />)
    expect(container.firstChild).toHaveClass('text-negative', 'num')
  })
})

describe('<Amount>', () => {
  it('renders the formatted amount when privacy mode is off', () => {
    renderWithPrivacy(<Amount value={2500} decimals={0} />)
    expect(screen.getByText('₹2,500')).toBeInTheDocument()
  })

  it('keeps the value in the DOM but blurred when privacy mode is on', () => {
    // localStorage seeds the provider as hidden.
    localStorage.setItem('fc_privacy_hidden', '1')
    renderWithPrivacy(<Amount value={2500} decimals={0} />)

    const el = screen.getByText('₹2,500')
    expect(el).toHaveClass('blur-[max(5px,0.3em)]')
    expect(el).toHaveClass('select-none')
  })

  it('tells a screen reader the amount is hidden and never reads the figure', () => {
    // An aria-label on a plain span is ignored, so the blurred text is
    // aria-hidden and a visually hidden phrase stands in for it.
    localStorage.setItem('fc_privacy_hidden', '1')
    const { container } = renderWithPrivacy(<Amount value={2500} decimals={0} />)

    expect(screen.getByText('₹2,500')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByText('₹2,500')).toHaveAttribute('data-privacy-mask')
    expect(screen.getByText('Amount hidden')).toHaveClass('sr-only')
    // The text a screen reader would reach: everything outside aria-hidden.
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    let readable = ''
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.parentElement.closest('[aria-hidden="true"]')) readable += n.nodeValue
    }
    expect(readable).not.toMatch(/₹|2,500/)
  })

  it('passes className and style through, hidden or not', () => {
    const { container, unmount } = renderWithPrivacy(
      <Amount value={2500} decimals={0} className="font-semibold" style={{ color: 'rgb(52, 211, 153)' }} />,
    )
    expect(container.firstChild).toHaveClass('font-semibold')
    expect(container.firstChild).toHaveStyle({ color: 'rgb(52, 211, 153)' })
    unmount()

    localStorage.setItem('fc_privacy_hidden', '1')
    const hidden = renderWithPrivacy(
      <Amount value={2500} decimals={0} className="font-semibold" style={{ color: 'rgb(52, 211, 153)' }} />,
    )
    expect(hidden.container.firstChild).toHaveClass('font-semibold')
    expect(hidden.container.firstChild).toHaveStyle({ color: 'rgb(52, 211, 153)' })
  })

  it('toggles blur when the Shift+P shortcut fires', () => {
    renderWithPrivacy(<Amount value={2500} decimals={0} />)

    expect(screen.getByText('₹2,500')).not.toHaveClass('blur-[max(5px,0.3em)]')

    fireEvent.keyDown(window, { key: 'P', shiftKey: true })
    expect(screen.getByText('₹2,500')).toHaveClass('blur-[max(5px,0.3em)]')

    fireEvent.keyDown(window, { key: 'P', shiftKey: true })
    expect(screen.getByText('₹2,500')).not.toHaveClass('blur-[max(5px,0.3em)]')
  })
})

describe('formatRupeesCompact', () => {
  it('writes lakh and crore, one decimal at most, no trailing zero', () => {
    expect(formatRupeesCompact(150000)).toBe('₹1.5L')
    expect(formatRupeesCompact(23000000)).toBe('₹2.3Cr')
    expect(formatRupeesCompact(200000)).toBe('₹2L')
    expect(formatRupeesCompact(10000000)).toBe('₹1Cr')
  })

  it('writes thousands as k and small amounts whole', () => {
    expect(formatRupeesCompact(12500)).toBe('₹12.5k')
    expect(formatRupeesCompact(12000)).toBe('₹12k')
    expect(formatRupeesCompact(950)).toBe('₹950')
    expect(formatRupeesCompact(0)).toBe('₹0')
  })

  it('moves up a unit when rounding would reach the next one', () => {
    expect(formatRupeesCompact(99960)).toBe('₹1L')
    expect(formatRupeesCompact(9999000)).toBe('₹1Cr')
  })

  it('keeps the minus on a negative figure', () => {
    expect(formatRupeesCompact(-150000)).toBe('−₹1.5L')
  })
})

describe('<Percent>', () => {
  it('renders a fraction as a whole percentage when privacy mode is off', () => {
    renderWithPrivacy(<Percent value={0.314} />)
    expect(screen.getByText('31%')).not.toHaveClass('blur-[max(5px,0.3em)]')
  })

  it('blurs and labels the percentage when privacy mode is on', () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    renderWithPrivacy(<Percent value={0.314} />)

    const el = screen.getByText('31%')
    expect(el).toHaveClass('blur-[max(5px,0.3em)]')
    expect(el).toHaveClass('select-none')
    expect(el).toHaveAttribute('aria-hidden', 'true')
    expect(el).toHaveAttribute('data-privacy-mask')
    expect(screen.getByText('Percentage hidden')).toHaveClass('sr-only')
  })

  it('passes className and style through, hidden or not', () => {
    const style = { color: 'rgb(52, 211, 153)' }
    const { container, unmount } = renderWithPrivacy(<Percent value={0.3} className="font-semibold" style={style} />)
    expect(container.firstChild).toHaveClass('font-semibold')
    expect(container.firstChild).toHaveStyle(style)
    unmount()

    localStorage.setItem('fc_privacy_hidden', '1')
    const hidden = renderWithPrivacy(<Percent value={0.3} className="font-semibold" style={style} />)
    expect(hidden.container.firstChild).toHaveClass('font-semibold')
    expect(hidden.container.firstChild).toHaveStyle(style)
  })

  it('follows the Shift+P shortcut like an amount does', () => {
    renderWithPrivacy(<Percent value={0.5} />)
    fireEvent.keyDown(window, { key: 'P', shiftKey: true })
    expect(screen.getByText('50%')).toHaveClass('blur-[max(5px,0.3em)]')
  })
})

describe('useMoney', () => {
  const wrapper = ({ children }) => <PrivacyProvider>{children}</PrivacyProvider>

  it('formats amounts and chart ticks while amounts are shown', () => {
    const { result } = renderHook(() => useMoney(), { wrapper })
    expect(result.current.money(2500, { decimals: 0 })).toBe('₹2,500')
    expect(result.current.tick(12000)).toBe('₹12k')
    expect(result.current.compact(150000)).toBe('₹1.5L')
  })

  it('returns a mask and no digits while amounts are hidden', () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    const { result } = renderHook(() => useMoney(), { wrapper })
    expect(result.current.money(2500, { decimals: 0 })).toBe(HIDDEN_FIGURE)
    expect(result.current.tick(12000)).toBe(HIDDEN_FIGURE)
    expect(result.current.compact(150000)).toBe(HIDDEN_FIGURE)
  })
})

describe('maskRupees', () => {
  it('masks every amount in a sentence, with or without a sign or decimals', () => {
    expect(maskRupees('Opening balance ₹12,000.50 does not match the closing balance −₹1,00,000.'))
      .toBe(`Opening balance ${HIDDEN_FIGURE} does not match the closing balance ${HIDDEN_FIGURE}.`)
  })

  it('masks a minus written after the rupee sign, as Python formats a negative', () => {
    expect(maskRupees('Closing balance ₹-1,234.00 is short.')).toBe(`Closing balance ${HIDDEN_FIGURE} is short.`)
  })

  it('leaves text with no amount alone', () => {
    expect(maskRupees('Policy added.')).toBe('Policy added.')
  })

  it.each([
    'Rs 12,500', 'Rs. 12,500', 'Rs12500', 'rs 500', 'INR 900', 'INR-900', '12500/-', 'Rs 500/-', '₹500/-',
    '₹५००', '₹௫௦௦', '₹1.5 lakh', '₹2 crore', '₹5L', '₹2.3Cr', '₹12k', '1.5 lakh', '2 crores', '900 rupees', '900 INR',
    '500 ₹', '₹ -1,234.00', '+Rs 40',
  ])('masks %s whole', amount => {
    expect(maskRupees(`Paid ${amount}, then left`)).toBe(`Paid ${HIDDEN_FIGURE}, then left`)
  })

  it.each([
    '12 transactions on 5 October 2026', 'Kotak 4321', 'cars 5', 'letters 40', '5 kg of rice', 'Rs', 'inr-only account',
  ])('leaves %s alone', text => {
    expect(maskRupees(text)).toBe(text)
  })

  it('keeps the word after an amount', () => {
    expect(maskRupees('₹500 lunch and ₹40 kebab')).toBe(`${HIDDEN_FIGURE} lunch and ${HIDDEN_FIGURE} kebab`)
  })
})
