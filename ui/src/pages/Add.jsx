import AddStatements from '../components/AddStatements.jsx'
import { Page, PageHeader } from '../components/ui'

// Adding a statement, on its own screen.
export default function Add() {
  return (
    <Page className="space-y-6">
      <PageHeader title="Add your bank statement" className="mb-0" />
      <AddStatements />
    </Page>
  )
}
