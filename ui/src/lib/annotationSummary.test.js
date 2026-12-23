import { describe, it, expect } from 'vitest'
import { annotationSummary, sortedText, summaryDuration } from './annotationSummary.js'

const base = {
  rule_matched: 3, learned_rule_annotated: 1,
  rag_direct_annotated: 2, rag_prompted_annotated: 1,
  llm_annotated: 4, llm_failed: 0, low_confidence: 1, ai_active: true, llm_error: null,
}

describe('annotationSummary without dev mode', () => {
  it('names no stage', () => {
    expect(annotationSummary(base)).toEqual({ type: 'success', message: 'Categorised 11 transactions, 1 waiting for you' })
    expect(annotationSummary({ ...base, low_confidence: 0 }).message).toBe('Categorised 11 transactions')
  })

  it('keeps the provider problem, with no stage counts', () => {
    const s = annotationSummary({ ...base, llm_annotated: 2, llm_failed: 6, llm_error: 'HTTP 503' })
    expect(s).toEqual({ type: 'error', message: "Your AI model isn't answering. 9 categorised, 6 left for the next run" })
  })

  it('says part of the run had less help without naming how', () => {
    for (const extra of [{ embed_error: 'x' }, { rag_prompted_error: 'y' }]) {
      const s = annotationSummary({ ...base, low_confidence: 0, ...extra })
      expect(s.type).toBe('info')
      expect(s.message).toBe('Categorised 11 transactions. Part of this run had less help from your earlier answers than usual.')
    }
  })

  it('with no model, what waits is waiting for the user', () => {
    expect(annotationSummary({ ...base, ai_active: false, llm_annotated: 0, llm_failed: 5, low_confidence: 1 }).message)
      .toBe('Categorised 7 transactions, 6 waiting for you')
  })

  it.each(['rule', 'rag', 'AI', 'history', 'remembered'])('never says %s', word => {
    const s = annotationSummary({ ...base, rag_prompted_error: 'y' })
    expect(s.message).not.toMatch(new RegExp(`\\b${word}`))
  })
})

describe('annotationSummary', () => {
  it('reports a healthy run as sorted', () => {
    const s = annotationSummary(base, true)
    expect(s.type).toBe('success')
    expect(s.message).toBe('Categorised 11 transactions: 4 by rules, 3 from history, 4 by AI')
    expect(summaryDuration(s)).toBe(5000)
  })

  it('says "1 payment" for one', () => {
    const s = annotationSummary({ ...base, rule_matched: 1, learned_rule_annotated: 0, rag_direct_annotated: 0, rag_prompted_annotated: 0, llm_annotated: 0 }, true)
    expect(s.message).toBe('Categorised 1 transaction: 1 by rules, 0 from history, 0 by AI')
  })

  it('surfaces a provider outage instead of a clean finish, without quoting the provider', () => {
    const s = annotationSummary({ ...base, llm_annotated: 2, llm_failed: 6, llm_error: 'HTTP 503' }, true)
    expect(s.type).toBe('error')
    expect(s.message).toBe(
      "Your AI model isn't answering. 4 categorised by rules, 3 from history, 2 by AI, 6 left for the next run"
    )
    expect(s.message).not.toContain('503')
    expect(summaryDuration(s)).toBe(9000)
  })

  it('notes when matching similar payments dropped out mid-run, without the raw error', () => {
    const s = annotationSummary({ ...base, embed_error: 'ReadTimeout: hung' }, true)
    expect(s.type).toBe('info')
    expect(s.message).toBe(
      'Categorised 11 transactions: 4 by rules, 3 from history, 4 by AI. Matching similar transactions was unavailable for part of this run.'
    )
    expect(s.message).not.toContain('ReadTimeout')
  })

  it('notes when the history-guided prompt was switched off mid-run, without the raw error', () => {
    const s = annotationSummary({ ...base, rag_prompted_error: 'the model timed out on 2 requests in a row' }, true)
    expect(s.type).toBe('info')
    expect(s.message).toContain('The AI stopped using your past answers as examples part-way through.')
    expect(s.message).not.toContain('timed out')
  })

  it('treats no-AI as the normal state, not an error', () => {
    const s = annotationSummary({ ...base, ai_active: false, llm_failed: 5 }, true)
    expect(s.type).toBe('success')
    expect(s.message).toBe('Categorised 7 transactions with your rules and remembered payees, 6 waiting for you')
  })
})

describe('sortedText', () => {
  it('reads "1 needs you" in the singular and "0 need you" at zero', () => {
    expect(sortedText(41, 1)).toBe('41 sorted, 1 needs you')
    expect(sortedText(8, 0)).toBe('8 sorted, 0 need you')
  })
})
