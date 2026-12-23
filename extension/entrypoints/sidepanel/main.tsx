import React from 'react';
import { applyTheme, storedTheme } from '@/lib/theme';
import ReactDOM from 'react-dom/client';
import { TooltipProvider } from '@/components/ui/tooltip';
import App from './App';
import '@/assets/globals.css';

/** Shows a readable error instead of a blank panel if rendering ever crashes. */
class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[AskThePage] UI crashed', error, info.componentStack);
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <main className="p-4">
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
          <b>Something went wrong in the panel.</b>
          <pre className="mt-2 text-xs whitespace-pre-wrap">{String(this.state.error)}</pre>
          <button className="mt-2 rounded-md border px-3 py-1 text-xs" onClick={() => location.reload()}>
            Reload panel
          </button>
        </div>
      </main>
    );
  }
}

applyTheme(storedTheme()); // before the first paint: no flash of the wrong theme

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <TooltipProvider delayDuration={200}>
        <App />
      </TooltipProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
