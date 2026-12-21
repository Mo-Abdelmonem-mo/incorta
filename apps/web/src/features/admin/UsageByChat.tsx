import { useEffect, useState } from 'react';
import { type CatalogView, CHAT_USAGE_PAGE_SIZE, type ChatUsagePage, getChatUsage } from '@/api/admin';
import { Button } from '@/components/ui/button';
import { formatCount, formatDateTime, formatUsd } from '@/lib/format';
import { cn } from '@/lib/utils';
import { pairLabel } from './catalog';
import { DataTable, EmptyRow, NUM, ResourceView, Section, Tag, TD, TH, useRefreshable } from './parts';
import { shortId } from './SandboxesPanel';

/** "1 to 20 of 57", or "None" for an empty list. */
export function pageRangeText(page: Pick<ChatUsagePage, 'total' | 'offset'> & { shown: number }): string {
  if (page.total === 0 || page.shown === 0) return page.total === 0 ? 'None' : `None on this page, of ${formatCount(page.total)}`;
  return `${formatCount(page.offset + 1)} to ${formatCount(page.offset + page.shown)} of ${formatCount(page.total)}`;
}

/** Usage added up per chat: ids, owners and numbers. Nothing a user or a model wrote. */
export function UsageByChat({ catalog, tick }: { catalog: CatalogView | undefined; tick: number }) {
  const [offset, setOffset] = useState(0);
  const usage = useRefreshable<ChatUsagePage>((signal) => getChatUsage(offset, signal), [offset]);
  const { refresh } = usage;
  useEffect(() => {
    if (tick > 0) refresh();
  }, [tick, refresh]);

  return (
    <Section
      description="Every turn of each chat that still exists, added up, most recently active first. Chats are named by the start of their id and their owner. The three money columns measure different things and are never added together: an estimate from reported tokens, what the agents themselves reported, and what counts against the spending limits."
      title="Usage by chat"
    >
      <ResourceView name="The usage by chat" resource={usage}>
        {(page) => (
          <>
            <DataTable label="Usage by chat">
              <thead>
                <tr>
                  <th className={TH} scope="col">
                    Chat
                  </th>
                  <th className={TH} scope="col">
                    Owner
                  </th>
                  <th className={TH} scope="col">
                    Agent and model now
                  </th>
                  {['Turns', 'Tokens in', 'Tokens out', 'Cache read', 'Cache write', 'Est. from tokens', 'Agent-reported', 'Charged'].map((heading) => (
                    <th className={cn(TH, NUM)} key={heading} scope="col">
                      {heading}
                    </th>
                  ))}
                  <th className={TH} scope="col">
                    Last activity
                  </th>
                </tr>
              </thead>
              <tbody>
                {page.chats.length === 0 && <EmptyRow columns={12}>{page.total === 0 ? 'No chat has run a turn yet.' : 'No more chats.'}</EmptyRow>}
                {page.chats.map((chat) => (
                  <tr key={chat.chatId}>
                    <th className={cn(TD, 'font-mono font-semibold text-xs')} scope="row" title={chat.chatId}>
                      {shortId(chat.chatId)}
                      {chat.playground && <Tag className="ml-2 font-sans">Playground</Tag>}
                    </th>
                    <td className={cn(TD, 'max-w-56 truncate')} title={chat.ownerEmail ?? undefined}>
                      {chat.ownerEmail ?? 'Account without an address'}
                    </td>
                    <td className={TD}>{pairLabel(catalog, chat)}</td>
                    <td className={cn(TD, NUM)}>{formatCount(chat.turns)}</td>
                    <td className={cn(TD, NUM)}>{formatCount(chat.inputTokens)}</td>
                    <td className={cn(TD, NUM)}>{formatCount(chat.outputTokens)}</td>
                    <td className={cn(TD, NUM)}>{formatCount(chat.cacheReadTokens)}</td>
                    <td className={cn(TD, NUM)}>{formatCount(chat.cacheWriteTokens)}</td>
                    <td className={cn(TD, NUM)}>{formatUsd(chat.usageCostMicroUsd)}</td>
                    <td className={cn(TD, NUM)}>{formatUsd(chat.reportedCostMicroUsd)}</td>
                    <td className={cn(TD, NUM)}>{formatUsd(chat.chargedMicroUsd)}</td>
                    <td className={TD}>{formatDateTime(chat.lastActivityAt)}</td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button
                disabled={page.offset === 0}
                onClick={() => {
                  setOffset(Math.max(0, page.offset - CHAT_USAGE_PAGE_SIZE));
                }}
                size="sm"
                variant="outline"
              >
                Newer chats
              </Button>
              <Button
                disabled={page.offset + page.chats.length >= page.total}
                onClick={() => {
                  setOffset(page.offset + CHAT_USAGE_PAGE_SIZE);
                }}
                size="sm"
                variant="outline"
              >
                Older chats
              </Button>
              <p aria-live="polite" className="text-muted-foreground text-sm">
                Chats {pageRangeText({ total: page.total, offset: page.offset, shown: page.chats.length })}
              </p>
            </div>
          </>
        )}
      </ResourceView>
    </Section>
  );
}
