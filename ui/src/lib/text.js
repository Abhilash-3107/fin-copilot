// A name said in a message: long ones are cut. Where it has room, it is said in full.
const SAID = 30
export function shortName(name) {
  const chars = Array.from(String(name ?? ''))
  return chars.length > SAID ? `${chars.slice(0, SAID - 1).join('').trimEnd()}\u2026` : chars.join('')
}

// The API counts a name or note in characters (code points), so the page must
// too: an input's maxLength counts UTF-16 units and would cut an emoji note at
// half the length the API allows.
export const capCharacters = (text, max) => {
  const chars = Array.from(text)
  return chars.length > max ? chars.slice(0, max).join('') : text
}
