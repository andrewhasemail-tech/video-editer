import { Component, type ErrorInfo, type ReactNode } from 'react'

/** Keeps one panel's crash inside that panel, with a way to try again, instead of blanking the window. */
export class PanelBoundary extends Component<{ name: string; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`${this.props.name} panel crashed`, error, info.componentStack)
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children
    return (
      <div className="panel empty" role="alert">
        <p className="error">The {this.props.name} panel hit a problem and stopped.</p>
        <p className="muted small mono">{this.state.error.message}</p>
        <button className="btn small" onClick={() => this.setState({ error: null })}>
          Try again
        </button>
      </div>
    )
  }
}
