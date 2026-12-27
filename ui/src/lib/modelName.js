// What a model is called, for those we know; any other is called by its id.
const NAMES = {
  'claude-haiku-5-5': 'Claude Haiku 5.5',
  'claude-sonnet-5-6': 'Claude Sonnet 5.6',
  'claude-opus-5-6': 'Claude Opus 5.6',
  'gpt-6-luna': 'GPT-6 Luna',
  'gpt-6.1-terra': 'GPT-6.1 Terra',
  'gpt-6.2-sol': 'GPT-6.2 Sol',
  'gpt-6.3-astra': 'GPT-6.3 Astra',
  'gpt-4o-mini': 'GPT-4o mini',
  'qwen3.5:4b': 'Qwen 3.5 4B',
  'qwen3.5-4b-q4_k_m': 'Qwen 3.5 4B',
}

export const modelName = id => (Object.hasOwn(NAMES, id) ? NAMES[id] : id)
