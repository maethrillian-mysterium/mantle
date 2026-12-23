import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseKeySet, publicKeySet } from '../../src/crypto/audit-key.js';
import { appendAudit, AuditInputError, entryHash, GENESIS_HASH, type AuditHashed } from '../../src/store/audit.js';
import { verifyAuditLog } from '../../src/store/audit-verify.js';
import { sha256Hex } from '../../src/store/canonical.js';
import { writeCheckpoint } from '../../src/store/checkpoint.js';
import { createTestDb, noDb, type TestDb } from '../helpers/db.js';
import { tempSigner } from '../helpers/keys.js';
import { kinds, seed as seedWith, tamper } from '../helpers/chain.js';

const seed = (db: TestDb, n: number) => seedWith(db.app, signer, n);

const { signer, cleanup } = tempSigner();
const keys = publicKeySet([signer.publicKey]);
afterAll(cleanup);

describe.skipIf(noDb)('audit chain append and verifier (T2.2, T2.3, AC6.1, AC6.1a)', () => {
  let db: TestDb;
  let cpDir: string;
  beforeEach(async () => {
    db = await createTestDb();
    cpDir = mkdtempSync(join(tmpdir(), 'mantle-cp-'));
  });
  afterEach(async () => {
    await db.close();
    rmSync(cpDir, { recursive: true, force: true });
  });

  it('appends a linked, signed chain that verifies', async () => {
    await seed(db, 5);
    const rows = (await db.app.query('SELECT * FROM mantle.audit ORDER BY seq')).rows as Record<string, unknown>[];
    expect(rows.map((r) => Number(r['seq']))).toEqual([1, 2, 3, 4, 5]);
    expect(rows[0]?.['prev_hash']).toBe(GENESIS_HASH);
    for (let i = 1; i < rows.length; i++) expect(rows[i]?.['prev_hash']).toBe(rows[i - 1]?.['entry_hash']);
    expect(rows.every((r) => r['key_id'] === signer.keyId)).toBe(true);
    // Only the hash of details is stored, never the details themselves.
    expect(rows[0]?.['details_hash']).toBe(sha256Hex('{"details":{"request_id":"req_1","why":"test"},"t":"details","v":1}'));
    expect(JSON.stringify(rows)).not.toContain('req_1');
    await writeCheckpoint(db.app, signer, cpDir);
    const r = await verifyAuditLog(db.app, keys, { checkpointDir: cpDir });
    expect(r).toMatchObject({ ok: true, count: 5, findings: [] });
  });

  it('refuses URLs in plaintext columns and secret-bearing keys in details', async () => {
    await expect(appendAudit(db.app, signer, { actor: 'system', source: 'https://n8n.example/webhook/x', action: 'a' })).rejects.toThrow(AuditInputError);
    await expect(appendAudit(db.app, signer, { actor: 'system', source: 's', action: 'a', details: { callback_url: 'x' } })).rejects.toThrow(AuditInputError);
    await expect(appendAudit(db.app, signer, { actor: 'system', source: 's', action: 'a', details: { nested: { api_key: 'x' } } })).rejects.toThrow(AuditInputError);
    expect((await db.app.query('SELECT count(*)::int AS n FROM mantle.audit')).rows[0]).toEqual({ n: 0 });
  });

  it('RED-PROOF: detects a modified row', async () => {
    await seed(db, 5);
    await tamper(db.owner, `UPDATE mantle.audit SET outcome = 'approved' WHERE seq = 2`);
    const r = await verifyAuditLog(db.app, keys);
    expect(r.ok).toBe(false);
    expect(r.findings).toEqual([expect.objectContaining({ kind: 'hash_mismatch', seq: 2 })]);
  });

  it('RED-PROOF: detects a modified row whose hash was recomputed without the key', async () => {
    await seed(db, 5);
    const row = (await db.app.query('SELECT * FROM mantle.audit WHERE seq = 2')).rows[0] as Record<string, unknown>;
    const forged: AuditHashed = {
      seq: 2, prev_hash: row['prev_hash'] as string, ts: (row['ts'] as Date).toISOString(), actor: row['actor'] as string,
      source: row['source'] as string, action: row['action'] as string, outcome: 'approved', details_hash: row['details_hash'] as string,
      key_id: row['key_id'] as string,
    };
    await tamper(db.owner, `UPDATE mantle.audit SET outcome = 'approved', entry_hash = '${entryHash(forged)}' WHERE seq = 2`);
    const r = await verifyAuditLog(db.app, keys);
    expect(kinds(r)).toEqual(['bad_signature', 'prev_hash_mismatch']);
  });

  it('RED-PROOF: detects reordered rows', async () => {
    await seed(db, 5);
    await tamper(db.owner, 'UPDATE mantle.audit SET seq = 1000000 WHERE seq = 2', 'UPDATE mantle.audit SET seq = 2 WHERE seq = 3', 'UPDATE mantle.audit SET seq = 3 WHERE seq = 1000000');
    const r = await verifyAuditLog(db.app, keys);
    expect(r.ok).toBe(false);
    expect(kinds(r)).toEqual(['hash_mismatch', 'prev_hash_mismatch']);
    expect(r.findings.map((f) => f.seq)).toEqual(expect.arrayContaining([2, 3]));
  });

  it('RED-PROOF: detects a deleted middle row', async () => {
    await seed(db, 5);
    await tamper(db.owner, 'DELETE FROM mantle.audit WHERE seq = 3');
    const r = await verifyAuditLog(db.app, keys);
    expect(kinds(r)).toEqual(['prev_hash_mismatch', 'seq_gap']);
    expect(r.findings.every((f) => f.seq === 4)).toBe(true);
  });

  it('RED-PROOF: a truncated tail passes the chain alone but is caught by the checkpoint', async () => {
    await seed(db, 5);
    await writeCheckpoint(db.app, signer, cpDir);
    await tamper(db.owner, 'DELETE FROM mantle.audit WHERE seq > 3');
    // The chain on its own is internally consistent: this is why checkpoints exist.
    expect((await verifyAuditLog(db.app, keys)).ok).toBe(true);
    const r = await verifyAuditLog(db.app, keys, { checkpointDir: cpDir });
    expect(kinds(r)).toEqual(['truncated']);
  });

  it('RED-PROOF: a truncated tail re-grown to the same length is caught by the checkpoint head hash', async () => {
    await seed(db, 5);
    await writeCheckpoint(db.app, signer, cpDir);
    await tamper(db.owner, 'DELETE FROM mantle.audit WHERE seq > 3');
    await seed(db, 2); // even with the real key (a compromised app), history after the checkpoint cannot be rewritten
    const r = await verifyAuditLog(db.app, keys, { checkpointDir: cpDir });
    expect(kinds(r)).toEqual(['checkpoint_mismatch']);
  });

  it('a missing or forged checkpoint is a finding (fail closed)', async () => {
    await seed(db, 2);
    expect(kinds(await verifyAuditLog(db.app, keys, { checkpointDir: cpDir }))).toEqual(['no_checkpoint']);
    const other = tempSigner();
    try {
      await writeCheckpoint(db.app, other.signer, cpDir);
      expect(kinds(await verifyAuditLog(db.app, keys, { checkpointDir: cpDir }))).toEqual(['invalid_checkpoint', 'manifest_invalid', 'no_checkpoint']);
    } finally {
      other.cleanup();
    }
  });

  it('rows signed by a key outside the public key set are flagged; rotated key sets verify', async () => {
    await seed(db, 2);
    const next = tempSigner();
    try {
      await appendAudit(db.app, next.signer, { actor: 'system', source: 'test', action: 'key.rotated' });
      expect(kinds(await verifyAuditLog(db.app, keys))).toEqual(['unknown_key']);
      expect((await verifyAuditLog(db.app, publicKeySet([signer.publicKey, next.signer.publicKey]))).ok).toBe(true);
    } finally {
      next.cleanup();
    }
  });

  it('RED-PROOF M4: a row signed by a key outside its validity range is key_out_of_range', async () => {
    const next = tempSigner();
    try {
      await seed(db, 2); // seq 1-2: old key
      await appendAudit(db.app, next.signer, { actor: 'system', source: 'test', action: 'key.rotated' }); // seq 3: new key
      await seed(db, 1); // seq 4: old key again, after its range closed
      const ks = parseKeySet(JSON.stringify({ version: 1, keys: [
        { key_id: signer.keyId, public_key: signer.publicKey.export({ type: 'spki', format: 'pem' }).toString(), from_seq: 1, to_seq: 2 },
        { key_id: next.signer.keyId, public_key: next.signer.publicKey.export({ type: 'spki', format: 'pem' }).toString(), from_seq: 3 },
      ] }));
      const r = await verifyAuditLog(db.app, ks.keys, { keyRanges: ks.ranges });
      expect(r.findings).toEqual([expect.objectContaining({ kind: 'key_out_of_range', seq: 4 })]);
      // Without ranges (plain --public-key) the same chain verifies.
      expect((await verifyAuditLog(db.app, ks.keys)).ok).toBe(true);
    } finally {
      next.cleanup();
    }
  });

  it('RED-PROOF: 20 concurrent appends produce one valid chain with no fork', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => appendAudit(db.app, signer, { actor: 'system', source: 'load', action: `a${i}` })),
    );
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const seqs = results.map((r) => (r.status === 'fulfilled' ? r.value.seq : 0)).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    const r = await verifyAuditLog(db.app, keys);
    expect(r).toMatchObject({ ok: true, count: 20 });
    const prevs = await db.app.query('SELECT count(DISTINCT prev_hash)::int AS n FROM mantle.audit');
    expect(prevs.rows[0]).toEqual({ n: 20 });
  });
});
