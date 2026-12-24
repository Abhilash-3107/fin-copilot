import { useMediaQuery } from './useMediaQuery.js'

// From Tailwind's `nav` breakpoint up, the menu is at the side. The width is defined once, as
// --breakpoint-nav in index.css; a media query cannot read a variable, so it is read off the root.
function sideMenuQuery() {
  return `(min-width: ${getComputedStyle(document.documentElement).getPropertyValue('--breakpoint-nav').trim()})`
}

export const useSideMenu = () => useMediaQuery(sideMenuQuery())
