import { useId } from 'react'
import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react'
import { cx } from './cx.js'

/**
 * A table that reads, sorts and opens from the keyboard.
 *
 *   <DataTable
 *     caption="Payments"                      // names the table (a visually hidden <caption>); its scroll region is labelled by it
 *     columns={[{ key: 'date', header: 'Date', sortable: true }, ...]}
 *     rows={payments}
 *     rowKey={p => p.id}
 *     sort={{ key: 'date', dir: 'desc' }} onSort={key => ...}
 *     onRowClick={p => open(p)} selectedKey={openId}   // the open row gets aria-current
 *     stackBelow empty={<EmptyState ... />}
 *   />
 *
 * Column: { key, header, label?, cell?(row), align?: 'right', valign?: 'top', sortable?, rowHeader?,
 *   stackRole?: 'title' | 'amount' | 'end' | 'lead', stackHidden?, className? }
 * - `header` is text, or a node such as a select-all checkbox. A node needs a `label` (text) too:
 *   it is what the stacked layout prints before the value, and the attribute cannot hold a node.
 * - `cell` draws the cell; without it the value is row[key].
 * - `align: 'right'` right-aligns a figure column. Every cell uses tabular figures, so
 *   a column of amounts lines up wherever it is.
 * - `sortable` needs `onSort`; the header becomes a button and the th says aria-sort.
 *   The caller sorts the rows: the table only reports the click.
 * - `valign: 'top'` aligns a cell to the top of the row, for a control that must sit on the first
 *   text line (a checkbox); every other cell is aligned on the baseline of its first line.
 * - `rowHeader` makes that cell the row's th, the name a screen reader gives the row.
 *
 * Rows: with `onRowClick` a row is focusable and Enter or a click opens it. A click
 * or Enter on a button, link or field inside the row belongs to that control and
 * does not open the row.
 *
 * `stackBelow`: under 640px each row becomes a labelled stack, a card of its own
 * (CSS only, the same DOM). The `stackRole: 'title'` cell and the cell at the end of that
 * line share the first line, always shown: `stackRole: 'amount'` for an amount, `'end'` for what
 * trails a row that has none (its actions, a remove button). Every other cell is a
 * "Label  value" line below, unless it is `stackHidden`: its column header stays (a screen
 * reader still has it, and a sortable one still sorts) and its cell is left out of the stack,
 * for a value the caller has moved into the title cell. `stackRole: 'lead'` is a control that sits over the
 * left edge of the title line (a row's checkbox): its cell is placed at the card's top-left corner, a 44px
 * square, and the title is indented to clear it, so the control is a cell of its own and not part of the
 * title's name. The table roles are written out so the restyled table
 * is still a table to a screen reader.
 *
 * Overflow: a table wider than its container scrolls inside its own wrapper, which
 * takes keyboard focus so it can be scrolled without a mouse. The page never scrolls
 * sideways.
 */
const INTERACTIVE = 'button, a, input, select, textarea, label, [role="button"]'

function SortIcon({ dir }) {
  const Icon = dir === 'asc' ? ArrowUp : dir === 'desc' ? ArrowDown : ChevronsUpDown
  return <Icon size={14} aria-hidden="true" className={dir ? 'text-ink' : 'text-faint'} />
}

export default function DataTable({
  caption, columns, rows, rowKey, sort, onSort, onRowClick, selectedKey, stackBelow = false, empty, className,
}) {
  const captionId = useId()
  if (!rows.length && empty) return empty

  const roles = stackBelow
  const hasLead = columns.some(col => col.stackRole === 'lead')
  const stack = (yes, no = '') => (stackBelow ? yes : no)

  function openRow(event, row) {
    if (!onRowClick) return
    const control = event.target.closest(INTERACTIVE)
    if (control && event.currentTarget.contains(control)) return
    onRowClick(row)
  }

  return (
    <div
      role="region"
      aria-labelledby={captionId}
      tabIndex={onRowClick ? undefined : 0}
      className={cx('max-w-full overflow-x-auto', className)}
    >
      <table
        role={roles ? 'table' : undefined}
        className={cx('w-full border-collapse text-base lg:max-xl:text-sm', stack('max-sm:block'))}
      >
        <caption id={captionId} className="sr-only">{caption}</caption>
        <thead role={roles ? 'rowgroup' : undefined} className={stack('max-sm:sr-only')}>
          <tr role={roles ? 'row' : undefined}>
            {columns.map(col => {
              const sortable = col.sortable && onSort
              const dir = sort?.key === col.key ? sort.dir : null
              return (
                <th
                  key={col.key}
                  scope="col"
                  role={roles ? 'columnheader' : undefined}
                  aria-sort={sortable ? (dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none') : undefined}
                  className={cx(
                    'h-9 whitespace-nowrap border-b border-rule px-3 text-sm font-normal text-muted',
                    col.align === 'right' ? 'text-right' : 'text-left',
                  )}
                >
                  {sortable ? (
                    <button
                      type="button"
                      onClick={() => onSort(col.key)}
                      className={cx(
                        // A block of its own width, so its words sit where a plain heading's do.
                        'flex w-fit items-center gap-1 rounded-control hover:text-ink',
                        col.align === 'right' && 'ml-auto flex-row-reverse',
                      )}
                    >
                      {col.header}
                      <SortIcon dir={dir} />
                    </button>
                  ) : col.header}
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody role={roles ? 'rowgroup' : undefined} className={stack('max-sm:block')}>
          {rows.map(row => {
            const key = rowKey(row)
            const selected = selectedKey !== undefined && key === selectedKey
            return (
              <tr
                key={key}
                role={roles ? 'row' : undefined}
                tabIndex={onRowClick ? 0 : undefined}
                aria-current={selected ? 'true' : undefined}
                onClick={onRowClick ? event => openRow(event, row) : undefined}
                onKeyDown={onRowClick ? event => {
                  if (event.key === 'Enter' && event.target === event.currentTarget) onRowClick(row)
                } : undefined}
                className={cx(
                  'aria-[current=true]:bg-active',
                  onRowClick && 'cursor-pointer focus-visible:outline-offset-[-2px]',
                  stack('max-sm:relative max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-x-3 max-sm:gap-y-1 max-sm:border-b max-sm:border-rule max-sm:px-3 max-sm:py-2.5'),
                  'last:[&>*]:border-b-0',
                )}
              >
                {columns.map(col => {
                  const content = col.cell ? col.cell(row) : row[col.key]
                  const Cell = col.rowHeader ? 'th' : 'td'
                  const title = col.stackRole === 'title'
                  const lead = col.stackRole === 'lead'
                  // An amount and a trailing action sit in the same slot; the role names which it is.
                  const end = col.stackRole === 'amount' || col.stackRole === 'end'
                  return (
                    <Cell
                      key={col.key}
                      scope={col.rowHeader ? 'row' : undefined}
                      role={roles ? (col.rowHeader ? 'rowheader' : 'cell') : undefined}
                      data-label={stackBelow ? (typeof col.header === 'string' ? col.header : col.label) : undefined}
                      data-stack={stackBelow && (title || end || lead) ? col.stackRole : undefined}
                      className={cx(
                        'num border-b border-rule px-3 py-2.5 text-ink',
                        col.valign === 'top' ? 'align-top' : 'align-baseline',
                        col.rowHeader ? 'text-left font-medium' : 'font-normal',
                        col.align === 'right' && 'text-right',
                        stack(cx(
                          'max-sm:border-b-0 max-sm:p-0',
                          title && 'max-sm:col-start-1 max-sm:row-start-1',
                          title && hasLead && 'max-sm:pl-8',
                          lead && 'max-sm:absolute max-sm:-top-0.5 max-sm:left-0',
                          end && 'max-sm:col-start-2 max-sm:row-start-1 max-sm:text-right',
                          col.stackHidden && 'max-sm:hidden',
                          !title && !end && !lead && !col.stackHidden && 'max-sm:col-span-2 max-sm:flex max-sm:justify-between max-sm:gap-3 max-sm:text-sm max-sm:before:text-muted max-sm:before:content-[attr(data-label)]',
                        )),
                        col.className,
                      )}
                    >
                      {content}
                    </Cell>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
