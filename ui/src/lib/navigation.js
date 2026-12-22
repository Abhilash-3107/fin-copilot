// The screens a person moves between, for the menu, the bottom bar and More. Check is not
// listed: it is reached from This month and from search.

const MONTH = { to: '/month', label: 'This month', also: ['/check'] }
const TRANSACTIONS = { to: '/transactions', label: 'Transactions' }
const MONEY_MAP = { to: '/money-map', label: 'Money Map' }

/** What the bottom bar has no room for, listed on the More page. */
export const MORE = [
  { to: '/statements', label: 'Statements' },
  { to: '/people', label: 'People' },
  { to: '/settings', label: 'Settings' },
]

/** The menu at the side. */
export const MENU = [MONTH, TRANSACTIONS, MORE[0], MONEY_MAP, MORE[1], MORE[2]]

/** The bar along the bottom of a narrow window. */
export const BAR = [MONTH, TRANSACTIONS, MONEY_MAP, { to: '/more', label: 'More', also: MORE.map(i => i.to) }]

const under = (pathname, base) => pathname === base || pathname.startsWith(`${base}/`)

/**
 * The aria-current of an item at a path: 'page' on its own screen and the views under it,
 * 'true' on a screen it stands for (This month on Check, More on People), else nothing.
 */
export function currentIn(item, pathname) {
  if (under(pathname, item.to)) return 'page'
  return item.also?.some(base => under(pathname, base)) ? 'true' : undefined
}
