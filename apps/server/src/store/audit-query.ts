import type { Pool } from 'pg';
import { AUDIT_COLUMNS, type AuditRow, type DbAuditRow, fromDb } from './audit.js';

export interface AuditQuery {
  /** Person or machine: exact actor, e.g. `user:<sub>`. */
  actor?: string;
  /** Source system/workflow, exact match. */
  source?: string;
  action?: string;
  outcome?: string;
  /** Inclusive lower bound (ISO 8601). */
  from?: string;
  /** Exclusive upper bound (ISO 8601). */
  to?: string;
  /** Return entries with seq greater than this (keyset pagination). */
  afterSeq?: number;
  limit?: number;
}

export const AUDIT_QUERY_MAX_LIMIT = 1000;

export class AuditQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditQueryError';
  }
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):?(\d{2})))?$/;

/**
 * Strict ISO 8601: `YYYY-MM-DD` (UTC midnight) or `YYYY-MM-DDTHH:MM[:SS[.fff]]` followed by `Z` or `±HH:MM` /
 * `±HHMM`. Impossible calendar dates and times (Feb 30, 24:00, 10:60) and date-times without a zone are refused
 * rather than rolled over or read in the server's local time.
 */
export function parseIsoDate(name: string, v: string): string {
  const bad = () => new AuditQueryError(`${name} must be an ISO 8601 date (YYYY-MM-DD) or date-time with Z or an offset`);
  const m = ISO_DATE.exec(v);
  if (!m) throw bad();
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [h, mi, s] = [Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)];
  const ms = Number((m[7] ?? '0').padEnd(3, '0').slice(0, 3));
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const daysIn = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1] ?? 0;
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || d > daysIn || h > 23 || mi > 59 || s > 59) throw bad();
  let offsetMin = 0;
  if (m[9]) {
    const [oh, om] = [Number(m[10]), Number(m[11])];
    if (oh > 23 || om > 59) throw bad();
    offsetMin = (m[9] === '-' ? -1 : 1) * (oh * 60 + om);
  }
  const out = new Date(0);
  out.setUTCFullYear(y, mo - 1, d); // not Date.UTC: it maps years 0-99 to 1900-1999
  out.setUTCHours(h, mi, s, ms);
  out.setTime(out.getTime() - offsetMin * 60_000);
  if (Number.isNaN(out.getTime())) throw bad();
  return out.toISOString();
}

/** Build the parameterized query (exported for tests). Values are never interpolated into SQL. */
export function buildAuditQuery(q: AuditQuery): { text: string; values: unknown[] } {
  const where: string[] = [];
  const values: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    values.push(v);
    where.push(sql.replace('?', `$${values.length}`));
  };
  if (q.actor !== undefined) add('actor = ?', q.actor);
  if (q.source !== undefined) add('source = ?', q.source);
  if (q.action !== undefined) add('action = ?', q.action);
  if (q.outcome !== undefined) add('outcome = ?', q.outcome);
  if (q.from !== undefined) add('ts >= ?::timestamptz', parseIsoDate('from', q.from));
  if (q.to !== undefined) add('ts < ?::timestamptz', parseIsoDate('to', q.to));
  if (q.afterSeq !== undefined) {
    if (!Number.isSafeInteger(q.afterSeq) || q.afterSeq < 0) throw new AuditQueryError('afterSeq must be a non-negative integer');
    add('seq > ?', q.afterSeq);
  }
  const limit = q.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > AUDIT_QUERY_MAX_LIMIT) {
    throw new AuditQueryError(`limit must be 1..${AUDIT_QUERY_MAX_LIMIT}`);
  }
  values.push(limit);
  const text = `SELECT ${AUDIT_COLUMNS} FROM mantle.audit${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY seq LIMIT $${values.length}`;
  return { text, values };
}

/** Audit search (AC6.4): by person, source system, outcome and date range. Read-only, app role suffices. */
export async function queryAudit(pool: Pool, q: AuditQuery): Promise<AuditRow[]> {
  const { text, values } = buildAuditQuery(q);
  const res = await pool.query<DbAuditRow>(text, values);
  return res.rows.map(fromDb);
}
