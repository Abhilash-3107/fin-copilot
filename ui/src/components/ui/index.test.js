import { describe, it, expect } from 'vitest'
import * as kit from './index.js'

// The names the screens import. A rename is a change to every part that uses the kit,
// so this list is the contract.
const NAMES = [
  'Button', 'IconButton', 'Field', 'Input', 'Select', 'Checkbox', 'Switch', 'SearchInput',
  'Card', 'CardHeader', 'Section', 'Pill', 'DataTable', 'Stat', 'Page', 'PageHeader', 'COLUMN',
  'EmptyState', 'InlineError', 'Skeleton', 'Dialog', 'Drawer', 'ToastStack', 'Tooltip', 'Kbd',
  'Mark',
]

describe('the kit barrel', () => {
  it.each(NAMES)('exports %s', name => {
    expect(kit[name], name).toBeDefined()
  })
})
