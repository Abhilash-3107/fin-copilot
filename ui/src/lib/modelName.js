// What a model is called, for those we know; any other is called by its id.
const NAMES = {
  'gpt-6-luna': 'GPT-6 Luna',
  'gpt-4o-mini': 'GPT-4o mini',
  'qwen3.5:4b': 'Qwen 3.5 4B',
  'qwen3.5-4b-q4_k_m': 'Qwen 3.5 4B',
}

export const modelName = id => (Object.hasOwn(NAMES, id) ? NAMES[id] : id)
