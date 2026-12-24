// Single vocabulary for where a payment's category came from: the display labels.
// Every surface (transactions table, filter dropdown, annotation panel, review
// queue) renders sources through this module so the same source never shows
// up under two different names.

const SOURCE_LABEL = {
  rag_direct:   'from history',
  rag_prompted: 'from history',
  llm:          'guess',
  model:        'guess',
  learned_rule: 'remembered payee',
  rule:         'rule',
  user_rule:    'your rule',
  policy:       'your rule for small payments',
  manual:       'you',
  imported:     'imported',
  pair:         'paired',
  pending:      'no category',
}

export function sourceLabel(src) {
  return SOURCE_LABEL[src] ?? src ?? SOURCE_LABEL.pending
}

// Group raw source values that share a display label (rag_direct and
// rag_prompted are both "from history") into single filter options, so a
// dropdown never lists the same label twice. Each option carries every raw
// value it stands for.
export function sourceFilterOptions(sources) {
  const byLabel = new Map()
  for (const s of sources) {
    const label = sourceLabel(s)
    if (!byLabel.has(label)) byLabel.set(label, [])
    byLabel.get(label).push(s)
  }
  return [...byLabel.entries()].map(([label, values]) => ({ label, values }))
}
