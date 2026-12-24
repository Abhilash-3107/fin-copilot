import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'

const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
// Stable toast, like the real useCallback one (see ToastContext test-mock gotcha).
const noopToast = () => {}
vi.mock('../contexts/ToastContext.jsx', () => ({
  ToastProvider: ({ children }) => children,
  useToast: () => noopToast,
}))

// The running job, as the app-wide tracker reports it.
const jobState = vi.hoisted(() => ({ job: null }))
vi.mock('../contexts/AnnotationJobContext.jsx', () => ({
  useAnnotationJob: () => ({ job: jobState.job }),
}))

import ModelSettings from './ModelSettings.jsx'

const CONFIG = {
  llm_provider: 'ollama',
  ollama_url: 'http://localhost:11434',
  ollama_model: 'qwen3.5:4b',
  llm_base_url: '',
  llm_model: '',
  llm_api_key_set: false,
  embedding_provider: 'ollama',
}

// Every route the screen reads; a test overrides the ones it cares about.
const LOCAL = { extra_installed: true, model_present: true, quant: 'Q4', size: 2.7 * 1024 ** 3 }
const READY = { ready: 36, total: 44, unavailable: null }
const serve = ({ cfg = CONFIG, health = { ollama: 'ok' }, coverage = READY } = {}) =>
  mockApi.get.mockImplementation(path => Promise.resolve(
    path === '/config/llm' ? cfg : path === '/health' ? health : path === '/embeddings/coverage' ? coverage : path === '/local-llm/status' ? LOCAL : {}
  ))

describe('ModelSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    jobState.job = null
    serve()
  })

  it('does not probe the old config when saving fails', async () => {
    // Review L3: save() swallowed its error, so the probe then validated the
    // previously saved config and could report green for settings never stored.
    mockApi.put.mockRejectedValue(new Error('disk full'))
    render(<ModelSettings />)
    fireEvent.click(await screen.findByText('Test connection'))
    await waitFor(() =>
      expect(screen.getByText('Settings were not saved, so nothing was tested.')).toBeInTheDocument())
    expect(mockApi.post).not.toHaveBeenCalledWith('/config/llm/test')
  })

  it('saves, then probes, when the save succeeds', async () => {
    mockApi.put.mockResolvedValue(CONFIG)
    mockApi.post.mockResolvedValue({ ok: true, detail: 'qwen3.5:4b responded' })
    render(<ModelSettings />)
    fireEvent.click(await screen.findByText('Test connection'))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/config/llm/test'))
    expect(mockApi.put.mock.invocationCallOrder[0])
      .toBeLessThan(mockApi.post.mock.invocationCallOrder[0])
  })

  const builtinRadio = () => screen.getByText('Built-in').closest('label').querySelector('input')
  // Opening it starts the coverage loading: wait for that, so no update lands after the test.
  const openAdvanced = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }))
    await screen.findByText(/transactions? ready to match|No categorised transactions/)
  }

  it('disables Built-in matching where the server cannot run it', async () => {
    serve({ health: { ollama: 'ok', local_embeddings_available: false } })
    render(<ModelSettings />)
    await screen.findByText('Which AI does the categorising')
    await openAdvanced()
    await screen.findByText(/Not available on this Python version/)
    expect(builtinRadio()).toBeDisabled()
  })

  it('keeps Built-in matching selectable when the server reports it available', async () => {
    serve({ health: { ollama: 'ok', local_embeddings_available: true } })
    render(<ModelSettings />)
    await screen.findByText('Which AI does the categorising')
    await openAdvanced()
    await screen.findByText('Built-in')
    expect(builtinRadio()).toBeEnabled()
    expect(screen.queryByText(/Not available on this Python version/)).not.toBeInTheDocument()
  })

  it('explains paused matching instead of suggesting Built-in', async () => {
    serve({
      cfg: { ...CONFIG, embedding_provider: 'local' },
      health: { embedding_provider: 'local', embeddings: 'unavailable', local_embeddings_available: false },
    })
    render(<ModelSettings />)
    await screen.findByText('Which AI does the categorising')
    await openAdvanced()
    await screen.findByText(/the built-in matcher isn't available\s+on this Python version/)
    expect(screen.queryByText(/Switch to Built-in/)).not.toBeInTheDocument()
  })

  it('keeps the machinery behind Advanced, in plain words', async () => {
    render(<ModelSettings />)
    await screen.findByText('Which AI does the categorising')
    expect(screen.queryByText('Matching similar transactions')).not.toBeInTheDocument()
    expect(screen.queryByText(/chat\/completions|vLLM|embedding/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-expanded', 'false')
    await openAdvanced()
    expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Matching similar transactions')).toBeInTheDocument()
    expect(screen.getByText(/categorise similar ones on its own/)).toBeInTheDocument()
    // Remembered payees are the rules list in Settings > Rules, a different thing.
    expect(screen.queryByText(/Remembered payees/)).not.toBeInTheDocument()
  })

  describe('which AI', () => {
    const labels = group => within(group).getAllByRole('radio').map(r => r.closest('label').querySelector(':scope > div > div').textContent)
    const main = () => screen.getByRole('group', { name: 'Which AI does the categorising' })
    const inside = () => screen.getByRole('group', { name: 'On this computer' })
    const open = async cfg => {
      serve({ cfg: { ...CONFIG, ...cfg } })
      render(<ModelSettings />)
      await screen.findByRole('heading', { name: 'Which AI does the categorising' })
    }

    it('offers three plain choices, with no add-on or address in them', async () => {
      await open({ llm_provider: 'none' })
      expect(labels(main())).toEqual(['Frontier model', 'On this computer', 'None'])
      expect(main()).not.toHaveTextContent(/add-on|URL|Ollama|OpenAI/)
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    })

    it('has Ollama and the built-in download inside On this computer, stored as before', async () => {
      mockApi.put.mockResolvedValue(CONFIG)
      await open()
      expect(within(main()).getByRole('radio', { name: /^On this computer/ })).toBeChecked()
      expect(labels(inside())).toEqual(['Ollama', 'Built-in download'])
      expect(within(inside()).getByRole('radio', { name: /^Ollama/ })).toBeChecked()
      // The usual address is not something to read; it can still be changed.
      expect(screen.queryByRole('textbox', { name: 'Ollama address' })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Change the Ollama address' }))
      expect(screen.getByRole('textbox', { name: 'Ollama address' })).toHaveFocus()
      fireEvent.click(within(inside()).getByRole('radio', { name: /^Built-in download/ }))
      await screen.findByText(/Model ready/)
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(mockApi.put).toHaveBeenCalledWith('/config/llm', expect.objectContaining({ llm_provider: 'local' })))
    })

    it('shows the address at once when it is not the usual one', async () => {
      await open({ ollama_url: 'http://box.local:11434' })
      expect(screen.getByRole('textbox', { name: 'Ollama address' })).toHaveValue('http://box.local:11434')
    })

    it('keeps the choice made inside when going to a frontier model and back', async () => {
      await open({ llm_provider: 'local' })
      await screen.findByText(/Model ready/)
      fireEvent.click(within(main()).getByRole('radio', { name: /^Frontier model/ }))
      expect(screen.getByRole('combobox', { name: 'Model' })).toBeInTheDocument()
      expect(screen.queryByRole('group', { name: 'On this computer' })).not.toBeInTheDocument()
      fireEvent.click(within(main()).getByRole('radio', { name: /^On this computer/ }))
      expect(within(inside()).getByRole('radio', { name: /^Built-in download/ })).toBeChecked()
      await screen.findByText(/Model ready/)
    })
  })

  describe('online', () => {
    const LUNA = { ...CONFIG, llm_provider: 'openai', llm_base_url: 'https://api.openai.com/v1', llm_model: 'gpt-6-luna', llm_api_key_set: true }
    const open = async cfg => {
      serve({ cfg })
      mockApi.put.mockResolvedValue(LUNA)
      render(<ModelSettings />)
      await screen.findByRole('heading', { name: 'Which AI does the categorising' })
    }
    const pick = name => fireEvent.click(screen.getByRole('radio', { name }))
    const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

    const model = () => screen.getByRole('combobox', { name: 'Model' })
    const pickModel = value => fireEvent.change(model(), { target: { value } })

    it('shows the saved model in the list, and says who gets the details', async () => {
      await open(LUNA)
      expect(screen.getByRole('radio', { name: /^Frontier model/ })).toBeChecked()
      expect(model()).toHaveDisplayValue('GPT-6 Luna')
      expect(within(model()).getByRole('group', { name: 'OpenAI' })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent('Categorising uses GPT-6 Luna from OpenAI')
      expect(screen.getByLabelText('OpenAI API key')).toHaveAccessibleDescription(/A key is saved/)
      expect(screen.queryByLabelText('Address of the service')).not.toBeInTheDocument()
    })

    it('needs only a key for a listed model, and asks for it', async () => {
      await open(CONFIG)
      pick(/^Frontier model/)
      expect(model()).toHaveDisplayValue('GPT-6 Luna')
      save()
      expect(await screen.findByText('Enter your OpenAI API key.')).toBeInTheDocument()
      expect(mockApi.put).not.toHaveBeenCalled()
      type('OpenAI API key', 'sk-mine')
      // The same company takes the same key.
      pickModel('gpt-6.3-astra')
      expect(screen.getByLabelText('OpenAI API key')).toHaveValue('sk-mine')
      save()
      await waitFor(() => expect(mockApi.put).toHaveBeenCalledWith('/config/llm', expect.objectContaining({
        llm_provider: 'openai', llm_base_url: 'https://api.openai.com/v1', llm_model: 'gpt-6.3-astra', llm_api_key: 'sk-mine' })))
    })

    it('starts another model empty, keeps what is typed, and never carries a key over', async () => {
      await open(LUNA)
      type('OpenAI API key', 'sk-openai')
      pickModel('another')
      expect(screen.getByLabelText('Address of the service')).toHaveValue('')
      expect(screen.getByLabelText('API key')).toHaveValue('')
      expect(screen.getByLabelText('API key')).toHaveAccessibleDescription(/belongs to another service/)
      save()
      expect(await screen.findByText('Enter the address of the service.')).toBeInTheDocument()
      expect(mockApi.put).not.toHaveBeenCalled()
      type('Address of the service', 'https://openrouter.ai/api/v1')
      pickModel('gpt-6-luna')
      pickModel('another')
      expect(screen.getByLabelText('Address of the service')).toHaveValue('https://openrouter.ai/api/v1')
      pick(/^None/)
      pick(/^Frontier model/)
      expect(screen.getByLabelText('Address of the service')).toHaveValue('https://openrouter.ai/api/v1')
    })

    it('shows a saved model that is not listed with its address and name', async () => {
      await open({ ...LUNA, llm_base_url: 'https://openrouter.ai/api/v1', llm_model: 'some/model' })
      expect(model()).toHaveDisplayValue('Another model…')
      expect(screen.getByLabelText('Address of the service')).toHaveValue('https://openrouter.ai/api/v1')
      expect(screen.getByLabelText('Model name')).toHaveValue('some/model')
    })

    it('leaves the saved service alone when turning AI off by way of another model', async () => {
      await open(LUNA)
      pickModel('another')
      pick(/^None/)
      save()
      await waitFor(() => expect(mockApi.put).toHaveBeenCalledWith('/config/llm', expect.objectContaining({
        llm_provider: 'none', llm_base_url: LUNA.llm_base_url, llm_model: 'gpt-6-luna' })))
    })
  })

  describe('status', () => {
    it('leads with which model is sorting and that it is reachable', async () => {
      serve({ health: { ollama: 'ok' } })
      render(<ModelSettings />)
      expect(await screen.findByRole('status')).toHaveTextContent(
        'Categorising uses qwen3.5:4b through Ollama on your computer. It is reachable.')
    })

    it('says sorting uses rules and remembered payees only when Ollama is down', async () => {
      serve({ health: { ollama: 'unavailable', ai_message: "Ollama isn't reachable right now, so only your rules your rules and remembered payees only." } })
      render(<ModelSettings />)
      expect(await screen.findByRole('status')).toHaveTextContent('rules and remembered payees only')
    })

    it('says the same when no model is chosen', async () => {
      serve({ cfg: { ...CONFIG, llm_provider: 'none' }, health: { ollama: 'ok', ai_message: '' } })
      render(<ModelSettings />)
      expect(await screen.findByRole('status')).toHaveTextContent('Only your rules and remembered payees are categorising')
    })

    it('does not claim a hosted model is reachable before it is tested', async () => {
      serve({ cfg: { ...CONFIG, llm_provider: 'openai', llm_model: 'gpt-4o-mini', llm_base_url: 'https://api.example.com/v1' }, health: { ollama: 'ok' } })
      render(<ModelSettings />)
      expect(await screen.findByRole('status')).toHaveTextContent('Use Test connection to check that it is reachable')
    })
  })

  describe('ready to match', () => {
    const open = async (opts) => {
      serve(opts)
      render(<ModelSettings />)
      await screen.findByText('Which AI does the categorising')
      await openAdvanced()
    }
    const update = () => screen.queryByRole('button', { name: 'Update now' })

    it('says how many categorised transactions are ready, with one Update now when some are missing', async () => {
      mockApi.post.mockResolvedValue({ embedded: 8 })
      await open()
      expect(screen.getByText('36 of 44 transactions ready to match')).toBeInTheDocument()
      expect(screen.queryByText(/Forget/)).not.toBeInTheDocument()
      fireEvent.click(update())
      await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/embeddings/generate', {}))
      await waitFor(() => expect(update()).toBeEnabled())
    })

    it('has no Update now when everything sortable is ready', async () => {
      await open({ coverage: { ready: 44, total: 44, unavailable: null } })
      expect(screen.getByText('44 of 44 transactions ready to match')).toBeInTheDocument()
      expect(update()).not.toBeInTheDocument()
    })

    it('is disabled with the reason when matching is off', async () => {
      await open({ coverage: { ready: 0, total: 44, unavailable: 'Matching similar transactions is turned off. Turn it on under Advanced in Settings > Categorising.' } })
      expect(update()).toBeDisabled()
      expect(update()).toHaveAccessibleDescription(/turned off/)
    })

    it('is disabled with the reason when Ollama cannot be reached', async () => {
      await open({ health: { ollama: 'unavailable', embeddings: 'unavailable', embedding_provider: 'ollama' } })
      expect(update()).toBeDisabled()
      expect(update()).toHaveAccessibleDescription("Ollama isn't reachable right now.")
    })

    it('is disabled while a job runs, and says why', async () => {
      jobState.job = { id: 'j', status: 'running', kind: 'annotate' }
      await open()
      expect(update()).toBeDisabled()
      expect(update()).toHaveAccessibleDescription('Finance Copilot is busy categorising. Try again when it finishes.')
    })

    it('says so when there is nothing sorted to match yet', async () => {
      await open({ coverage: { ready: 0, total: 0, unavailable: null } })
      expect(screen.getByText(/No categorised transactions to match yet/)).toBeInTheDocument()
      expect(update()).not.toBeInTheDocument()
    })
  })
})
