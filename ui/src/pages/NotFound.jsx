import { Link } from 'react-router-dom'
import { Button, Page, PageHeader } from '../components/ui'

export default function NotFound() {
  return (
    <Page width="narrow" className="py-16">
      <PageHeader
        title="Page not found"
        subtitle="There is nothing at this address. It may have moved, or the link is mistyped."
      />
      <Button as={Link} to="/dashboard" variant="primary">Back to the Dashboard</Button>
    </Page>
  )
}
