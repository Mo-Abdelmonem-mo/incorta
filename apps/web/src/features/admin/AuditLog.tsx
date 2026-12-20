import { useState } from 'react';
import { AUDIT_PAGE_SIZE, type AuditRecord, getAudit } from '@/api/admin';
import { Button } from '@/components/ui/button';
import { formatDateTime, MISSING } from '@/lib/format';
import { useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';
import { DataTable, EmptyRow, ResourceView, Section, TD, TH, useAdminFailure } from './parts';

const MAX_DETAIL_CHARS = 160;

/** A record's detail on one line. It is data the server stored, shown as text and never run. */
export function compactDetail(detail: unknown): string {
  if (detail === null || detail === undefined) return MISSING;
  const text = typeof detail === 'string' ? detail : (JSON.stringify(detail) as string | undefined);
  if (text === undefined || text === '' || text === '{}') return MISSING;
  return text.length <= MAX_DETAIL_CHARS ? text : `${text.slice(0, MAX_DETAIL_CHARS - 3)}...`;
}

/** Who changed what and when, newest first. Remount it (change its `key`) to read it again. */
export function AuditLog() {
  const first = useResource((signal) => getAudit(undefined, signal), []);
  return (
    <Section
      description="Sign-ins, refused sign-ins and every change made in the Control Center, newest first. Records are added by the server and cannot be edited here."
      title="Audit log"
    >
      <ResourceView name="The audit log" resource={first}>
        {(records) => <AuditTable firstPage={records} />}
      </ResourceView>
    </Section>
  );
}

function AuditTable({ firstPage }: { firstPage: AuditRecord[] }) {
  const describe = useAdminFailure();
  const [older, setOlder] = useState<AuditRecord[]>([]);
  const [reachedEnd, setReachedEnd] = useState(firstPage.length < AUDIT_PAGE_SIZE);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const records = [...firstPage, ...older];
  const oldest = records.at(-1)?.id;

  const loadOlder = (): void => {
    if (oldest === undefined) return;
    setLoading(true);
    setError(null);
    getAudit(oldest)
      .then(
        (page) => {
          setOlder((current) => [...current, ...page]);
          setReachedEnd(page.length < AUDIT_PAGE_SIZE);
        },
        (failure: unknown) => {
          setError(describe(failure));
        },
      )
      .finally(() => {
        setLoading(false);
      });
  };

  return (
    <>
      <DataTable label="Audit log">
        <thead>
          <tr>
            <th className={TH} scope="col">
              Time
            </th>
            <th className={TH} scope="col">
              Actor
            </th>
            <th className={TH} scope="col">
              Action
            </th>
            <th className={TH} scope="col">
              Target
            </th>
            <th className={TH} scope="col">
              Detail
            </th>
          </tr>
        </thead>
        <tbody>
          {records.length === 0 && <EmptyRow columns={5}>Nothing has been recorded yet.</EmptyRow>}
          {records.map((record) => (
            <tr key={record.id}>
              <td className={TD}>{formatDateTime(record.at)}</td>
              <td className={TD}>{record.actorEmail ?? MISSING}</td>
              <td className={cn(TD, 'font-mono text-xs')}>{record.action}</td>
              <td className={cn(TD, 'max-w-64 truncate font-mono text-xs')} title={record.target ?? undefined}>
                {record.target ?? MISSING}
              </td>
              <td className={cn(TD, 'max-w-md whitespace-normal break-all font-mono text-xs')}>{compactDetail(record.detail)}</td>
            </tr>
          ))}
        </tbody>
      </DataTable>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {reachedEnd ? (
          <p className="text-muted-foreground text-sm">{records.length === 0 ? '' : 'This is the whole log.'}</p>
        ) : (
          <Button disabled={loading} onClick={loadOlder} size="sm" variant="outline">
            {loading ? 'Loading...' : 'Load older'}
          </Button>
        )}
        {error !== null && (
          <p className="text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
      </div>
    </>
  );
}
