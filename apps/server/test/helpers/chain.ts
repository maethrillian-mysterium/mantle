import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import type { AuditSigner } from '../../src/crypto/audit-key.js';
import { appendAudit } from '../../src/store/audit.js';
import type { FindingKind } from '../../src/store/audit-verify.js';
import { type Checkpoint, signCheckpoint } from '../../src/store/checkpoint.js';

export const kinds = (r: { findings: { kind: FindingKind }[] }) => [...new Set(r.findings.map((f) => f.kind))].sort();

/** Simulates an attacker holding the owner role (or the host): triggers off, then arbitrary SQL. */
export async function tamper(owner: pg.Pool, ...sql: string[]): Promise<void> {
  const c = await owner.connect();
  try {
    await c.query('BEGIN');
    await c.query('ALTER TABLE mantle.audit DISABLE TRIGGER USER');
    for (const s of sql) await c.query(s);
    await c.query('ALTER TABLE mantle.audit ENABLE TRIGGER USER');
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

export async function seed(app: pg.Pool, signer: AuditSigner, n: number): Promise<void> {
  for (let i = 1; i <= n; i++) {
    await appendAudit(app, signer, {
      actor: `user:u${i % 2}`,
      source: 'n8n:siem-v2-triage',
      action: 'decision.recorded',
      outcome: i % 2 ? 'approved' : 'rejected',
      details: { request_id: `req_${i}`, why: 'test' },
    });
  }
}

/**
 * Write a validly signed checkpoint file straight into `dir`, bypassing the writer's continuity check and the
 * manifest: what a holder of the signing key (or an older writer without the check) could produce.
 */
export async function plantCheckpoint(app: pg.Pool, signer: AuditSigner, dir: string, ts: string, override: Partial<Pick<Checkpoint, 'head_seq' | 'head_hash' | 'count'>> = {}): Promise<Checkpoint> {
  const h = (await app.query<{ seq: string; entry_hash: string }>('SELECT seq, entry_hash FROM mantle.audit ORDER BY seq DESC LIMIT 1')).rows[0];
  const n = (await app.query<{ n: number }>('SELECT count(*)::int AS n FROM mantle.audit')).rows[0]?.n ?? 0;
  const cp = signCheckpoint(signer, {
    head_seq: override.head_seq ?? Number(h?.seq ?? 0),
    head_hash: override.head_hash ?? h?.entry_hash ?? '0'.repeat(64),
    count: override.count ?? n,
    ts,
  });
  writeFileSync(join(dir, `checkpoint-${String(cp.head_seq).padStart(20, '0')}-${ts.replace(/[:.]/g, '')}.json`), `${JSON.stringify(cp)}\n`);
  return cp;
}
