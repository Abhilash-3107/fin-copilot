// Puts words on the clipboard. Over plain HTTP from another machine there is no clipboard
// API, so the old way is tried then.
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const field = document.createElement('textarea')
    field.value = text
    field.style.cssText = 'position:fixed;opacity:0'
    const home = document.activeElement?.closest('dialog') ?? document.body
    home.append(field)
    field.select()
    const done = document.execCommand('copy')
    field.remove()
    if (!done) throw new Error('Could not copy')
  }
}
