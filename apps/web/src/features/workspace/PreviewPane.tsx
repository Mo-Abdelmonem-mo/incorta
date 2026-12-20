import { ExternalLinkIcon, MonitorIcon, RotateCwIcon } from 'lucide-react';
import { useState } from 'react';
import { describeError } from '@/api/errors';
import { EmptyState, ErrorState } from '@/components/state-views';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { isSafePreviewUrl } from './preview-url';
import type { SandboxState } from './use-sandbox';

const EMPTY_COPY = {
  none: {
    title: 'No sandbox yet',
    body: 'The sandbox is created when this chat runs its first turn. The preview appears here once the agent serves an app.',
  },
  starting: { title: 'Sandbox is starting', body: 'The preview appears here once the agent serves an app on port 8080.' },
  ready: {
    title: 'Nothing is being served yet',
    body: 'The agent has not started a dev server on port 8080 in this sandbox. Ask it to run the app and the preview appears here.',
  },
  error: { title: 'The sandbox is not available', body: 'Its preview cannot be shown. Sending a new message starts a fresh sandbox.' },
} as const;

const EXPIRED_COPY = {
  title: 'The sandbox has expired',
  body: 'A sandbox is removed 60 minutes after its last turn began. Your next message starts a new, empty workspace, so the earlier preview and files are not carried over.',
} as const;

/**
 * The live application the agent is serving, in an isolated frame.
 *
 * The page is untrusted. It is loaded straight from 127.0.0.1 (never through this app's
 * origin), without `allow-same-origin`, so it runs in an opaque origin: it cannot read this
 * app's cookies or storage, cannot navigate this window, and gets no referrer.
 */
export function PreviewPane({ sandbox, hasHistory }: { sandbox: SandboxState; hasHistory: boolean }) {
  const [reloads, setReloads] = useState(0);
  const { view, error, refresh } = sandbox;

  if (view === null) {
    if (error !== undefined) {
      return <ErrorState message={describeError(error)} onRetry={refresh} title="The sandbox status could not be read" />;
    }
    return (
      <div aria-busy="true" aria-label="Loading preview" className="h-full p-4" role="status">
        <Skeleton className="h-full w-full" />
      </div>
    );
  }

  if (!view.previewLive || !isSafePreviewUrl(view.previewUrl, window.location.origin)) {
    const copy = view.status === 'none' && hasHistory ? EXPIRED_COPY : EMPTY_COPY[view.status];
    return (
      <EmptyState icon={<MonitorIcon aria-hidden />} title={copy.title}>
        {copy.body}
      </EmptyState>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b bg-paper px-2 py-1.5">
        <p className="min-w-0 flex-1 truncate px-1 font-mono text-muted-foreground text-xs">{view.previewUrl}</p>
        <Button
          aria-label="Reload preview"
          onClick={() => {
            setReloads((count) => count + 1);
          }}
          size="icon-sm"
          variant="ghost"
        >
          <RotateCwIcon aria-hidden />
        </Button>
        <Button asChild size="icon-sm" variant="ghost">
          <a aria-label="Open preview in a new tab" href={view.previewUrl} referrerPolicy="no-referrer" rel="noopener noreferrer" target="_blank">
            <ExternalLinkIcon aria-hidden />
          </a>
        </Button>
      </div>
      <iframe
        className="min-h-0 w-full flex-1 border-0 bg-white"
        key={`${view.previewUrl}#${reloads}`}
        referrerPolicy="no-referrer"
        sandbox="allow-scripts allow-forms allow-popups"
        src={view.previewUrl}
        title="Application preview"
      />
    </div>
  );
}
