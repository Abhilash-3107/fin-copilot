// One wording for "sorting finished", shared by every page that starts a run,
// so a run where the AI provider went down never reads as a clean finish.
// Nothing from the server's error fields is quoted here: those are for the
// logs, and "Test connection" in Settings is where a provider problem is explained.
import { count } from './plural.js'

// `devMode` is the only thing that adds which stage sorted how many: by rules, from history, by AI.
// Without it the line says how many were sorted and how many wait for the user.
export function annotationSummary(result, devMode = false) {
  const fromRules = (result.rule_matched ?? 0) + (result.learned_rule_annotated ?? 0)
  const fromHistory = (result.rag_direct_annotated ?? 0) + (result.rag_prompted_annotated ?? 0)

  if (!devMode) return plainSummary(result, fromRules + fromHistory)

  if (result.ai_active === false) {
    // No LLM configured: rules + history are the whole run, and the
    // remainder is simply waiting for the user - the normal state, not an error.
    const waiting = (result.llm_failed ?? 0) + (result.low_confidence ?? 0)
    return {
      type: 'success',
      message: `Categorised ${count(fromRules + fromHistory, 'transaction')} with your rules and remembered payees, ${waiting} waiting for you`,
    }
  }

  if (result.llm_error) {
    // The provider failed (unreachable, or refused the requests) and the
    // server stopped calling it; what's left stays unsorted for the next run.
    // What the AI sorted before that still counts.
    return {
      type: 'error',
      message:
        "Your AI model isn't answering. " +
        `${fromRules} categorised by rules, ${fromHistory} from history, ` +
        `${result.llm_annotated ?? 0} by AI, ${result.llm_failed ?? 0} left for the next run`,
    }
  }

  const total = fromRules + fromHistory + (result.llm_annotated ?? 0)
  const done = `Categorised ${count(total, 'transaction')}: ${fromRules} by rules, ${fromHistory} from history, ${result.llm_annotated ?? 0} by AI`
  // Retrieval or the history-guided prompt dropped out mid-run: still a
  // success, but part of the run got less help from your history (much less
  // accurate), so say so.
  if (result.embed_error) {
    return { type: 'info', message: `${done}. Matching similar transactions was unavailable for part of this run.` }
  }
  if (result.rag_prompted_error) {
    return { type: 'info', message: `${done}. The AI stopped using your past answers as examples part-way through.` }
  }
  return { type: 'success', message: done }
}

// "41 sorted, 9 need you": the words the Statements page uses for a
// statement's sorting. The numbers come from the server (a statement's
// sorted_count), never from a run's counters, so this page, the statements
// table and To sort always agree.
export function sortedText(sorted, needYou) {
  return `${sorted} sorted, ${needYou} ${needYou === 1 ? 'needs' : 'need'} you`
}

// Toast duration: errors stay up long enough to read.
export function summaryDuration(summary) {
  return summary.type === 'error' ? 9000 : 5000
}

function plainSummary(result, fromRulesAndHistory) {
  const sorted = fromRulesAndHistory + (result.llm_annotated ?? 0)
  const waiting = (result.llm_failed ?? 0) + (result.low_confidence ?? 0)
  if (result.ai_active !== false && result.llm_error) {
    return {
      type: 'error',
      message: `Your AI model isn't answering. ${sorted} categorised, ${result.llm_failed ?? 0} left for the next run`,
    }
  }
  const done = waiting > 0
    ? `Categorised ${count(sorted, 'transaction')}, ${waiting} waiting for you`
    : `Categorised ${count(sorted, 'transaction')}`
  if (result.ai_active !== false && (result.embed_error || result.rag_prompted_error)) {
    return { type: 'info', message: `${done}. Part of this run had less help from your earlier answers than usual.` }
  }
  return { type: 'success', message: done }
}
