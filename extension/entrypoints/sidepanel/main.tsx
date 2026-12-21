import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './style.css';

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
      <main className="panel">
        <section className="card warn">
          <b>Something went wrong in the panel.</b>
          <pre style={{ whiteSpace: 'pre-wrap', fontSize: 11 }}>{String(this.state.error)}</pre>
          <button onClick={() => location.reload()}>Reload panel</button>
        </section>
      </main>
    );
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
