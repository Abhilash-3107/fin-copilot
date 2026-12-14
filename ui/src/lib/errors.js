import { closedMessage } from './months.js'

// What to tell a person about a failed request, beyond "it failed".
// Duck-typed on `status` so it also works for errors thrown by test doubles.
export function errorReason(err, month = null) {
  if (!err) return ''
  // A write into a closed month. When the server names the month it also says what the write was
  // ("October 2026 is closed. Reopen it to add this statement."), which is the better sentence;
  // a refusal that cannot name the month gets the one generic wording.
  if (err.status === 409 && err.body?.code === 'month_closed') {
    return err.body.month && err.body.detail ? String(err.body.detail) : closedMessage(month)
  }
  if (typeof err.status === 'number') {
    // A refused request has a reason worth showing; a server crash only has a stack-ish string.
    return err.status >= 500 ? '' : String(err.message ?? '')
  }
  return "Finance Copilot isn't answering."
}

// The one wording for a failure shown in a toast: what could not be done, then
// the reason when there is one worth reading ("Couldn't save. Pick a month.").
// The person retries by doing the thing again, so the message does not repeat
// the instruction.
export function couldnt(action, err, month = null) {
  const reason = errorReason(err, month)
  return `Couldn't ${action}.${reason ? ` ${reason}` : ''}`
}
