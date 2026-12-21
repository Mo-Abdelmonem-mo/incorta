import { FileQuestionIcon, FileTextIcon } from 'lucide-react';
import { describeError } from '@/api/errors';
import { readFile } from '@/api/workspace';
import type { WorkspaceFile } from '@/api/types';
import { EmptyState, ErrorState } from '@/components/state-views';
import { Skeleton } from '@/components/ui/skeleton';
import { formatBytes } from '@/features/conversation/messages';
import { useResource } from '@/lib/use-resource';

/** The only image types shown. SVG is excluded on purpose: it can carry script. */
const IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** A `data:` URL for an image the API returned as base64, or `null` if it is not a type we show. */
export function imageDataUrl(file: Pick<WorkspaceFile, 'kind' | 'mediaType' | 'content'>): string | null {
  if (file.kind !== 'image' || file.mediaType === null || file.content === null) return null;
  if (!IMAGE_TYPES.has(file.mediaType) || !/^[A-Za-z0-9+/=\s]*$/.test(file.content)) return null;
  return `data:${file.mediaType};base64,${file.content}`;
}

function TextContent({ content }: { content: string }) {
  const lines = content.split('\n');
  // A trailing newline is the end of the last line, not an extra empty one.
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return (
    <div className="flex min-w-max font-mono text-[12.5px] leading-5">
      <pre aria-hidden className="sticky left-0 select-none border-r bg-background px-3 py-3 text-right text-muted-foreground">
        {lines.map((_, index) => `${index + 1}\n`).join('')}
      </pre>
      {/* Agent-written content: rendered as text nodes only, never as HTML. */}
      <pre aria-label="File contents" className="px-3 py-3 text-foreground" role="group" tabIndex={0}>
        <code>{lines.join('\n')}</code>
      </pre>
    </div>
  );
}

function FileBody({ file }: { file: WorkspaceFile }) {
  if (file.kind === 'text' && file.content !== null) return <TextContent content={file.content} />;
  const image = imageDataUrl(file);
  if (image !== null) {
    return (
      <div className="p-4">
        <img alt={file.path} className="max-w-full rounded-md border" src={image} />
      </div>
    );
  }
  return (
    <EmptyState icon={<FileQuestionIcon aria-hidden />} title="This file cannot be previewed">
      It is a binary file ({formatBytes(file.size)}). Ask the agent about its contents instead.
    </EmptyState>
  );
}

interface FileViewerProps {
  chatId: string;
  path: string | null;
  refreshKey: number;
}

/** A read-only view of one workspace file. */
export function FileViewer({ chatId, path, refreshKey }: FileViewerProps) {
  if (path === null) {
    return (
      <EmptyState icon={<FileTextIcon aria-hidden />} title="No file selected">
        Pick a file from the tree to read it. Files here are read-only.
      </EmptyState>
    );
  }
  return <LoadedFile chatId={chatId} key={path} path={path} refreshKey={refreshKey} />;
}

function LoadedFile({ chatId, path, refreshKey }: FileViewerProps & { path: string }) {
  const file = useResource((signal) => readFile(chatId, path, signal), [chatId, path, refreshKey]);

  return (
    <section aria-label={`File ${path}`} className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-2 border-b bg-paper px-3 py-2">
        <p className="min-w-0 flex-1 truncate font-mono text-foreground text-xs" title={path}>
          {path}
        </p>
        {file.status === 'ready' && <p className="shrink-0 text-muted-foreground text-xs">{formatBytes(file.data.size)}</p>}
        <p className="shrink-0 rounded-full border px-2 py-0.5 font-semibold text-muted-foreground text-xs">Read-only</p>
      </header>
      {file.status === 'ready' && file.data.truncated && (
        <p className="border-b bg-background px-3 py-1.5 text-muted-foreground text-xs" role="note">
          This file is large. Only its beginning is shown.
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-auto bg-paper">
        {file.status === 'loading' && (
          <div aria-busy="true" aria-label="Loading file" className="grid gap-2 p-4" role="status">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        )}
        {file.status === 'error' && <ErrorState message={describeError(file.error)} onRetry={file.reload} title="The file could not be read" />}
        {file.status === 'ready' && <FileBody file={file.data} />}
      </div>
    </section>
  );
}
