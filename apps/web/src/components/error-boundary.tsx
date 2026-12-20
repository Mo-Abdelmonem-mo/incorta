import { Component, type ReactNode } from 'react';
import { ErrorState } from '@/components/state-views';

interface ErrorBoundaryProps {
  /** Names the part of the screen that failed, e.g. "The conversation". */
  region: string;
  className?: string;
  children: ReactNode;
}

/** What is shown in place of a region that crashed. It is never given the error itself. */
export function CrashFallback({ region, className }: Pick<ErrorBoundaryProps, 'region' | 'className'>) {
  return (
    <ErrorState
      {...(className === undefined ? {} : { className })}
      message="Something went wrong while showing this part of the page. Reload the page to try again."
      onRetry={() => {
        window.location.reload();
      }}
      retryLabel="Reload"
      title={`${region} could not be shown`}
    />
  );
}

/**
 * Keeps a render error inside one region instead of blanking the whole app. The error's
 * message and stack may carry internals, so they are left to the console and never rendered.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, { crashed: boolean }> {
  override state = { crashed: false };

  static getDerivedStateFromError(): { crashed: boolean } {
    return { crashed: true };
  }

  override render(): ReactNode {
    const { region, className, children } = this.props;
    return this.state.crashed ? <CrashFallback region={region} {...(className === undefined ? {} : { className })} /> : children;
  }
}
