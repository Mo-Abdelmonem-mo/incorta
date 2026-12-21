import { ChevronDownIcon, ChevronRightIcon, FileIcon, FolderIcon, FolderOpenIcon, Link2Icon } from 'lucide-react';
import { useState } from 'react';
import { describeError } from '@/api/errors';
import { listFiles } from '@/api/workspace';
import type { WorkspaceEntry } from '@/api/types';
import { Skeleton } from '@/components/ui/skeleton';
import { useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';

interface TreeProps {
  chatId: string;
  /** Changes when the tree should be read again. */
  refreshKey: number;
  selectedPath: string | null;
  onSelect: (path: string) => void;
}

const ROW = 'flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-sm';
const indent = (depth: number): { paddingLeft: string } => ({ paddingLeft: `${8 + depth * 14}px` });

/** One directory level, read when it is first shown and again on refresh. */
export function DirectoryListing({ path, depth, ...tree }: TreeProps & { path: string; depth: number }) {
  const { chatId, refreshKey } = tree;
  const listing = useResource((signal) => listFiles(chatId, path, signal), [chatId, path, refreshKey]);

  if (listing.status === 'loading') {
    return (
      <div aria-busy="true" aria-label="Loading files" className="grid gap-1 py-1" role="status" style={indent(depth)}>
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-4 w-24" />
      </div>
    );
  }
  if (listing.status === 'error') {
    return (
      <p className="py-1 pr-2 text-destructive text-xs" role="alert" style={indent(depth)}>
        {describeError(listing.error)}{' '}
        <button className="font-semibold underline" onClick={listing.reload} type="button">
          Try again
        </button>
      </p>
    );
  }
  if (listing.data.entries.length === 0) {
    return (
      <p className="py-1 pr-2 text-muted-foreground text-xs" style={indent(depth)}>
        {depth === 0 ? 'The workspace is empty.' : 'Empty folder'}
      </p>
    );
  }
  return (
    <ul>
      {listing.data.entries.map((entry) => (
        <li key={entry.path}>
          <TreeEntry depth={depth} entry={entry} {...tree} />
        </li>
      ))}
      {listing.data.truncated && (
        <li className="py-1 pr-2 text-muted-foreground text-xs" style={indent(depth)}>
          Only the first entries are listed.
        </li>
      )}
    </ul>
  );
}

function TreeEntry({ entry, depth, ...tree }: TreeProps & { entry: WorkspaceEntry; depth: number }) {
  const [expanded, setExpanded] = useState(false);

  if (entry.type === 'directory') {
    const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
    const Folder = expanded ? FolderOpenIcon : FolderIcon;
    return (
      <>
        <button
          aria-expanded={expanded}
          className={cn(ROW, 'hover:bg-accent')}
          onClick={() => {
            setExpanded((open) => !open);
          }}
          style={indent(depth)}
          type="button"
        >
          <Chevron aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <Folder aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate" title={entry.name}>{entry.name}</span>
        </button>
        {expanded && <DirectoryListing depth={depth + 1} path={entry.path} {...tree} />}
      </>
    );
  }

  if (entry.type === 'symlink') {
    // A link can point anywhere, so it is listed but never followed.
    return (
      <p className={cn(ROW, 'text-muted-foreground')} style={indent(depth)}>
        <span aria-hidden className="size-3.5 shrink-0" />
        <Link2Icon aria-hidden className="size-4 shrink-0" />
        <span className="truncate" title={entry.name}>{entry.name}</span>
        <span className="shrink-0 text-xs">(link)</span>
      </p>
    );
  }

  const selected = tree.selectedPath === entry.path;
  return (
    <button
      aria-current={selected ? 'true' : undefined}
      className={cn(ROW, selected ? 'bg-accent font-semibold text-heading' : 'hover:bg-accent')}
      onClick={() => {
        tree.onSelect(entry.path);
      }}
      style={indent(depth)}
      type="button"
    >
      <span aria-hidden className="size-3.5 shrink-0" />
      <FileIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="truncate" title={entry.name}>{entry.name}</span>
    </button>
  );
}
