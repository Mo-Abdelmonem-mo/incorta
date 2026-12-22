import { ExternalLinkIcon, MonitorIcon, RotateCwIcon } from 'lucide-react';
import { useState } from 'react';
import { describeError } from '@/api/errors';
import type { SandboxView } from '@/api/types';
import { EmptyState, ErrorState } from '@/components/state-views';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDateTime } from '@/lib/format';
import { isSafePreviewUrl, PREVIEW_FRAME_SANDBOX } from './preview-url';
import { usePreviewSession } from './use-preview-session';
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

const STOPPED_COPY = {
  title: 'The sandbox is stopped',
  body: 'It was stopped after a while without use, and its files were saved. Your next message starts a sandbox with those files in it; ask the agent to run the app again to see the preview.',
} as const;

const EXPIRED_COPY = {
  title: 'The sandbox has expired',
  body: 'A sandbox is removed 60 minutes after its last turn began. Your next message starts a new, empty workspace, so the earlier preview and files are not carried over.',
} as const;

/** The sandbox is gone, but a copy of its files is kept: the next message starts from that copy. */
const lostCopy = (savedAt: string) => ({
  title: 'The sandbox is gone',
  body: `Its files were last saved ${formatDateTime(savedAt)}. Your next message starts a sandbox with those files in it; ask the agent to run the app again to see the preview. Anything changed after that is lost.`,
});

function emptyCopy(view: SandboxView, hasHistory: boolean): { title: string; body: string } {
  if (view.status !== 'none') return EMPTY_COPY[view.status];
  if (view.lifecycle?.state === 'stopped') return STOPPED_COPY;
  if (!hasHistory) return EMPTY_COPY.none;
  return view.lifecycle?.savedAt == null ? EXPIRED_COPY : lostCopy(view.lifecycle.savedAt);
}

/**
 * The live application the agent is serving, in an isolated frame.
 *
 * The page is untrusted. It is loaded from the preview gateway, under a host name of its own
 * that the server gives to the chat's owner for a few minutes at a time (never through this
 * app's origin, and never from the sandbox's port directly). The frame keeps that origin, so
 * a development server's modules and hot reload work in it; it is another site than this app,
 * so the page cannot read this app's document, cookies or storage, cannot lift its own
 * sandbox, cannot navigate this window, and gets no referrer. See `PREVIEW_FRAME_SANDBOX`.
 */
export function PreviewPane({ chatId, sandbox, hasHistory }: { chatId: string; sandbox: SandboxState; hasHistory: boolean }) {
  const [reloads, setReloads] = useState(0);
  const { view, error, refresh } = sandbox;
  const preview = usePreviewSession(chatId, view?.previewLive === true);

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

  if (!view.previewLive) {
    const copy = emptyCopy(view, hasHistory);
    return (
      <EmptyState icon={<MonitorIcon aria-hidden />} title={copy.title}>
        {copy.body}
      </EmptyState>
    );
  }

  const previewUrl = preview.url;
  if (previewUrl === null && preview.error === undefined) {
    return (
      <div aria-busy="true" aria-label="Opening preview" className="h-full p-4" role="status">
        <Skeleton className="h-full w-full" />
      </div>
    );
  }
  // An address that is not the gateway's is never framed; it is reported like one that could not be had.
  if (!isSafePreviewUrl(previewUrl, window.location.origin)) {
    return (
      <ErrorState
        message={preview.error === undefined ? 'The server gave an address this app does not load previews from.' : describeError(preview.error)}
        onRetry={preview.retry}
        title="The preview could not be opened"
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b bg-paper px-2 py-1.5">
        {/* The address itself is what grants access, so it is not put on screen. */}
        <p className="min-w-0 flex-1 truncate px-1 font-mono text-muted-foreground text-xs">Port 8080 of this chat&apos;s sandbox</p>
        <Button
          aria-label="Reload preview"
          onClick={() => {
            // The address may have ended (the server restarted, say); asking is free when it has not.
            preview.retry();
            setReloads((count) => count + 1);
          }}
          size="icon-sm"
          variant="ghost"
        >
          <RotateCwIcon aria-hidden />
        </Button>
        <Button asChild size="icon-sm" variant="ghost">
          <a aria-label="Open preview in a new tab" href={previewUrl} referrerPolicy="no-referrer" rel="noopener noreferrer" target="_blank">
            <ExternalLinkIcon aria-hidden />
          </a>
        </Button>
      </div>
      <iframe
        className="min-h-0 w-full flex-1 border-0 bg-white"
        key={`${previewUrl}#${String(reloads)}`}
        referrerPolicy="no-referrer"
        sandbox={PREVIEW_FRAME_SANDBOX}
        src={previewUrl}
        title="Application preview"
      />
    </div>
  );
}
