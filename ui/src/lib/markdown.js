// An answer's words as Markdown: how they are read, how a half-arrived one is made to show
// no marks, and how they are read out.
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'

const parser = unified().use(remarkParse).use(remarkGfm)
export const parse = text => parser.parse(text)

// The top-level blocks of a text, each with its source and where it begins: a block that is
// finished is then drawn once. A reference or footnote is defined apart from where it is
// used, so a text with one is a single block.
export function blocksOf(text) {
  const nodes = parse(text).children
  if (nodes.some(n => n.type === 'definition' || n.type === 'footnoteDefinition')) return [{ source: text, offset: 0 }]
  return nodes.map(node => {
    // From the start of its line: the indent of an indented block is part of it.
    const offset = text.lastIndexOf('\n', node.position.start.offset - 1) + 1
    return { source: text.slice(offset, node.position.end.offset), offset }
  })
}

const FENCE = /^\s*(```+|~~~+)/
const MARKS_ONLY = /^\s*([-*+#>=_]+|\d{1,9}[.)]?|`{1,3}[\w+-]*|~{1,2})\s*$/
const EMPTY_ITEM = /^\s*(?:(?:[-*+]|\d{1,9}[.)]|#{1,6}|>)\s+)+[*_`~[]*\s*$/
const RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/
// Where the last run of emphasis, code or link can have begun: a new block's first line.
const NEW_BLOCK = /^\s*([-*+]\s|\d{1,9}[.)]\s|#{1,6}\s|>|\|)/

// The marks of the last block that are not closed yet, closed; a link or a picture that is
// not whole, left out until it is.
function closed(text) {
  const lines = text.split('\n')
  let from = lines.length - 1
  while (from > 0 && lines[from - 1].trim() && !NEW_BLOCK.test(lines[from])) from--
  const head = lines.slice(0, from).map(line => `${line}\n`).join('')
  let tail = lines.slice(from).join('\n')
  const lead = /^\s*(?:(?:[-*+]|\d{1,9}[.)]|#{1,6}|>)\s+)*/.exec(tail)[0]
  let body = tail.slice(lead.length)
  body = body.replace(/!?\[[^\]\n]*(\](\([^)\n]*)?)?$/, '').replace(/(\*{1,3}|_{1,3}|`+|~{1,2})$/, '').trimEnd()

  const open = []
  for (let i = 0; i < body.length; i++) {
    const rest = body.slice(i)
    if (body[i] === '\\') { i++; continue }
    if (open.at(-1) === '`') {
      if (body[i] === '`') open.pop()
      continue
    }
    const mark = ['**', '__', '~~', '*', '`'].find(m => rest.startsWith(m))
    if (!mark) continue
    i += mark.length - 1
    if (open.at(-1) === mark) open.pop()
    // Opens only before a word, so `2 * 3` stays as it is.
    else if (mark === '`' || /\S/.test(body[i + 1] ?? '')) open.push(mark)
  }
  tail = lead + body + open.reverse().join('')
  return head + tail
}

// A half-arrived answer, cut and closed so that none of its marks shows. What is cut comes
// back once the rest of it is there.
export function settle(text) {
  const lines = text.split('\n')
  let fence = null
  for (const line of lines) {
    const mark = FENCE.exec(line)?.[1]
    if (!mark) continue
    if (!fence) fence = mark
    else if (mark[0] === fence[0] && mark.length >= fence.length) fence = null
  }
  if (fence) {
    if (/^\s*[`~]{1,2}$/.test(lines.at(-1))) lines.pop()
    return lines.join('\n')
  }
  if (MARKS_ONLY.test(lines.at(-1)) || EMPTY_ITEM.test(lines.at(-1))) lines.pop()
  // A table's row waits to be whole, and its head for the line that makes it a table.
  if (/^\s*\|/.test(lines.at(-1) ?? '')) lines.pop()
  while (lines.length && !lines.at(-1).trim()) lines.pop()
  let start = lines.length
  while (start > 0 && /^\s*\|/.test(lines[start - 1])) start--
  if (start < lines.length && !lines.slice(start).some(line => RULE.test(line))) lines.length = start
  return closed(lines.join('\n').replace(/\s+$/, ''))
}

// The figures that fall inside a run of text, as places in it. A run whose words are not
// its source's (an escape, an entity) places a figure by which of its like it is.
export function figuresIn(value, start, end, source, figures) {
  const found = []
  for (const figure of figures) {
    if (figure.start < start || figure.end > end) continue
    const words = source.slice(figure.start, figure.end)
    let nth = source.slice(start, figure.start).split(words).length - 1
    let at = value.indexOf(words)
    while (nth-- > 0 && at >= 0) at = value.indexOf(words, at + words.length)
    if (at >= 0) found.push({ ...figure, from: at, to: at + words.length })
  }
  return found.sort((a, b) => a.from - b.from)
}

// An answer as it is read out: the words without their marks, a table as its cells and each
// line of a list or table ending as a sentence does. `after` follows the figure ending there.
export function spokenText(text, after = new Map()) {
  const figures = [...after.keys()].map(end => ({ start: end - 1, end }))
  const run = node => {
    if (node.value == null) return (node.children ?? []).map(run).join('')
    if (node.type !== 'text' && node.type !== 'inlineCode') return node.value
    const { start, end } = node.position
    let out = ''
    let at = 0
    for (const figure of figuresIn(node.value, start.offset, end.offset, text, figures)) {
      out += node.value.slice(at, figure.to) + after.get(figure.end)
      at = figure.to
    }
    return (out + node.value.slice(at)).replace(/\n/g, ' ')
  }
  const ended = words => (/[.!?:…]$/.test(words) ? words : `${words}.`)
  const block = node => {
    switch (node.type) {
      case 'list': return node.children.flatMap(item => item.children.flatMap(child => (child.type === 'paragraph' ? [ended(run(child))] : block(child))))
      case 'table': return node.children.map(row => ended(row.children.map(run).filter(Boolean).join(', ')))
      case 'blockquote': return node.children.flatMap(block)
      case 'heading': return [ended(run(node))]
      case 'thematicBreak': return []
      default: return [run(node)]
    }
  }
  return parse(text).children.flatMap(block).filter(Boolean).join(' ')
}
