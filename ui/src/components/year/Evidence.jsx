import { useId, useState } from 'react'
import { Link } from 'react-router-dom'
import dayjs from 'dayjs'
import { ChevronRight, Download, Printer } from 'lucide-react'
import Amount, { Reference } from '../Amount.jsx'
import { Button, Section } from '../ui'
import { cx } from '../ui/cx.js'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { useToast } from '../../contexts/ToastContext.jsx'
import { downloadFile } from '../../lib/api.js'
import { couldnt } from '../../lib/errors.js'
import { nb } from '../../lib/months.js'
import { count } from '../../lib/plural.js'

// In a narrow card a transaction is two lines, payee and amount over date and reference.
const ROW = 'border-t border-rule @max-[34rem]:grid @max-[34rem]:grid-cols-[auto_minmax(0,1fr)_auto] @max-[34rem]:gap-x-3 @max-[34rem]:py-2'
const CELL = 'align-top @max-[34rem]:block @min-[34rem]:py-1.5'

function Item({ item }) {
  return (
    <tr className={ROW}>
      <td className={cx(CELL, 'whitespace-nowrap pr-4 text-muted @max-[34rem]:col-start-1 @max-[34rem]:row-start-2 @max-[34rem]:pr-0')}>
        {nb(dayjs(item.date).format('D MMM YYYY'))}
      </td>
      <td className={cx(CELL, 'pr-4 text-ink [overflow-wrap:anywhere] @max-[34rem]:col-span-2 @max-[34rem]:col-start-1 @max-[34rem]:row-start-1 @max-[34rem]:pr-0')}>
        {item.payee}
        {item.guess && <span className="block text-accent">Best guess</span>}
      </td>
      <td className={cx(CELL, 'num pr-4 text-muted [overflow-wrap:anywhere] @max-[34rem]:col-span-2 @max-[34rem]:col-start-2 @max-[34rem]:row-start-2 @max-[34rem]:justify-self-end @max-[34rem]:pr-0')}>
        {item.ref && <Reference value={item.ref} />}
      </td>
      <td className={cx(CELL, 'text-right text-ink @max-[34rem]:col-start-3 @max-[34rem]:row-start-1')}>
        <Amount value={item.amount} />
      </td>
    </tr>
  )
}

// One heading's total, and its transactions once it is opened. On paper it is always open,
// with the column names repeated on every page.
function Group({ group }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const back = group.came_back
  return (
    <li className="border-t border-rule">
      <h3 className="@container print:break-after-avoid">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(o => !o)}
          className="flex min-h-13 w-full cursor-pointer items-center gap-3 rounded-control py-2 text-left text-ink transition-colors duration-base hover:bg-hover print:min-h-0"
        >
          {/* In a narrow card every heading is the same shape: the count under the name, the total
              on the name's line. */}
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-4 @max-[34rem]:grid @max-[34rem]:grid-cols-[minmax(0,1fr)_auto]">
            <span className="min-w-0">
              <span className="font-medium">{group.label}</span>{' '}
              {group.count > 0 && <span className="ml-2 whitespace-nowrap text-sm text-muted @max-[34rem]:ml-0 @max-[34rem]:block">{count(group.count, 'transaction')}</span>}
            </span>{' '}
            <span className="ml-auto font-medium"><Amount value={group.total} /></span>
          </span>
          <ChevronRight aria-hidden="true" size={16} className={cx('shrink-0 text-muted print:hidden', open && 'rotate-90')} />
        </button>
      </h3>
      {back && (
        <p className="pb-2 pt-1 text-sm text-muted">
          <Amount value={back.total} /> {group.direction === 'debit' ? 'came back' : 'went back out'} ({count(back.count, 'transaction')})
        </p>
      )}
      <div id={id} className={cx('@container pb-3', !open && 'hidden print:block')}>
        {/* Fixed widths, so the columns of one heading line up with the next. */}
        <table aria-label={group.label} className="w-full text-sm @min-[34rem]:table-fixed @max-[34rem]:block">
          <thead className="@max-[34rem]:sr-only">
            <tr className="text-muted">
              <th scope="col" className="py-1.5 w-28 pr-4 text-left font-medium">Date</th>
              <th scope="col" className="py-1.5 pr-4 text-left font-medium">Payee</th>
              <th scope="col" className="py-1.5 w-36 pr-4 text-left font-medium">Reference</th>
              <th scope="col" className="py-1.5 w-36 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody className="@max-[34rem]:block">
            {group.items.map(item => <Item key={item.id} item={item} />)}
          </tbody>
          {back && (
            <tbody className="@max-[34rem]:block">
              <tr className="border-t border-rule @max-[34rem]:block print:break-after-avoid">
                <th scope="rowgroup" colSpan={4} className="pb-1 pt-3 text-left font-medium text-muted @max-[34rem]:block">
                  {group.direction === 'debit' ? 'Came back' : 'Went back out'}
                </th>
              </tr>
              {back.items.map(item => <Item key={item.id} item={item} />)}
            </tbody>
          )}
        </table>
      </div>
    </li>
  )
}

// The totals a person takes to their tax papers, each with the transactions behind it.
export default function Evidence({ year, groups, toCheck, className }) {
  const { hidden } = usePrivacy()
  const toast = useToast()
  const fileNote = useId()
  const [saving, setSaving] = useState(false)
  // Every marked row, money that came back included.
  const guesses = groups.flatMap(g => [...g.items, ...(g.came_back?.items ?? [])]).filter(i => i.guess).length
  const guessWords = `${guesses} of these ${guesses === 1 ? 'is a best guess' : 'are best guesses'}`

  async function save() {
    setSaving(true)
    try {
      await downloadFile(`/years/${year}/evidence.csv`, `evidence-${year}.csv`)
    } catch (e) {
      toast(couldnt('save the file', e), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Section title="For your tax papers" className={className}>
      <p className="max-w-prose text-sm text-muted">
        Totals of what your statements show. What counts for tax is for you or your accountant to decide.
      </p>
      {guesses > 0 && (
        <p className="text-sm">
          {/* Check asks about nothing in a closed month: a link would lead nowhere. */}
          {toCheck > 0 ? (
            <Link to="/check" className="inline-flex items-center rounded-control text-ink underline underline-offset-4 hover:text-muted pointer-coarse:min-h-11">
              {guessWords}
            </Link>
          ) : guessWords}
        </p>
      )}
      <div className="mb-3 mt-3 flex flex-wrap items-center gap-2 print:hidden">
        {groups.length > 0 && (
          <span className="flex flex-wrap items-center gap-2">
            <Button icon={Download} onClick={save} loading={saving} aria-describedby={hidden ? fileNote : undefined}>Save as CSV</Button>
            {hidden && <span id={fileNote} className="text-sm text-muted">The file has the amounts.</span>}
          </span>
        )}
        <Button icon={Printer} onClick={() => window.print()}>Print</Button>
      </div>
      {groups.length === 0 ? (
        <p className="text-muted">Nothing in this year falls under these headings.</p>
      ) : (
        <ul>{groups.map(group => <Group key={group.key} group={group} />)}</ul>
      )}
    </Section>
  )
}
