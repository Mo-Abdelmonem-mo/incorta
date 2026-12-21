import { PanelRightCloseIcon } from 'lucide-react';
import { ErrorBoundary } from '@/components/error-boundary';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { FilesPane } from './FilesPane';
import { PreviewPane } from './PreviewPane';
import type { SandboxState } from './use-sandbox';

interface WorkspacePanelProps {
  chatId: string;
  sandbox: SandboxState;
  turnKey: number;
  /** The chat already has messages, so a missing sandbox is an expired one. */
  hasHistory: boolean;
  onClose: () => void;
}

/** The right-hand panel: what the agent built (Preview) and what it wrote (Files). */
export function WorkspacePanel({ chatId, sandbox, turnKey, hasHistory, onClose }: WorkspacePanelProps) {
  return (
    <aside aria-label="Workspace" className="h-full min-h-0 bg-background">
      <Tabs className="h-full min-h-0 gap-0" defaultValue="preview">
        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b px-3">
          <TabsList variant="line">
            <TabsTrigger value="preview">Preview</TabsTrigger>
            <TabsTrigger value="files">Files</TabsTrigger>
          </TabsList>
          <Button aria-label="Close workspace panel" onClick={onClose} size="icon-sm" variant="ghost">
            <PanelRightCloseIcon aria-hidden />
          </Button>
        </div>
        {/* The boundaries sit below the header so a crashed pane can still be closed or switched. */}
        <TabsContent className="min-h-0 flex-1" value="preview">
          <ErrorBoundary region="The preview">
            <PreviewPane chatId={chatId} hasHistory={hasHistory} sandbox={sandbox} />
          </ErrorBoundary>
        </TabsContent>
        <TabsContent className="min-h-0 flex-1" value="files">
          <ErrorBoundary region="The files">
            <FilesPane chatId={chatId} hasHistory={hasHistory} sandbox={sandbox} turnKey={turnKey} />
          </ErrorBoundary>
        </TabsContent>
      </Tabs>
    </aside>
  );
}
