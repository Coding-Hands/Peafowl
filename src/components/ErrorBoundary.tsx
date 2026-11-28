import { Component, type ErrorInfo, type ReactNode } from "react";

/** Last-resort fallback so a render error never leaves a blank window. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Unhandled render error", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <h1 className="text-base font-semibold">Something went wrong</h1>
        <pre className="selectable max-w-2xl overflow-auto rounded-md border border-line bg-surface p-3 text-left text-xs whitespace-pre-wrap text-muted">
          {error.message}
        </pre>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="h-8 rounded-md bg-accent px-3 font-medium text-accent-fg"
        >
          Reload
        </button>
      </div>
    );
  }
}
