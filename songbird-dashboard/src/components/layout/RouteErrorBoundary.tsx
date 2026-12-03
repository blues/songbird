import { Component, type ErrorInfo, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import posthog from 'posthog-js';
import { Button } from '@/components/ui/button';

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Change this (the route pathname) to clear a previous failure after navigation. */
  resetKey?: string;
  onReload?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Class boundary because React 18 only catches render errors in class
 * components. `react-error-boundary` is not a dependency.
 */
class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error);
    try {
      posthog.captureException(error, {
        componentStack: info.componentStack,
      });
    } catch (captureError) {
      console.error(captureError);
    }
  }

  render() {
    if (!this.state.error) return this.props.children;

    const reload = this.props.onReload ?? (() => window.location.reload());

    return (
      <div className="text-center py-12" role="alert">
        <h2 className="text-xl font-semibold mb-2">Something went wrong</h2>
        <p className="text-muted-foreground mb-4">
          This page couldn&apos;t be displayed. Reload to try again.
        </p>
        <Button type="button" onClick={reload}>
          Reload
        </Button>
      </div>
    );
  }
}

interface RouteErrorBoundaryProps {
  children: ReactNode;
  onReload?: () => void;
}

/**
 * Wraps routed page content. Header and sidebar stay mounted because this
 * sits inside the layout, around the outlet only. Navigating to another
 * route clears the fallback.
 */
export function RouteErrorBoundary({ children, onReload }: RouteErrorBoundaryProps) {
  const { pathname } = useLocation();
  return (
    <ErrorBoundary resetKey={pathname} onReload={onReload}>
      {children}
    </ErrorBoundary>
  );
}
