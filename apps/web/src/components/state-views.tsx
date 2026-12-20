import { AlertTriangleIcon, RotateCwIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
  className?: string;
}

/** A centred explanation for a place that has nothing to show yet. */
export function EmptyState({ icon, title, children, className }: EmptyStateProps) {
  return (
    <div className={cn('flex h-full flex-col items-center justify-center gap-2 p-6 text-center', className)}>
      {icon !== undefined && <div className="text-muted-foreground [&_svg]:size-6">{icon}</div>}
      <p className="font-semibold text-heading text-sm">{title}</p>
      {children !== undefined && <div className="max-w-sm text-muted-foreground text-sm">{children}</div>}
    </div>
  );
}

interface ErrorStateProps {
  title: string;
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
  className?: string;
}

/** A failure the user can see and, where it makes sense, retry. */
export function ErrorState({ title, message, onRetry, retryLabel = 'Try again', className }: ErrorStateProps) {
  return (
    <div role="alert" className={cn('flex h-full flex-col items-center justify-center gap-2 p-6 text-center', className)}>
      <AlertTriangleIcon aria-hidden className="size-6 text-destructive" />
      <p className="font-semibold text-heading text-sm">{title}</p>
      <p className="max-w-sm text-muted-foreground text-sm">{message}</p>
      {onRetry !== undefined && (
        <Button className="mt-1" onClick={onRetry} size="sm" variant="outline">
          <RotateCwIcon aria-hidden />
          {retryLabel}
        </Button>
      )}
    </div>
  );
}
