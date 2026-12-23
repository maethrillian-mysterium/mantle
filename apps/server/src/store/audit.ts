import type { Pool, PoolClient } from 'pg';
import type { AuditSigner } from '../crypto/audit-key.js';
import { canonicalBytes, sha256Hex } from './canonical.js';

export const GENESIS_HASH = '0'.repeat(64);
/** pg_advisory_xact_lock key that serializes audit appends ("mantlea" in ASCII). */
export const AUDIT_LOCK_KEY = '30787019629282657';
/** Domain separation for Ed25519 signatures, so an entry signature can never pass as a checkpoint one. */
export const ENTRY_SIG_DOMAIN = Buffer.from('mantle.audit.entry.v1\n', 'utf8');

/** The fields covered by entry_hash, exactly. */
export interface AuditHashed {
  seq: number;
  prev_hash: string;
  ts: string; // ISO 8601 UTC with milliseconds, e.g. 2026-12-23T18:00:00.000Z
  actor: string;
  source: string;
  action: string;
  outcome: string | null;
  details_hash: string | null;
  key_id: string;
}

export interface AuditRow extends AuditHashed {
  entry_hash: string;
  signature: string;
}

export interface AuditEvent {
  /** Who: `user:<sso sub>`, `integration:<id>` or `system`. */
  actor: string;
  /** Which source system/workflow, e.g. `n8n:siem-v2-triage`. */
  source: string;
  /** What happened, e.g. `request.created`, `decision.recorded`, `callback.attempt`. */
  action: string;
  /** Result, e.g. `approved`, `rejected`, `timed_out`, `delivered`; null when not applicable. */
  outcome?: string | null;
  /**
   * Details (why, session id, request id, ...). Only SHA-256 of their canonical JSON is stored; the caller keeps
   * the preimage where it belongs. Never pass secrets: resume/callback URLs, API keys, tokens, passwords.
   */
  details?: unknown;
}

/** Format version and type tag inside every hashed entry, so an entry hash cannot be replayed as another structure. */
export const ENTRY_FORMAT = { v: 1, t: 'audit_entry' } as const;

export function entryHash(h: AuditHashed): string {
  const body: AuditHashed & typeof ENTRY_FORMAT = {
    ...ENTRY_FORMAT,
    seq: h.seq,
    prev_hash: h.prev_hash,
    ts: h.ts,
    actor: h.actor,
    source: h.source,
    action: h.action,
    outcome: h.outcome,
    details_hash: h.details_hash,
    key_id: h.key_id,
  };
  return sha256Hex(canonicalBytes(body));
}

/** details_hash = SHA-256(canonical_json({v: 1, t: "details", details})): tagged, so it never equals an entry hash. */
export function detailsHash(details: unknown): string {
  return sha256Hex(canonicalBytes({ v: 1, t: 'details', details }));
}

export function entrySigningMessage(entryHashHex: string): Buffer {
  return Buffer.concat([ENTRY_SIG_DOMAIN, Buffer.from(entryHashHex, 'hex')]);
}

const SECRET_KEY = /(^|_|-)(url|uri|secret|password|passwd|token|api_?key|authorization|cookie|signature)($|_|-)/i;
const URL_LIKE = /[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Refuse secret-bearing keys in details (defence in depth; callers must not pass them at all). Details are only
 * hashed, but a hash of a secret is still an offline oracle for it, so URLs, tokens and keys stay out entirely.
 */
export function assertNoSecrets(v: unknown, path = 'details'): void {
  if (Array.isArray(v)) return v.forEach((x, i) => assertNoSecrets(x, `${path}[${i}]`));
  if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_KEY.test(k)) throw new AuditInputError(`${path}.${k} looks secret-bearing; refused`);
      assertNoSecrets(x, `${path}.${k}`);
    }
  }
}

export class AuditInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditInputError';
  }
}

function checkLabel(name: string, v: unknown, max: number, nullable = false): void {
  if (nullable && (v === null || v === undefined)) return;
  if (typeof v !== 'string' || v.length < 1 || v.length > max || [...v].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) {
    throw new AuditInputError(`${name} must be 1..${max} printable characters`);
  }
  if (URL_LIKE.test(v)) throw new AuditInputError(`${name} must not be a URL`);
}

export interface HeadRow {
  seq: number;
  entry_hash: string;
}

export function toSafeInt(v: unknown, what: string): number {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  if (!Number.isSafeInteger(n)) throw new Error(`${what} is not a safe integer`);
  return n;
}

/**
 * Append one entry. `client` must already be inside a transaction (so a lifecycle change and its audit entry commit
 * together). Serialized by a transaction-scoped advisory lock: the head read and the insert see no interleaving.
 */
export async function appendAuditInTx(client: PoolClient, signer: AuditSigner, ev: AuditEvent, now: () => Date = () => new Date()): Promise<AuditRow> {
  checkLabel('actor', ev.actor, 256);
  checkLabel('source', ev.source, 256);
  checkLabel('action', ev.action, 128);
  checkLabel('outcome', ev.outcome, 128, true);
  let details_hash: string | null = null;
  if (ev.details !== undefined) {
    assertNoSecrets(ev.details);
    details_hash = detailsHash(ev.details);
  }

  await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [AUDIT_LOCK_KEY]);
  const head = await client.query<{ seq: string; entry_hash: string }>(
    'SELECT seq, entry_hash FROM mantle.audit ORDER BY seq DESC LIMIT 1',
  );
  const prev = head.rows[0];
  const hashed: AuditHashed = {
    seq: prev ? toSafeInt(prev.seq, 'head seq') + 1 : 1,
    prev_hash: prev ? prev.entry_hash : GENESIS_HASH,
    ts: now().toISOString(),
    actor: ev.actor,
    source: ev.source,
    action: ev.action,
    outcome: ev.outcome ?? null,
    details_hash,
    key_id: signer.keyId,
  };
  const entry_hash = entryHash(hashed);
  const signature = signer.sign(entrySigningMessage(entry_hash));
  await client.query(
    `INSERT INTO mantle.audit (seq, prev_hash, ts, actor, source, action, outcome, details_hash, key_id, entry_hash, signature)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [hashed.seq, hashed.prev_hash, hashed.ts, hashed.actor, hashed.source, hashed.action, hashed.outcome, hashed.details_hash, hashed.key_id, entry_hash, signature],
  );
  return { ...hashed, entry_hash, signature };
}

/** Append one entry in its own transaction. */
export async function appendAudit(pool: Pool, signer: AuditSigner, ev: AuditEvent): Promise<AuditRow> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = await appendAuditInTx(client, signer, ev);
    await client.query('COMMIT');
    return row;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

interface DbAuditRow {
  seq: string;
  prev_hash: string;
  ts: Date;
  actor: string;
  source: string;
  action: string;
  outcome: string | null;
  details_hash: string | null;
  key_id: string;
  entry_hash: string;
  signature: string;
}

export const AUDIT_COLUMNS = 'seq, prev_hash, ts, actor, source, action, outcome, details_hash, key_id, entry_hash, signature';

export function fromDb(r: DbAuditRow): AuditRow {
  return {
    seq: toSafeInt(r.seq, 'seq'),
    prev_hash: r.prev_hash,
    ts: r.ts.toISOString(),
    actor: r.actor,
    source: r.source,
    action: r.action,
    outcome: r.outcome,
    details_hash: r.details_hash,
    key_id: r.key_id,
    entry_hash: r.entry_hash,
    signature: r.signature,
  };
}

export type { DbAuditRow };
