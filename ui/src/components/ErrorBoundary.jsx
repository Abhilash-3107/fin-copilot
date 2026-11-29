import { Component } from 'react'
import { AlertTriangle } from 'lucide-react'
import { Button } from './ui'

// A render-time exception anywhere below this boundary would otherwise unmount
// the whole SPA to a blank screen. Catch it and show a recoverable message while
// the surrounding chrome (sidebar/topbar) stays mounted. Reset via the `resetKey`
// prop (route path) so navigating to another page clears a caught error.
export default class ErrorBoundary extends Component {
  state = { error: null }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidUpdate(prevProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null })
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div role="alert" className="flex h-full flex-col items-center justify-center gap-4 px-6 py-16 text-center">
          <AlertTriangle size={28} aria-hidden="true" className="text-warning" />
          <h1 className="text-2xl font-medium text-ink">Something broke on this page</h1>
          <p className="max-w-md text-sm text-muted">
            {this.state.error.message || 'An unexpected error occurred while rendering.'}
          </p>
          <Button onClick={() => window.location.reload()}>Reload</Button>
        </div>
      )
    }
    return this.props.children
  }
}
