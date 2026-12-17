import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button } from '../../studio/src/ui'

type Props = {
  children: ReactNode
  onError?: (error: Error, info: ErrorInfo) => void
  onReload?: () => void
}

type State = {
  error: Error | null
}

/**
 * Top-level render error boundary for FREE Desktop: catches unexpected UI exceptions
 * without touching the local SQLite archive and offers non-destructive recovery.
 */
export default class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info)
  }

  private reset = () => {
    this.setState({ error: null })
  }

  private reload = () => {
    if (this.props.onReload) {
      this.props.onReload()
      return
    }
    if (typeof window !== 'undefined') window.location.reload()
  }

  override render() {
    const { error } = this.state
    if (!error) return this.props.children

    return (
      <main className="grid min-h-dvh place-items-center bg-canvas p-6 text-ink">
        <section
          role="alert"
          aria-labelledby="desktop-error-heading"
          className="w-full max-w-md space-y-4 rounded-card border border-line bg-surface p-6 shadow-lift"
        >
          <div className="space-y-1.5">
            <h1 id="desktop-error-heading" className="text-content font-semibold text-ink">
              Something went wrong
            </h1>
            <p className="text-secondary leading-relaxed text-ink-muted">
              Your local archive and saved work remain safe on this device. Try recovering this view or reload the window.
            </p>
          </div>
          {error.message && (
            <p className="rounded-md border border-line bg-canvas px-3 py-2 font-mono text-compact text-ink-muted [overflow-wrap:anywhere]">
              {error.message}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="secondary" onClick={this.reset}>
              Try again
            </Button>
            <Button type="button" variant="positive" onClick={this.reload}>
              Reload window
            </Button>
          </div>
        </section>
      </main>
    )
  }
}
