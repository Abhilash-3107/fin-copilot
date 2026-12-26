// A conversation is named by the server after its first words. Where those are only a
// greeting, it is named here after the first real question.

// What the server keeps of a title.
const LENGTH = 60
const GREETING = /^\s*(?:hi+|hello+|hey+|yo|namaste|good (?:morning|afternoon|evening|day)|thanks|thank you)(?:[\s,]+(?:there|again|all))?[\s!.,?\p{Extended_Pictographic}️]*$/iu

export const isGreeting = text => GREETING.test(text)

export function chatTitle(title, messages = []) {
  if (!title || !isGreeting(title)) return title
  const real = messages.find(m => m.role === 'user' && !isGreeting(m.text))
  return real ? real.text.split(/\s+/).filter(Boolean).join(' ').slice(0, LENGTH) : title
}
