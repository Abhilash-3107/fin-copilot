// The part of Markdown an answer may use: paragraphs, bold, lists and tables. Everything
// else, HTML and links included, stays as the characters it is. Every piece of text keeps
// its place in the source ([from, to), counted as JavaScript counts), because the figures
// of an answer are given as places in it.

const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)/
const RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/
const BOLD = /\*\*(?=\S)([\s\S]*?\S)\*\*/g

function linesOf(text) {
  let at = 0
  return text.split('\n').map(line => {
    const from = at
    at += line.length + 1
    return { line, from }
  })
}

// The pieces of one run of text, bold or not.
export function inline(text, from, to) {
  const source = text.slice(from, to)
  const pieces = []
  let at = 0
  const plain = end => { if (end > at) pieces.push({ from: from + at, to: from + end, bold: false }) }
  for (const match of source.matchAll(BOLD)) {
    plain(match.index)
    pieces.push({ from: from + match.index + 2, to: from + match.index + match[0].length - 2, bold: true })
    at = match.index + match[0].length
  }
  plain(source.length)
  return pieces
}

// The span of `line` without the blanks around it.
function trimmed(line, from, start = 0, end = line.length) {
  while (start < end && /\s/.test(line[start])) start++
  while (end > start && /\s/.test(line[end - 1])) end--
  return [from + start, from + end]
}

function cells({ line, from }) {
  const bars = []
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '|' && line[i - 1] !== '\\') bars.push(i)
  }
  const edges = [-1, ...bars, line.length]
  const spans = edges.slice(0, -1).map((edge, i) => [edge + 1, edges[i + 1]])
  // The bar at either end of a row is optional, and holds no cell outside it.
  if (spans.length > 1 && !line.slice(...spans[0]).trim()) spans.shift()
  if (spans.length > 1 && !line.slice(...spans[spans.length - 1]).trim()) spans.pop()
  return spans.map(([a, b]) => trimmed(line, from, a, b))
}

const isTable = (lines, i) =>
  lines[i].line.includes('|') && i + 1 < lines.length && lines[i + 1].line.includes('|') && RULE.test(lines[i + 1].line)

export function parseMarkdown(text) {
  const lines = linesOf(text)
  const blocks = []
  let i = 0
  while (i < lines.length) {
    if (!lines[i].line.trim()) { i++; continue }
    if (isTable(lines, i)) {
      const head = cells(lines[i])
      const right = cells(lines[i + 1]).map(([a, b]) => text.slice(a, b).endsWith(':'))
      const rows = []
      i += 2
      while (i < lines.length && lines[i].line.includes('|')) rows.push(cells(lines[i++]))
      blocks.push({ kind: 'table', head, right, rows })
      continue
    }
    const first = ITEM.exec(lines[i].line)
    if (first) {
      const ordered = /\d/.test(first[2])
      const items = []
      while (i < lines.length) {
        const { line, from } = lines[i]
        const item = ITEM.exec(line)
        if (item && /\d/.test(item[2]) === ordered) {
          items.push({ depth: item[1].length >= 2 ? 1 : 0, spans: [trimmed(line, from, item[0].length)] })
        } else if (!item && line.trim() && /^\s/.test(line)) {
          items[items.length - 1].spans.push(trimmed(line, from))
        } else if (item && item[1].length >= 2) {
          items.push({ depth: 1, spans: [trimmed(line, from, item[0].length)] })
        } else break
        i++
      }
      blocks.push({ kind: 'list', ordered, start: ordered ? parseInt(first[2], 10) : 1, items })
      continue
    }
    const spans = []
    while (i < lines.length && lines[i].line.trim() && !ITEM.test(lines[i].line) && !isTable(lines, i)) {
      spans.push(trimmed(lines[i].line, lines[i].from))
      i++
    }
    blocks.push({ kind: 'paragraph', spans })
  }
  return blocks
}

// An answer as it is read out: the words without their marks, a table as its cells and each
// line of a list or table ending as a sentence does. `after` follows the figure ending there.
export function spokenText(text, after = new Map()) {
  const run = ([from, to]) => inline(text, from, to).map(piece => {
    let out = ''
    let at = piece.from
    for (const [end, words] of after) {
      if (end <= at || end > piece.to) continue
      out += text.slice(at, end) + words
      at = end
    }
    return out + text.slice(at, piece.to)
  }).join('')
  const ended = words => (/[.!?:…]$/.test(words) ? words : `${words}.`)
  const said = parseMarkdown(text).flatMap(block => {
    if (block.kind === 'paragraph') return [block.spans.map(run).join(' ')]
    if (block.kind === 'list') return block.items.map(item => ended(item.spans.map(run).join(' ')))
    return [block.head, ...block.rows].map(row => ended(row.map(run).filter(Boolean).join(', ')))
  })
  return said.join(' ')
}
