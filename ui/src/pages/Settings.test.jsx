import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import { Routes, Route, Link, useLocation } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
// The real useToast returns a useCallback-stable function; mirror that here so
// components with a [toast]-dependent effect don't loop under test.
const noopToast = () => {}
vi.mock('../contexts/ToastContext.jsx', () => ({
  ToastProvider: ({ children }) => children,
  useToast: () => noopToast,
}))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import Settings from './Settings.jsx'

function Where() {
  const { pathname, search } = useLocation()
  return <p data-testid="where">{pathname + search}</p>
}

function renderSettings(entry = '/settings/categorising') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <PrivacyProvider>
        <Routes>
          <Route path="settings/:view?" element={<Settings />} />
          <Route path="*" element={<p>elsewhere</p>} />
        </Routes>
      </PrivacyProvider>
      <Link to="/settings">Settings entry</Link>
      <Where />
    </MemoryRouter>
  )
}

const settingsNav = () => screen.getByRole('navigation', { name: 'Settings' })

describe('Settings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockImplementation(path => {
      if (path === '/config') return Promise.resolve({ dev_mode: false, confidence_threshold: 0.85 })
      if (path === '/annotations/learned-rules') return Promise.resolve([])
      if (path === '/embeddings/coverage') return Promise.resolve({ ready: 36, total: 44, unavailable: null })
      if (path === '/config/llm') return Promise.resolve({ llm_provider: 'ollama', ollama_url: 'http://localhost:11434', ollama_model: 'qwen3.5:4b', llm_base_url: '', llm_model: '', llm_api_key_set: false })
      return Promise.resolve([])
    })
    mockApi.put.mockResolvedValue({ dev_mode: false, confidence_threshold: 0.7 })
  })

  it('lists the seven views as links, not tabs, with the current one marked', async () => {
    renderSettings('/settings/rules')
    const links = within(settingsNav()).getAllByRole('link')
    expect(links.map(l => [l.textContent, l.getAttribute('href')])).toEqual([
      ['Categorising', '/settings/categorising'],
      ['Categories', '/settings/categories'],
      ['Payees and rules', '/settings/rules'],
      ['Assistant', '/settings/assistant'],
      ['Changes', '/settings/changes'],
      ['Your data', '/settings/data'],
      ['Appearance', '/settings/appearance'],
    ])
    expect(links.map(l => l.getAttribute('aria-current'))).toEqual([null, null, 'page', null, null, null, null])
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
    await screen.findByRole('heading', { name: 'Remembered payees' })
  })

  const exact = () => fireEvent.click(screen.getByRole('button', { name: 'Set the exact level' }))
  const level = () => screen.getByRole('group', { name: 'When to ask you' })
  const checked = () => within(level()).queryAllByRole('radio').filter(r => r.checked).map(r => r.closest('label').textContent)
  const serveThreshold = value => {
    const base = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path === '/config' ? Promise.resolve({ dev_mode: false, confidence_threshold: value }) : base(path)))
  }

  it('has which AI, when to ask you and developer mode on Categorising', async () => {
    renderSettings()
    expect(await screen.findByRole('heading', { name: 'Which AI does the categorising' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'When to ask you' })).toBeInTheDocument()
    expect(within(level()).getAllByRole('radio').map(r => r.closest('label').textContent)).toEqual([
      'Ask me moreFewer mistakes, more to check.',
      'BalancedAsks when it is not fairly sure.',
      'Ask me lessLess to check, a few more mistakes.',
    ])
    expect(checked()).toEqual(['BalancedAsks when it is not fairly sure.'])
    expect(screen.queryByRole('slider')).not.toBeInTheDocument()
    exact()
    expect(screen.getByRole('slider')).toBeInTheDocument()
    expect(screen.getByText('85% sure')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Developer mode' })).toBeInTheDocument()
    expect(screen.getByText(/in Check/)).toBeInTheDocument()
    expect(mockApi.put).not.toHaveBeenCalled()
  })

  it('shows a stored level that is none of the three as it is, and writes nothing on opening', async () => {
    serveThreshold(0.8)
    renderSettings()
    expect(await screen.findByRole('slider')).toHaveValue('0.8')
    expect(screen.getByText('80% sure')).toBeInTheDocument()
    expect(checked()).toEqual([])
    expect(mockApi.put).not.toHaveBeenCalled()
  })

  it('saves one of the three as soon as it is chosen', async () => {
    mockApi.put.mockResolvedValue({ dev_mode: false, confidence_threshold: 0.95 })
    renderSettings()
    await screen.findByRole('heading', { name: 'When to ask you' })
    await act(async () => { fireEvent.click(within(level()).getByRole('radio', { name: /Ask me more/ })) })
    expect(mockApi.put).toHaveBeenCalledWith('/config', { confidence_threshold: 0.95 })
    expect(checked()).toEqual(['Ask me moreFewer mistakes, more to check.'])
  })

  it('has no filled button until there is something to save', async () => {
    renderSettings()
    await screen.findByRole('heading', { name: 'Which AI does the categorising' })
    exact()
    for (const save of screen.getAllByRole('button', { name: 'Save' })) expect(save.className).not.toMatch(/bg-accent/)
    fireEvent.click(screen.getByRole('radio', { name: /^None/ }))
    expect(screen.getAllByRole('button', { name: 'Save' }).filter(b => /bg-accent/.test(b.className))).toHaveLength(1)
  })

  it('words the slider and the unsaved hint for a person, with no preview outside developer mode', async () => {
    renderSettings()
    await screen.findByRole('heading', { name: 'When to ask you' })
    exact()
    const slider = screen.getByRole('slider', { name: 'Ask you about guesses less sure than this' })
    fireEvent.change(slider, { target: { value: '0.7' } })
    expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
    expect(screen.queryByText(/Preview below/)).not.toBeInTheDocument()
  })

  it('keeps an unsaved slider draft when you look at another view and come back', async () => {
    renderSettings()
    await screen.findByRole('heading', { name: 'When to ask you' })
    exact()
    fireEvent.change(screen.getByRole('slider'), { target: { value: '0.7' } })
    fireEvent.click(within(settingsNav()).getByRole('link', { name: 'Payees and rules' }))
    await screen.findByRole('heading', { name: 'Remembered payees' })
    fireEvent.click(within(settingsNav()).getByRole('link', { name: 'Categorising' }))
    expect(await screen.findByText('70% sure')).toBeInTheDocument()
    expect(screen.getByText('Not saved yet.')).toBeInTheDocument()
  })

  it.each([
    ['/settings', '/settings/categorising'],
    ['/settings/model', '/settings/categorising'],
    ['/settings/sorting', '/settings/categorising'],
    ['/settings/developer', '/settings/categorising'],
    ['/settings?tab=ai', '/settings/categorising'],
    ['/settings?tab=general', '/settings/categorising'],
    ['/settings?tab=teach', '/settings/categorising'],
    ['/settings?tab=insights', '/settings/categorising'],
    ['/settings?tab=data', '/settings/data'],
    ['/settings/nope', '/settings/categorising'],
  ])('%s opens %s', async (from, to) => {
    renderSettings(from)
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(to))
  })

  it('names the tab for the view: "<View> - Settings"', async () => {
    renderSettings('/settings/rules')
    await waitFor(() => expect(document.title).toBe('Payees and rules - Settings - Unomic'))
  })

  it('loads the AI form, with the machinery behind Advanced', async () => {
    renderSettings()
    await screen.findByRole('heading', { name: 'Which AI does the categorising' })
    // The machinery sits behind Advanced: Ollama is only the AI provider until it opens.
    expect(screen.getAllByText('Ollama')).toHaveLength(1)
    expect(screen.queryByText('Matching similar transactions')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }))
    expect(await screen.findByText('Matching similar transactions')).toBeInTheDocument()
    await screen.findByText('36 of 44 transactions ready to match')
    // "Ollama" now also appears as the matching provider.
    expect(screen.getAllByText('Ollama')).toHaveLength(2)
    expect(screen.getByRole('button', { name: /Test connection/ })).toBeInTheDocument()
  })

  it('labels learned rules by payee and marks money-in rules', async () => {
    mockApi.get.mockImplementation(path => {
      if (path === '/config') return Promise.resolve({ dev_mode: false, confidence_threshold: 0.85 })
      if (path === '/annotations/learned-rules') return Promise.resolve([
        // The server names the payee; the internal key is never shown.
        { counterparty_key: 'RAVI KUMAR', payee: 'Ravi Kumar', merchant: null, category: 'Self Transfers',
          subcategory: 'Self Transfer', support: 3, total: 3, purity: 1, direction: 'credit' },
        { counterparty_key: 'PRACTO TECHNOLO', payee: 'Practo', merchant: 'Practo', category: 'Health',
          subcategory: null, support: 3, total: 3, purity: 1, direction: 'debit',
          only_for: 'Health › Pharmacy' },
      ])
      return Promise.resolve([])
    })
    renderSettings('/settings/rules')
    await waitFor(() => expect(screen.getByText('Ravi Kumar')).toBeInTheDocument())
    expect(screen.getAllByText('money in')).toHaveLength(1)
    expect(screen.getAllByText(/^Only transactions that look like/)).toHaveLength(1)
    expect(screen.getByText('Only transactions that look like Health › Pharmacy')).toBeInTheDocument()
    // One name for this list, and the count reads as a sentence.
    expect(screen.getByRole('heading', { name: 'Remembered payees' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Chosen' })).toBeInTheDocument()
    expect(screen.getAllByText('3 of 3 times')).toHaveLength(2)
    expect(screen.getByText('Practo')).toBeInTheDocument()
    expect(screen.queryByText('RAVI KUMAR')).not.toBeInTheDocument()
    expect(screen.queryByText('PRACTO TECHNOLO')).not.toBeInTheDocument()
    // The link filters by payee, not by the typed merchant name.
    expect(screen.getByRole('link', { name: 'Practo' })).toHaveAttribute('href', '/transactions?payee_key=PRACTO+TECHNOLO')
  })

  it('removes every row of a payee at once, and leaves its money in', async () => {
    const row = { counterparty_key: 'ZOMATO LTD', payee: 'Zomato', category: 'Food & Dining', support: 1, total: 1 }
    const baseGet = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path === '/annotations/learned-rules' ? Promise.resolve([
      { ...row, subcategory: 'Restaurants', direction: 'debit', only_for: 'Food & Dining › Restaurants' },
      { ...row, subcategory: 'Groceries', direction: 'debit', only_for: 'Food & Dining › Food Delivery' },
      { ...row, category: 'Income', subcategory: 'Cashback', direction: 'credit', only_for: null },
    ]) : baseGet(path)))
    mockApi.delete.mockResolvedValue({ change_id: null })
    renderSettings('/settings/rules')
    expect(await screen.findAllByRole('link', { name: 'Zomato' })).toHaveLength(3)
    expect(screen.getByText(/If it has more than one row, they all go; money in is kept apart/)).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'Stop categorising Zomato on its own' })[0])
    await waitFor(() => expect(screen.getAllByRole('link', { name: 'Zomato' })).toHaveLength(1))
    expect(mockApi.delete).toHaveBeenCalledWith('/annotations/learned-rules/ZOMATO%20LTD?direction=debit')
    expect(screen.getByRole('button', { name: 'Stop categorising Zomato (money in) on its own' })).toBeInTheDocument()
  })

  it('writes the view into the path when you pick one', async () => {
    renderSettings()
    await screen.findByRole('heading', { name: 'Which AI does the categorising' })
    fireEvent.click(within(settingsNav()).getByRole('link', { name: 'Your data' }))
    expect(screen.getByTestId('where').textContent).toBe('/settings/data')
    expect(within(settingsNav()).getByRole('link', { name: 'Your data' })).toHaveAttribute('aria-current', 'page')
    await screen.findByText('No restore points yet')
  })
})

describe('Settings when the API fails', () => {
  const baseGet = path => {
    if (path === '/config') return Promise.resolve({ dev_mode: false, confidence_threshold: 0.85 })
    if (path === '/config/llm') return Promise.resolve({ llm_provider: 'ollama', ollama_url: 'http://localhost:11434', ollama_model: 'qwen3.5:4b', llm_base_url: '', llm_model: '', llm_api_key_set: false })
    if (path === '/categories/tidy-up') return Promise.resolve({ duplicates: [], orphans: [] })
    return Promise.resolve([])
  }
  const down = () => Promise.reject(new TypeError('Failed to fetch'))

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('says the settings could not load instead of showing defaults, and recovers on Retry', async () => {
    let failing = true
    mockApi.get.mockImplementation(path => (failing && path === '/config' ? down() : baseGet(path)))
    renderSettings()
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your settings.")
    expect(screen.queryByText('Developer mode')).not.toBeInTheDocument()
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Developer mode')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the other views usable when only the settings failed', async () => {
    mockApi.get.mockImplementation(path => (path === '/config' ? down() : baseGet(path)))
    renderSettings()
    expect(await screen.findByRole('heading', { name: 'Which AI does the categorising' })).toBeInTheDocument()
  })

  it('names each failed block on the Rules view and never shows its empty text', async () => {
    let failing = true
    mockApi.get.mockImplementation(path => (
      failing && ['/rules', '/policies', '/annotations/learned-rules'].includes(path) ? down() : baseGet(path)
    ))
    renderSettings('/settings/rules')
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(3))
    const text = screen.getAllByRole('alert').map(a => a.textContent).join(' ')
    expect(text).toContain("Couldn't load your rules.")
    expect(text).toContain("Couldn't load your rules for small payments.")
    expect(text).toContain("Couldn't load your remembered payees.")
    expect(screen.queryByText(/No remembered payees yet/)).not.toBeInTheDocument()
    expect(screen.queryByText(/No rule for small payments yet/)).not.toBeInTheDocument()
    failing = false
    for (const retry of screen.getAllByRole('button', { name: 'Retry' })) fireEvent.click(retry)
    expect(await screen.findByText(/No remembered payees yet/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('says the categories could not load', async () => {
    let failing = true
    mockApi.get.mockImplementation(path => (failing && path.startsWith('/categories') ? down() : baseGet(path)))
    renderSettings('/settings/categories')
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your categories.")
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('says the model settings could not load instead of loading forever', async () => {
    let failing = true
    mockApi.get.mockImplementation(path => (failing && path === '/config/llm' ? down() : baseGet(path)))
    renderSettings()
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your model settings.")
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument()
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('heading', { name: 'Which AI does the categorising' })).toBeInTheDocument()
  })
})
