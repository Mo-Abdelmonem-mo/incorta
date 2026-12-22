import { FolderTreeIcon, RotateCwIcon } from 'lucide-react';
import { useState } from 'react';
import { describeError } from '@/api/errors';
import { EmptyState, ErrorState } from '@/components/state-views';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDateTime } from '@/lib/format';
import { DirectoryListing } from './FileTree';
import { FileViewer } from './FileViewer';
import type { SandboxState } from './use-sandbox';

interface FilesPaneProps {
  chatId: string;
  sandbox: SandboxState;
  hasHistory: boolean;
  /** Changes when a turn ends, so the files the agent wrote show up. */
  turnKey: number;
}

/** The chat's workspace: a lazily loaded file tree and a read-only viewer. */
export function FilesPane({ chatId, sandbox, hasHistory, turnKey }: FilesPaneProps) {
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [manualRefreshes, setManualRefreshes] = useState(0);
  const { view, error, refresh } = sandbox;

  if (view === null) {
    if (error !== undefined) {
      return <ErrorState message={describeError(error)} onRetry={refresh} title="The sandbox status could not be read" />;
    }
    return (
      <div aria-busy="true" aria-label="Loading files" className="grid gap-2 p-4" role="status">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-4 w-36" />
      </div>
    );
  }
  if (view.status === 'none') {
    if (view.lifecycle?.state === 'stopped') {
      return (
        <EmptyState icon={<FolderTreeIcon aria-hidden />} title="The sandbox is stopped">
          It was stopped after a while without use, and its files were saved. Your next message starts a sandbox with those files in it.
        </EmptyState>
      );
    }
    if (hasHistory && view.lifecycle?.savedAt != null) {
      return (
        <EmptyState icon={<FolderTreeIcon aria-hidden />} title="The sandbox is gone">
          Its files were last saved {formatDateTime(view.lifecycle.savedAt)}. Your next message starts a sandbox with those files in it; anything
          changed after that is lost.
        </EmptyState>
      );
    }
    if (hasHistory) {
      return (
        <EmptyState icon={<FolderTreeIcon aria-hidden />} title="The sandbox has expired">
          A sandbox is removed 60 minutes after its last turn began. Your next message starts a new, empty workspace, so the earlier files are not
          carried over.
        </EmptyState>
      );
    }
    return (
      <EmptyState icon={<FolderTreeIcon aria-hidden />} title="No files yet">
        This chat has no sandbox yet. Its workspace is created on the first turn, and the files the agent writes appear here.
      </EmptyState>
    );
  }

  // The sandbox id changes the tree too: a replaced sandbox starts from an empty workspace.
  const refreshKey = turnKey * 1000 + manualRefreshes;
  return (
    <div className="@container flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 border-b bg-paper px-3 py-1.5">
        <p className="font-semibold text-heading text-xs">Workspace files</p>
        <Button
          aria-label="Refresh files"
          onClick={() => {
            setManualRefreshes((count) => count + 1);
          }}
          size="icon-sm"
          variant="ghost"
        >
          <RotateCwIcon aria-hidden />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col @xl:flex-row">
        <div className="max-h-[40%] shrink-0 overflow-auto border-b p-1.5 @xl:max-h-none @xl:w-56 @xl:border-r @xl:border-b-0">
          <DirectoryListing chatId={chatId} depth={0} onSelect={setSelectedPath} path="" refreshKey={refreshKey} selectedPath={selectedPath} />
        </div>
        <div className="min-h-0 min-w-0 flex-1">
          <FileViewer chatId={chatId} path={selectedPath} refreshKey={refreshKey} />
        </div>
      </div>
    </div>
  );
}
