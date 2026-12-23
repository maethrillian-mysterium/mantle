import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendAuditInTx } from '../../src/store/audit.js';
import { AuditQueryError, buildAuditQuery, queryAudit } from '../../src/store/audit-query.js';
import { parseQueryArgs } from '../../src/cli/audit-query.js';
import { createTestDb, noDb, type TestDb } from '../helpers/db.js';
import { tempSigner } from '../helpers/keys.js';

describe('audit query builder', () => {
  it('parameterizes every filter (no interpolation)', () => {
    const q = buildAuditQuery({ actor: "x' OR 1=1 --", source: 's', outcome: 'approved', from: '2026-12-01', to: '2026-12-02T00:00:00Z', limit: 5 });
    expect(q.text).not.toContain('OR 1=1');
    expect(q.values).toEqual(["x' OR 1=1 --", 's', 'approved', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', 5]);
  });
  it('rejects bad dates and limits', () => {
    expect(() => buildAuditQuery({ from: 'yesterday' })).toThrow(AuditQueryError);
    expect(() => buildAuditQuery({ limit: 0 })).toThrow(AuditQueryError);
    expect(() => buildAuditQuery({ limit: 1001 })).toThrow(AuditQueryError);
  });
  it('RED-PROOF L3: rejects impossible dates and date-times without a zone', () => {
    for (const bad of ['2026-02-30', '2026-13-01', '2026-00-10', '2026-12-32', '2026-12-01T24:00:00Z', '2026-12-01T10:60Z', '2026-12-01T10:00:00',
      '2026-12-01T10:00', '2026-12-01 10:00:00Z', '2026-12-01T10:00:00+2400', '2026-12-01T10:00:00+25:00', '2025-02-29']) {
      expect(() => buildAuditQuery({ from: bad }), bad).toThrow(AuditQueryError);
    }
    expect(buildAuditQuery({ from: '2028-02-29' }).values).toEqual(['2028-02-29T00:00:00.000Z', 100]);
    expect(buildAuditQuery({ from: '2026-12-01T10:00:00+02:00' }).values).toEqual(['2026-12-01T08:00:00.000Z', 100]);
    expect(buildAuditQuery({ from: '2026-12-01T10:00Z' }).values).toEqual(['2026-12-01T10:00:00.000Z', 100]);
    expect(buildAuditQuery({ from: '2026-12-01T10:00:00.123-0130' }).values).toEqual(['2026-12-01T11:30:00.123Z', 100]);
  });
  it('CLI flags map to the same query', () => {
    expect(parseQueryArgs(['--actor', 'user:a', '--source', 'n8n:wf', '--outcome', 'rejected', '--from', '2026-12-01', '--to', '2026-12-31', '--limit', '10', '--after-seq', '3'])).toEqual({
      actor: 'user:a', source: 'n8n:wf', outcome: 'rejected', from: '2026-12-01', to: '2026-12-31', limit: 10, afterSeq: 3,
    });
    expect(() => parseQueryArgs(['--bogus', 'x'])).toThrow();
    expect(() => parseQueryArgs(['--limit', '-1'])).toThrow();
  });
});

describe.skipIf(noDb)('audit query against the store (T2.5, AC6.4)', () => {
  let db: TestDb;
  const { signer, cleanup } = tempSigner();
  beforeAll(async () => {
    db = await createTestDb();
    const events: [string, string, string, string][] = [
      ['user:alice', 'n8n:siem', 'approved', '2026-12-01T10:00:00.000Z'],
      ['user:bob', 'n8n:siem', 'rejected', '2026-12-02T10:00:00.000Z'],
      ['user:alice', 'zapier:crm', 'rejected', '2026-12-03T10:00:00.000Z'],
      ['user:alice', 'n8n:siem', 'rejected', '2026-12-04T10:00:00.000Z'],
      ['system', 'n8n:siem', 'timed_out', '2026-12-05T10:00:00.000Z'],
    ];
    const c = await db.app.connect();
    try {
      for (const [actor, source, outcome, ts] of events) {
        await c.query('BEGIN');
        await appendAuditInTx(c, signer, { actor, source, action: 'decision.recorded', outcome }, () => new Date(ts));
        await c.query('COMMIT');
      }
    } finally {
      c.release();
    }
  });
  afterAll(async () => {
    await db?.close();
    cleanup();
  });

  const seqs = async (q: Parameters<typeof queryAudit>[1]) => (await queryAudit(db.app, q)).map((r) => r.seq);

  it('filters by person, source system, outcome and date range, alone and combined', async () => {
    expect(await seqs({})).toEqual([1, 2, 3, 4, 5]);
    expect(await seqs({ actor: 'user:alice' })).toEqual([1, 3, 4]);
    expect(await seqs({ source: 'n8n:siem' })).toEqual([1, 2, 4, 5]);
    expect(await seqs({ outcome: 'rejected' })).toEqual([2, 3, 4]);
    expect(await seqs({ from: '2026-12-02', to: '2026-12-04' })).toEqual([2, 3]);
    expect(await seqs({ actor: 'user:alice', source: 'n8n:siem', outcome: 'rejected', from: '2026-12-01', to: '2026-12-31' })).toEqual([4]);
  });

  it('paginates by seq', async () => {
    expect(await seqs({ limit: 2 })).toEqual([1, 2]);
    expect(await seqs({ limit: 2, afterSeq: 2 })).toEqual([3, 4]);
  });

  it('returns hashes and signatures only, no details payload', async () => {
    const [row] = await queryAudit(db.app, { limit: 1 });
    expect(Object.keys(row ?? {}).sort()).toEqual(['action', 'actor', 'details_hash', 'entry_hash', 'key_id', 'outcome', 'prev_hash', 'seq', 'signature', 'source', 'ts']);
  });
});
