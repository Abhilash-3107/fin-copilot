// Puts the keyboard on the page's title, for when the control that was pressed is gone.
export function focusTitle() {
  const h1 = document.querySelector('h1')
  if (!h1) return
  h1.setAttribute('tabindex', '-1')
  h1.focus()
}
