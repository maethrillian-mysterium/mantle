import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { publicKeySet } from '../../src/crypto/audit-key.js';
import { verifyAuditLog } from '../../src/store/audit-verify.js';
import { CheckpointContinuityError, MANIFEST_FILE, ManifestError, writeCheckpoint } from '../../src/store/checkpoint.js';
import { createTestDb, noDb, type TestDb } from '../helpers/db.js';
import { tempSigner } from '../helpers/keys.js';
import { kinds, plantCheckpoint, seed, tamper } from '../helpers/chain.js';

const { signer, cleanup } = tempSigner();
const keys = publicKeySet([signer.publicKey]);
afterAll(cleanup);

const cpFiles = (dir: string) => readdirSync(dir).filter((f) => /^checkpoint-.*\.json$/.test(f)).sort();

describe.skipIf(noDb)('checkpoint continuity (C1) and manifest (M1)', () => {
  let db: TestDb;
  let dir: string;
  beforeEach(async () => {
    db = await createTestDb();
    dir = mkdtempSync(join(tmpdir(), 'mantle-cp-'));
  });
  afterEach(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('RED-PROOF C1(a): rollback below an older checkpoint, regrown past it, with a fresh checkpoint on top, is caught', async () => {
    // The reviewer's probe: 5 rows, checkpoint@5, owner deletes seq>=3 with triggers off, 4 more appends, checkpoint@6.
    await seed(db.app, signer, 5);
    await writeCheckpoint(db.app, signer, dir);
    await tamper(db.owner, 'DELETE FROM mantle.audit WHERE seq >= 3');
    await seed(db.app, signer, 4);
    // checkpoint@6 signed over the rewritten chain (the fixed writer refuses to; see C1(b)), so plant it directly.
    const cp6 = await plantCheckpoint(db.app, signer, dir, new Date(Date.now() + 1000).toISOString());
    expect(cp6.head_seq).toBe(6);
    const r = await verifyAuditLog(db.app, keys, { checkpointDir: dir });
    expect(r.ok).toBe(false);
    expect(r.findings).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'checkpoint_mismatch', seq: 5 })]));
  });

  it('RED-PROOF C1(a): checkpoints whose seq or count go backwards in time are a finding', async () => {
    await seed(db.app, signer, 5);
    const t = Date.now();
    await plantCheckpoint(db.app, signer, dir, new Date(t).toISOString());
    const row3 = (await db.app.query<{ entry_hash: string }>('SELECT entry_hash FROM mantle.audit WHERE seq = 3')).rows[0]?.entry_hash ?? '';
    // A later checkpoint at a lower head (as a writer would sign after a rollback); its row still matches.
    await plantCheckpoint(db.app, signer, dir, new Date(t + 1000).toISOString(), { head_seq: 3, head_hash: row3, count: 3 });
    const r = await verifyAuditLog(db.app, keys, { checkpointDir: dir });
    expect(kinds(r)).toContain('checkpoint_regression');
  });

  it('RED-PROOF C1(b): the writer refuses to sign a chain that does not extend the previous checkpoint (probe)', async () => {
    await seed(db.app, signer, 5);
    await writeCheckpoint(db.app, signer, dir);
    await tamper(db.owner, 'DELETE FROM mantle.audit WHERE seq >= 3');
    await seed(db.app, signer, 4);
    await expect(writeCheckpoint(db.app, signer, dir)).rejects.toBeInstanceOf(CheckpointContinuityError);
    expect(cpFiles(dir)).toHaveLength(1); // nothing was signed
  });

  it('RED-PROOF C1(b): the writer refuses when the head went below the previous checkpoint', async () => {
    await seed(db.app, signer, 5);
    await writeCheckpoint(db.app, signer, dir);
    await tamper(db.owner, 'DELETE FROM mantle.audit WHERE seq >= 3');
    await expect(writeCheckpoint(db.app, signer, dir)).rejects.toBeInstanceOf(CheckpointContinuityError);
    expect(cpFiles(dir)).toHaveLength(1);
  });

  it('the writer signs a chain that extends the previous checkpoint, and the verifier passes', async () => {
    let t = Date.now();
    const clock = () => new Date((t += 1000));
    await writeCheckpoint(db.app, signer, dir, clock);
    await seed(db.app, signer, 2);
    await writeCheckpoint(db.app, signer, dir, clock);
    await writeCheckpoint(db.app, signer, dir, clock); // no new rows: same head is fine
    await seed(db.app, signer, 2);
    await writeCheckpoint(db.app, signer, dir, clock);
    expect(cpFiles(dir)).toHaveLength(4);
    const r = await verifyAuditLog(db.app, keys, { checkpointDir: dir });
    expect(r).toMatchObject({ ok: true, count: 4, findings: [] });
  });

  it('RED-PROOF M1: deleting the newest checkpoint file is a manifest/file mismatch', async () => {
    await seed(db.app, signer, 2);
    await writeCheckpoint(db.app, signer, dir);
    await seed(db.app, signer, 2);
    await writeCheckpoint(db.app, signer, dir);
    const manifest = readFileSync(join(dir, MANIFEST_FILE), 'utf8').trim().split('\n');
    expect(manifest).toHaveLength(2);
    expect(JSON.parse(manifest[1] ?? '{}')).toMatchObject({ n: 2, head_seq: 4, file: cpFiles(dir)[1] });
    unlinkSync(join(dir, cpFiles(dir)[1] ?? ''));
    const r = await verifyAuditLog(db.app, keys, { checkpointDir: dir });
    expect(r.ok).toBe(false);
    expect(kinds(r)).toContain('manifest_mismatch');
  });

  it('RED-PROOF M1: a replaced checkpoint file, an unlisted file and an edited manifest line are findings', async () => {
    await seed(db.app, signer, 2);
    await writeCheckpoint(db.app, signer, dir);
    const [first] = cpFiles(dir);
    // Replace the listed file with a different, validly signed checkpoint: the file's sha256 no longer matches.
    const cp = JSON.parse(readFileSync(join(dir, first ?? ''), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(dir, first ?? ''), `${JSON.stringify(cp)} \n`);
    expect(kinds(await verifyAuditLog(db.app, keys, { checkpointDir: dir }))).toEqual(['manifest_mismatch']);
    writeFileSync(join(dir, first ?? ''), `${JSON.stringify(cp)}\n`);
    expect((await verifyAuditLog(db.app, keys, { checkpointDir: dir })).ok).toBe(true);
    await plantCheckpoint(db.app, signer, dir, new Date(Date.now() + 1000).toISOString());
    expect(kinds(await verifyAuditLog(db.app, keys, { checkpointDir: dir }))).toEqual(['manifest_mismatch']);
    rmSync(join(dir, cpFiles(dir)[1] ?? ''));
    const line = readFileSync(join(dir, MANIFEST_FILE), 'utf8');
    writeFileSync(join(dir, MANIFEST_FILE), line.replace('"head_seq":2', '"head_seq":1'));
    expect(kinds(await verifyAuditLog(db.app, keys, { checkpointDir: dir }))).toContain('manifest_invalid');
  });

  it('the writer refuses to extend a malformed manifest (fail closed)', async () => {
    await writeCheckpoint(db.app, signer, dir);
    appendFileSync(join(dir, MANIFEST_FILE), '{not json\n');
    await expect(writeCheckpoint(db.app, signer, dir)).rejects.toBeInstanceOf(ManifestError);
  });

  it('RED-PROOF L6: a failed write leaves no temp file behind', async () => {
    const at = new Date('2026-12-23T18:00:00.000Z');
    // The final name is taken by a non-empty directory, so the rename fails after the temp file was written.
    const blocker = join(dir, `checkpoint-${'0'.repeat(20)}-${at.toISOString().replace(/[:.]/g, '')}.json`);
    mkdirSync(blocker);
    writeFileSync(join(blocker, 'x'), 'x');
    await expect(writeCheckpoint(db.app, signer, dir, () => at)).rejects.toThrow();
    expect(readdirSync(dir).filter((f) => f.startsWith('.tmp-'))).toEqual([]);
  });
});
