import type pg from 'pg';

/** Something that can run a statement: the pool, or a client inside a transaction. */
export interface Queryable {
  query<Row extends pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<Row>>;
}

export interface AuditEntry {
  /** Null when nobody is signed in, as for a failed sign-in. */
  actorId: string | null;
  action: string;
  target?: string;
  /** Never a secret, a password or message content. */
  detail?: Record<string, unknown>;
}

/** Appends one record. Pass the transaction's client so the record and the change stand or fall together. */
export async function recordAudit(queryable: Queryable, entry: AuditEntry): Promise<void> {
  await queryable.query('insert into audit_log (actor_id, action, target, detail) values ($1, $2, $3, $4)', [
    entry.actorId,
    entry.action,
    entry.target ?? null,
    entry.detail === undefined ? null : JSON.stringify(entry.detail),
  ]);
}
