import { chmodSync, chownSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publicKeySet } from '../../src/crypto/audit-key.js';
import { appendAudit, GENESIS_HASH } from '../../src/store/audit.js';
import { assertCheckpointDirStat, CheckpointDirError, MANIFEST_FILE, prepareCheckpointDir, readLatestCheckpoint, verifyCheckpointSignature, writeCheckpoint, type Checkpoint } from '../../src/store/checkpoint.js';
import { startCheckpointScheduler } from '../../src/workers/checkpoint-writer.js';
import { createTestDb, noDb, type TestDb } from '../helpers/db.js';
import { tempSigner } from '../helpers/keys.js';

const { signer, cleanup } = tempSigner();
const keys = publicKeySet([signer.publicKey]);
afterAll(cleanup);

describe('checkpoint directory', () => {
  it('refuses a checkpoint directory inside the database data directory', () => {
    const data = mkdtempSync(join(tmpdir(), 'mantle-pgdata-'));
    try {
      expect(() => prepareCheckpointDir(join(data, 'checkpoints'), data)).toThrow(CheckpointDirError);
      const outside = mkdtempSync(join(tmpdir(), 'mantle-cp-'));
      expect(prepareCheckpointDir(outside, data)).toBeTruthy();
      rmSync(outside, { recursive: true });
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  it('RED-PROOF M1: refuses an existing directory that is group- or world-writable', () => {
    const d = mkdtempSync(join(tmpdir(), 'mantle-cp-'));
    try {
      for (const mode of [0o770, 0o702, 0o777]) {
        chmodSync(d, mode);
        expect(() => prepareCheckpointDir(d)).toThrow(/writable/);
      }
      chmodSync(d, 0o750);
      expect(prepareCheckpointDir(d)).toBeTruthy();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('RED-PROOF M1: refuses a directory not owned by the process uid', () => {
    const uid = process.getuid?.() ?? 0;
    expect(() => assertCheckpointDirStat({ mode: 0o40750, uid: uid + 1, isDirectory: () => true }, uid)).toThrow(/owned/);
    expect(() => assertCheckpointDirStat({ mode: 0o40750, uid, isDirectory: () => true }, uid)).not.toThrow();
    expect(() => assertCheckpointDirStat({ mode: 0o100600, uid, isDirectory: () => false }, uid)).toThrow(/directory/);
  });

  it.skipIf(process.getuid?.() !== 0)('RED-PROOF M1: refuses a real directory owned by another user (root only)', () => {
    const d = mkdtempSync(join(tmpdir(), 'mantle-cp-'));
    try {
      chownSync(d, 65534, 65534);
      expect(() => prepareCheckpointDir(d)).toThrow(/owned/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe.skipIf(noDb)('checkpoint writer (AC6.1a)', () => {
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

  it('writes a signed {head_seq, head_hash, count, ts, key_id, signature} atomically', async () => {
    const empty = await writeCheckpoint(db.app, signer, dir);
    expect(empty).toMatchObject({ head_seq: 0, head_hash: GENESIS_HASH, count: 0, key_id: signer.keyId });
    for (let i = 0; i < 3; i++) await appendAudit(db.app, signer, { actor: 'system', source: 't', action: 'x' });
    const cp = await writeCheckpoint(db.app, signer, dir);
    const head = (await db.app.query('SELECT entry_hash FROM mantle.audit WHERE seq = 3')).rows[0] as { entry_hash: string };
    expect(cp).toMatchObject({ head_seq: 3, count: 3, head_hash: head.entry_hash });
    expect(Object.keys(cp).sort()).toEqual(['count', 'head_hash', 'head_seq', 'key_id', 'signature', 'ts']);
    expect(readdirSync(dir).filter((f) => f.startsWith('.tmp-'))).toEqual([]); // temp file was linked into place and removed
    const files = readdirSync(dir).filter((f) => f.startsWith('checkpoint-'));
    expect(files).toHaveLength(2);
    expect(readFileSync(join(dir, MANIFEST_FILE), 'utf8').trim().split('\n')).toHaveLength(2);
    const onDisk = JSON.parse(readFileSync(join(dir, files.sort()[1] ?? ''), 'utf8')) as Checkpoint;
    expect(onDisk).toEqual(cp);
    expect(verifyCheckpointSignature(keys, onDisk)).toBe(true);
    expect(verifyCheckpointSignature(keys, { ...onDisk, count: 2 })).toBe(false);
    expect(readLatestCheckpoint(dir, keys).latest).toEqual(cp);
  });

  it('scheduler writes at start, on every interval, and on stop (shutdown)', async () => {
    const writes: Checkpoint[] = [];
    const errors: unknown[] = [];
    const s = await startCheckpointScheduler(db.app, signer, dir, { intervalMs: 40, onWrite: (c) => writes.push(c), onError: (e) => errors.push(e) });
    expect(writes).toHaveLength(1);
    await appendAudit(db.app, signer, { actor: 'system', source: 't', action: 'x' });
    await new Promise((r) => setTimeout(r, 150));
    expect(writes.length).toBeGreaterThanOrEqual(2);
    await appendAudit(db.app, signer, { actor: 'system', source: 't', action: 'y' });
    const last = await s.stop();
    expect(last).toMatchObject({ head_seq: 2, count: 2 });
    expect(await s.stop()).toBe(last); // idempotent
    const n = writes.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(writes.length).toBe(n); // timer is gone
    expect(errors).toEqual([]);
    expect(readLatestCheckpoint(dir, keys).latest?.head_seq).toBe(2);
  });

  it('scheduler writes the startup checkpoint even with no onWrite callback', async () => {
    const s = await startCheckpointScheduler(db.app, signer, dir, { intervalMs: 60_000 });
    expect(readdirSync(dir).filter((f) => f.startsWith('checkpoint-'))).toHaveLength(1);
    await s.stop();
    expect(readdirSync(dir).filter((f) => f.startsWith('checkpoint-'))).toHaveLength(2);
  });

  it('scheduler starts degraded (no crash loop) when the first checkpoint cannot be written', async () => {
    const s = await startCheckpointScheduler(db.app, signer, join(dir, 'missing'), { intervalMs: 60_000 });
    expect(s.health()).toEqual({ status: 'degraded', reason: 'audit_checkpoint_stale' });
    await expect(s.stop()).rejects.toThrow();
  });

  it('RED-PROOF M2: logs failures at error level and reports degraded after 3 consecutive failures', async () => {
    const logger = { error: vi.fn(), info: vi.fn() };
    const sub = join(dir, 'sub');
    mkdirSync(sub);
    const s = await startCheckpointScheduler(db.app, signer, sub, { intervalMs: 20, logger });
    expect(s.health()).toEqual({ status: 'ok' });
    rmSync(sub, { recursive: true });
    await vi.waitFor(() => expect(logger.error.mock.calls.length).toBeGreaterThanOrEqual(3), { timeout: 2000, interval: 10 });
    expect(logger.error.mock.calls[0]?.[1]).toBe('audit checkpoint write failed');
    expect(logger.error.mock.calls[0]?.[0]).toMatchObject({ consecutiveFailures: 1 });
    expect(s.health()).toEqual({ status: 'degraded', reason: 'audit_checkpoint_stale' });
    mkdirSync(sub);
    await vi.waitFor(() => expect(s.health()).toEqual({ status: 'ok' }), { timeout: 2000, interval: 10 });
    await s.stop();
  });

  it('RED-PROOF M2: reports degraded when the last success is older than twice the interval', async () => {
    let now = 1_000_000;
    const s = await startCheckpointScheduler(db.app, signer, dir, { intervalMs: 60_000, now: () => now });
    now += 120_000;
    expect(s.health()).toEqual({ status: 'ok' });
    now += 1;
    expect(s.health()).toEqual({ status: 'degraded', reason: 'audit_checkpoint_stale' });
    await s.stop();
  });

  it('scheduler reports a failed write and keeps going', async () => {
    const errors: unknown[] = [];
    const sub = join(dir, 'sub');
    mkdirSync(sub);
    const s = await startCheckpointScheduler(db.app, signer, sub, { intervalMs: 30, onError: (e) => errors.push(e) });
    rmSync(sub, { recursive: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(errors.length).toBeGreaterThan(0);
    mkdirSync(sub);
    await expect(s.stop()).resolves.toMatchObject({ head_seq: 0 });
  });
});
