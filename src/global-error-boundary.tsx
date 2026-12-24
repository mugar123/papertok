import React from 'react';
import { captureAppException, trackAppCrash } from './services/analytics-service.ts';

import { Button } from './components/ui/button.tsx';
import { EmptyState } from './components/ui/empty-state.tsx';
import PetriUpset from './components/onboarding/petri-upset.tsx';
import './global-error-boundary.css';

export default class GlobalErrorBoundary extends React.Component<React.PropsWithChildren, { hasError: boolean; error: Error | null; errorInfo: React.ErrorInfo | null }> {
  constructor(props: React.PropsWithChildren) {
    super(props);
    this.state = { hasError: false, error: null, errorInfo: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    this.setState({ errorInfo });
    console.error("Uncaught error:", error, errorInfo);
    void trackAppCrash();
    void captureAppException(error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="app-crash">
          <div className="app-crash-content">
            <EmptyState as="h1" role="alert" art={<PetriUpset />}
              title="PaperTok couldn’t display this page"
              actions={<Button onClick={() => window.location.reload()}>Reload</Button>}
            >
              Reload the page to try again.
            </EmptyState>
            {import.meta.env.DEV && (
              <details className="app-crash-details">
                <summary>Technical details</summary>
                <p>{this.state.error?.message}</p>
                <pre>{this.state.error?.stack}</pre>
                <pre>{this.state.errorInfo?.componentStack}</pre>
              </details>
            )}
          </div>
        </main>
      );
    }

    return this.props.children;
  }
}
