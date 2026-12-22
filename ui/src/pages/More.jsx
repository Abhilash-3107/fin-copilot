import { Link } from 'react-router-dom'
import ShellActions from '../components/ShellActions.jsx'
import { Card, Page, PageHeader } from '../components/ui'
import { MORE } from '../lib/navigation.js'

const ROW = 'flex min-h-13 w-full items-center px-4 text-left text-ink transition-colors duration-base hover:bg-raised focus-visible:outline-offset-[-2px]'
const LIST = 'flex flex-col divide-y divide-rule overflow-hidden'

// What the bottom bar of a narrow window has no room for.
export default function More() {
  return (
    <Page>
      <PageHeader title="More" />
      <div className="mt-4 grid max-w-xl gap-4">
        <Card as="nav" aria-label="More screens" padded={false} className={LIST}>
          {MORE.map(({ to, label }) => <Link key={to} to={to} className={ROW}>{label}</Link>)}
        </Card>
        <Card padded={false} className={LIST}>
          <ShellActions className={ROW} />
        </Card>
      </div>
    </Page>
  )
}
