// Round-2 review findings N1, N2, N3, N4, N5, N7, L2 and manifest ordering. Each RED-PROOF test failed on the
// code before its fix.
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KeyRange } from '../../src/crypto/audit-key.js';
import { publicKeySet } from '../../src/crypto/audit-key.js';
import { loadConfig } from '../../src/config.js';
import { GENESIS_HASH } from '../../src/store/audit.js';
import { verifyAuditLog } from '../../src/store/audit-verify.js';
import {
  CheckpointLockError,
  LOCK_FILE,
  MANIFEST_FILE,
  ManifestError,
  ManifestPartialLineError,
  manifestEntryHash,
  type ManifestEntry,
  writeCheckpoint,
} from '../../src/store/checkpoint.js';
import { openStore } from '../../src/store/runtime.js';
import { startCheckpointScheduler } from '../../src/workers/checkpoint-writer.js';
import { createTestDb, noDb, pgInfo, type TestDb } from '../helpers/db.js';
import { tempKey, tempSigner } from '../helpers/keys.js';
import { kinds, plantCheckpoint, seed, tamper } from '../helpers/chain.js';

const a = tempSigner();
const b = tempSigner();
const signer = a.signer;
const keys = publicKeySet([signer.publicKey]);
afterAll(() => {
  a.cleanup();
  b.cleanup();
});

const cpFiles = (dir: string) => readdirSync(dir).filter((f) => /^checkpoint-.*\.json$/.test(f)).sort();
const manifestLines = (dir: string) => readFileSync(join(dir, MANIFEST_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as ManifestEntry);
const logger = () => ({ error: vi.fn(), info: vi.fn() });

describe.skipIf(noDb)('checkpoint hardening (round 2)', () => {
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

  describe('N1: the writer verifies the manifest before trusting it', () => {
    it('RED-PROOF N1: a forged unsigned manifest line with head_seq 0 does not get a lowered head signed', async () => {
      await seed(db.app, signer, 5);
      await writeCheckpoint(db.app, signer, dir);
      const [first] = manifestLines(dir);
      const forged = {
        n: 2,
        prev: manifestEntryHash(first as ManifestEntry),
        file: first?.file,
        file_sha256: first?.file_sha256,
        head_seq: 0,
        head_hash: GENESIS_HASH,
        count: 0,
        ts: new Date().toISOString(),
        key_id: signer.keyId,
        signature: 'AAAA',
      };
      appendFileSync(join(dir, MANIFEST_FILE), `${JSON.stringify(forged)}\n`);
      await tamper(db.owner, 'DELETE FROM mantle.audit');
      await expect(writeCheckpoint(db.app, signer, dir)).rejects.toBeInstanceOf(ManifestError);
      expect(cpFiles(dir)).toHaveLength(1);
    });

    it('RED-PROOF N1: a manifest line signed by another key is refused', async () => {
      await writeCheckpoint(db.app, b.signer, dir);
      await expect(writeCheckpoint(db.app, signer, dir)).rejects.toBeInstanceOf(ManifestError);
    });

    it('RED-PROOF N1: the last listed checkpoint file must exist with the listed sha256', async () => {
      await seed(db.app, signer, 2);
      await writeCheckpoint(db.app, signer, dir);
      const [f] = cpFiles(dir);
      const path = join(dir, f ?? '');
      const body = readFileSync(path, 'utf8');
      chmodSync(path, 0o640);
      writeFileSync(path, `${body.trim()} \n`);
      await expect(writeCheckpoint(db.app, signer, dir)).rejects.toBeInstanceOf(ManifestError);
      rmSync(path);
      await expect(writeCheckpoint(db.app, signer, dir)).rejects.toBeInstanceOf(ManifestError);
      expect(cpFiles(dir)).toHaveLength(0);
    });
  });

  describe('N2: every successful write logs an anchor line', () => {
    it('RED-PROOF N2: logs {event: audit_checkpoint, head_seq, head_hash, count, manifest_line_hash, key_id} at info', async () => {
      await seed(db.app, signer, 3);
      const log = logger();
      const s = await startCheckpointScheduler(db.app, signer, dir, { intervalMs: 60_000, logger: log });
      const line = manifestLines(dir).at(-1) as ManifestEntry;
      const anchor = log.info.mock.calls.find((c) => (c[0] as { event?: string }).event === 'audit_checkpoint')?.[0] as Record<string, unknown>;
      expect(anchor).toEqual({ event: 'audit_checkpoint', head_seq: 3, head_hash: line.head_hash, count: 3, manifest_line_hash: manifestEntryHash(line), key_id: signer.keyId });
      await s.stop();
      expect(log.info.mock.calls.filter((c) => (c[0] as { event?: string }).event === 'audit_checkpoint')).toHaveLength(2);
    });
  });

  describe('N4: tamper suspicion degrades health at once; startup does not crash-loop', () => {
    it('RED-PROOF N4: a continuity failure on the first write starts degraded (audit_tamper_suspected), signs nothing', async () => {
      await seed(db.app, signer, 5);
      await writeCheckpoint(db.app, signer, dir);
      await tamper(db.owner, 'DELETE FROM mantle.audit WHERE seq >= 3');
      const log = logger();
      const s = await startCheckpointScheduler(db.app, signer, dir, { intervalMs: 60_000, logger: log });
      expect(s.health()).toEqual({ status: 'degraded', reason: 'audit_tamper_suspected' });
      expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'audit_tamper_suspected' }), expect.any(String));
      expect(cpFiles(dir)).toHaveLength(1);
      await expect(s.stop()).rejects.toThrow();
      expect(cpFiles(dir)).toHaveLength(1);
    });

    it('RED-PROOF N4: a manifest signature failure while running degrades on the first failure', async () => {
      const log = logger();
      const s = await startCheckpointScheduler(db.app, signer, dir, { intervalMs: 20, logger: log });
      expect(s.health()).toEqual({ status: 'ok' });
      const path = join(dir, MANIFEST_FILE);
      writeFileSync(path, readFileSync(path, 'utf8').replace(/"signature":"[^"]*"/, '"signature":"AAAA"'));
      await vi.waitFor(() => expect(s.health()).toEqual({ status: 'degraded', reason: 'audit_tamper_suspected' }), { timeout: 2000, interval: 5 });
      expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'audit_tamper_suspected' }), expect.any(String));
      await s.stop().catch(() => undefined);
    });

    it('RED-PROOF N4: an ordinary failure of the first write starts degraded instead of throwing', async () => {
      const s = await startCheckpointScheduler(db.app, signer, join(dir, 'missing'), { intervalMs: 60_000, logger: logger() });
      expect(s.health()).toEqual({ status: 'degraded', reason: 'audit_checkpoint_stale' });
      mkdirSync(join(dir, 'missing'));
      await s.stop();
      expect(s.health()).toEqual({ status: 'ok' });
    });
  });

  describe('N3: off-box comparison', () => {
    async function threeCheckpoints(): Promise<void> {
      let t = Date.now();
      const clock = () => new Date((t += 1000));
      await seed(db.app, signer, 2);
      await writeCheckpoint(db.app, signer, dir, clock);
      await seed(db.app, signer, 2);
      await writeCheckpoint(db.app, signer, dir, clock);
      await seed(db.app, signer, 2);
      await writeCheckpoint(db.app, signer, dir, clock);
    }

    it('RED-PROOF N3: a local manifest rolled back below the off-box copy is manifest_rollback (and the tail rows are caught)', async () => {
      await threeCheckpoints();
      const off = mkdtempSync(join(tmpdir(), 'mantle-offbox-'));
      try {
        cpSync(dir, off, { recursive: true });
        // Host attacker: drop the last checkpoint, its manifest line and the rows it covered.
        const last = cpFiles(dir).at(-1) ?? '';
        rmSync(join(dir, last));
        const text = readFileSync(join(dir, MANIFEST_FILE), 'utf8').split('\n');
        writeFileSync(join(dir, MANIFEST_FILE), `${text.slice(0, 2).join('\n')}\n`);
        await tamper(db.owner, 'DELETE FROM mantle.audit WHERE seq > 4');
        expect((await verifyAuditLog(db.app, keys, { checkpointDir: dir })).ok).toBe(true); // the stated local limit
        const r = await verifyAuditLog(db.app, keys, { checkpointDir: dir, offboxDir: off });
        expect(kinds(r)).toEqual(expect.arrayContaining(['manifest_rollback', 'truncated']));
      } finally {
        rmSync(off, { recursive: true, force: true });
      }
    });

    it('an off-box copy that lags behind local is fine; a diverging off-box line is manifest_rollback', async () => {
      await seed(db.app, signer, 2);
      await writeCheckpoint(db.app, signer, dir);
      const off = mkdtempSync(join(tmpdir(), 'mantle-offbox-'));
      try {
        cpSync(dir, off, { recursive: true });
        await seed(db.app, signer, 2);
        await writeCheckpoint(db.app, signer, dir);
        expect(await verifyAuditLog(db.app, keys, { checkpointDir: dir, offboxDir: off })).toMatchObject({ ok: true, findings: [] });
        // Local manifest rewritten from scratch (validly signed, since the attacker has the key): no longer extends off-box.
        rmSync(join(dir, MANIFEST_FILE));
        for (const f of cpFiles(dir)) rmSync(join(dir, f));
        await writeCheckpoint(db.app, signer, dir, () => new Date(Date.now() + 5000));
        expect(kinds(await verifyAuditLog(db.app, keys, { checkpointDir: dir, offboxDir: off }))).toContain('manifest_rollback');
      } finally {
        rmSync(off, { recursive: true, force: true });
      }
    });
  });

  describe('N5: key validity ranges apply to checkpoints and manifest lines', () => {
    const ranges = (): ReadonlyMap<string, KeyRange> => new Map([[a.signer.keyId, { from_seq: 1, to_seq: 3 }], [b.signer.keyId, { from_seq: 4, to_seq: null }]]);
    const both = publicKeySet([a.signer.publicKey, b.signer.publicKey]);

    it('RED-PROOF N5: a retired key signing a checkpoint above its to_seq is key_out_of_range', async () => {
      await seed(db.app, a.signer, 3);
      await seed(db.app, b.signer, 2);
      // Old key A (valid to seq 3) signs a checkpoint and manifest line at head 5.
      await writeCheckpoint(db.app, a.signer, dir);
      const r = await verifyAuditLog(db.app, both, { checkpointDir: dir, keyRanges: ranges() });
      expect(r.findings.filter((f) => f.kind === 'key_out_of_range').map((f) => f.detail).join('\n')).toMatch(/checkpoint[\s\S]*manifest|manifest[\s\S]*checkpoint/);
    });

    it('RED-PROOF N5: a key signing a checkpoint below its from_seq - 1 is key_out_of_range; from_seq - 1 is allowed', async () => {
      await seed(db.app, a.signer, 3);
      await writeCheckpoint(db.app, a.signer, dir); // A at head 3: in range
      const ok = await verifyAuditLog(db.app, both, { checkpointDir: dir, keyRanges: ranges() });
      expect(ok).toMatchObject({ ok: true });
      const d2 = mkdtempSync(join(tmpdir(), 'mantle-cp-'));
      try {
        await writeCheckpoint(db.app, b.signer, d2); // B (from 4) at head 3: the rotation checkpoint, allowed
        expect(await verifyAuditLog(db.app, both, { checkpointDir: d2, keyRanges: ranges() })).toMatchObject({ ok: true });
        const row2 = (await db.app.query<{ entry_hash: string }>('SELECT entry_hash FROM mantle.audit WHERE seq = 2')).rows[0]?.entry_hash ?? '';
        await plantCheckpoint(db.app, b.signer, d2, new Date(Date.now() + 1000).toISOString(), { head_seq: 2, head_hash: row2, count: 2 });
        const r = await verifyAuditLog(db.app, both, { checkpointDir: d2, keyRanges: ranges() });
        expect(kinds(r)).toContain('key_out_of_range');
      } finally {
        rmSync(d2, { recursive: true, force: true });
      }
    });
  });

  it('RED-PROOF ordering: checkpoints are ordered by manifest n, not ts (a clock step back is not a regression)', async () => {
    const t = Date.now();
    await seed(db.app, signer, 2);
    await writeCheckpoint(db.app, signer, dir, () => new Date(t + 60_000));
    await seed(db.app, signer, 2);
    await writeCheckpoint(db.app, signer, dir, () => new Date(t)); // clock stepped back
    expect(await verifyAuditLog(db.app, keys, { checkpointDir: dir })).toMatchObject({ ok: true, findings: [] });
  });

  describe('N7: writer lock and partial manifest lines', () => {
    it('RED-PROOF N7: a lock held by another live process refuses the write; nothing is signed', async () => {
      writeFileSync(join(dir, LOCK_FILE), JSON.stringify({ pid: process.ppid, host: hostname() }));
      await expect(writeCheckpoint(db.app, signer, dir)).rejects.toBeInstanceOf(CheckpointLockError);
      expect(cpFiles(dir)).toHaveLength(0);
      expect(existsSync(join(dir, LOCK_FILE))).toBe(true); // not ours to remove
    });

    it('RED-PROOF N7: two concurrent writers in one process: one is refused', async () => {
      const r = await Promise.allSettled([writeCheckpoint(db.app, signer, dir), writeCheckpoint(db.app, signer, dir)]);
      expect(r.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect((r.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(CheckpointLockError);
      expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
    });

    it('a stale lock (dead pid on this host) is taken over', async () => {
      const dead = spawnSync(process.execPath, ['-e', '']).pid;
      writeFileSync(join(dir, LOCK_FILE), JSON.stringify({ pid: dead, host: hostname() }));
      await expect(writeCheckpoint(db.app, signer, dir)).resolves.toMatchObject({ head_seq: 0 });
      expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
    });

    it('RED-PROOF N7: a partial trailing manifest line is refused, logged with the recovery procedure, and a verifier finding', async () => {
      await writeCheckpoint(db.app, signer, dir);
      appendFileSync(join(dir, MANIFEST_FILE), '{"n":2,"prev":"ab');
      await expect(writeCheckpoint(db.app, signer, dir)).rejects.toBeInstanceOf(ManifestPartialLineError);
      const log = logger();
      const s = await startCheckpointScheduler(db.app, signer, dir, { intervalMs: 60_000, logger: log });
      expect(s.health().status).toBe('degraded');
      const call = log.error.mock.calls.find((c) => (c[0] as { event?: string }).event === 'audit_manifest_partial_line');
      expect((call?.[0] as { recovery?: string }).recovery).toMatch(/off-box/);
      expect(cpFiles(dir)).toHaveLength(1);
      await s.stop().catch(() => undefined);
      const r = await verifyAuditLog(db.app, keys, { checkpointDir: dir });
      expect(r.findings).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'manifest_invalid', detail: expect.stringMatching(/partial/) })]));
    });
  });

  describe('L2: the database must be UTF8', () => {
    it('RED-PROOF L2: openStore refuses a database whose encoding is not UTF8', async () => {
      if (!pgInfo) throw new Error('no db');
      const name = `mantle_ascii_${Date.now().toString(36)}`;
      const su = new pg.Client({ host: pgInfo.host, port: pgInfo.port, user: pgInfo.superUser, password: pgInfo.superPassword, database: 'postgres' });
      await su.connect();
      await su.query(`CREATE DATABASE ${name} ENCODING 'SQL_ASCII' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`);
      const k = tempKey();
      const work = mkdtempSync(join(tmpdir(), 'mantle-store-'));
      try {
        const urlFile = join(work, 'db_url');
        const url = `postgres://${encodeURIComponent(pgInfo.superUser)}:${encodeURIComponent(pgInfo.superPassword)}@${pgInfo.host}:${pgInfo.port}/${name}`;
        writeFileSync(urlFile, url, { mode: 0o600 });
        chmodSync(urlFile, 0o600);
        const cpDir = join(work, 'cp');
        const config = loadConfig({
          MANTLE_AUDIT_KEY_REF: k.ref,
          MANTLE_DATABASE_URL_REF: `file:${urlFile}`,
          MANTLE_AUDIT_CHECKPOINT_DIR: cpDir,
          MANTLE_DB_DATA_DIR: join(work, 'pgdata'),
        });
        await expect(openStore(config, signer, logger())).rejects.toThrow(/UTF8/);
        expect(existsSync(cpDir) ? cpFiles(cpDir) : []).toEqual([]);
      } finally {
        rmSync(work, { recursive: true, force: true });
        k.cleanup();
        await su.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        await su.end();
      }
    });
  });
});
