import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { type AuditSigner, type KeyRange, type PublicKeySet, publicKeySet, verifySignature } from '../crypto/audit-key.js';
import { isInside } from '../crypto/secret-ref.js';
import { GENESIS_HASH, toSafeInt } from './audit.js';
import { canonicalBytes, sha256Hex } from './canonical.js';

export const CHECKPOINT_SIG_DOMAIN = Buffer.from('mantle.audit.checkpoint.v1\n', 'utf8');
export const MANIFEST_SIG_DOMAIN = Buffer.from('mantle.audit.manifest.v1\n', 'utf8');
/** Append-only list of every checkpoint written to the directory, one signed JSON line each. */
export const MANIFEST_FILE = 'MANIFEST.jsonl';
/** Writer lock (O_EXCL, holds {pid, host}); present only while a write is in progress. */
export const LOCK_FILE = '.writer.lock';
const CHECKPOINT_FILE = /^checkpoint-[0-9]{20}-[0-9TZ-]+\.json$/;
const HEX64 = /^[0-9a-f]{64}$/;
const KEY_ID = /^[0-9a-f]{16}$/;

export interface CheckpointBody {
  head_seq: number;
  head_hash: string;
  count: number;
  ts: string;
  key_id: string;
}
export interface Checkpoint extends CheckpointBody {
  signature: string;
}

export function checkpointSigningMessage(b: CheckpointBody): Buffer {
  const body = { v: 1, t: 'checkpoint', head_seq: b.head_seq, head_hash: b.head_hash, count: b.count, ts: b.ts, key_id: b.key_id };
  return Buffer.concat([CHECKPOINT_SIG_DOMAIN, Buffer.from(sha256Hex(canonicalBytes(body)), 'hex')]);
}

export function signCheckpoint(signer: AuditSigner, b: Omit<CheckpointBody, 'key_id'>): Checkpoint {
  const body: CheckpointBody = { ...b, key_id: signer.keyId };
  return { ...body, signature: signer.sign(checkpointSigningMessage(body)) };
}

export function verifyCheckpointSignature(keys: PublicKeySet, c: Checkpoint): boolean {
  return verifySignature(keys, c.key_id, checkpointSigningMessage(c), c.signature);
}

/** One manifest line: which checkpoint file was written, its sha256, and the head it records, chained by `prev`. */
export interface ManifestEntryBody {
  n: number;
  prev: string;
  file: string;
  file_sha256: string;
  head_seq: number;
  head_hash: string;
  count: number;
  ts: string;
  key_id: string;
}
export interface ManifestEntry extends ManifestEntryBody {
  signature: string;
}

export function manifestEntryHash(e: ManifestEntryBody): string {
  const body = {
    v: 1,
    t: 'manifest_entry',
    n: e.n,
    prev: e.prev,
    file: e.file,
    file_sha256: e.file_sha256,
    head_seq: e.head_seq,
    head_hash: e.head_hash,
    count: e.count,
    ts: e.ts,
    key_id: e.key_id,
  };
  return sha256Hex(canonicalBytes(body));
}

const manifestSigningMessage = (e: ManifestEntryBody) => Buffer.concat([MANIFEST_SIG_DOMAIN, Buffer.from(manifestEntryHash(e), 'hex')]);

export class CheckpointDirError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointDirError';
  }
}

/** The writer refused to sign: the chain no longer extends the previous checkpoint (rollback or rewrite). */
export class CheckpointContinuityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointContinuityError';
  }
}

/** The manifest is missing, malformed, badly signed or broken; the writer will not extend it (fail closed). */
export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestError';
  }
}

/** The manifest ends in a partial line (interrupted append, or a truncation). Recovery: docs/audit-chain.md. */
export class ManifestPartialLineError extends ManifestError {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestPartialLineError';
  }
}

/** Operator recovery for a partial trailing manifest line (logged with the error, and in docs/audit-chain.md). */
export const PARTIAL_LINE_RECOVERY =
  'stop the server; compare MANIFEST.jsonl with the off-box copy: every complete local line must equal the off-box line with the same number and the partial tail must be no longer than the next off-box line; only then truncate the partial tail (keep a copy as evidence) and restart; otherwise treat it as tampering';

/** Another writer holds the checkpoint directory's lock; nothing was signed. */
export class CheckpointLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointLockError';
  }
}

/** Refusals that mean the chain or the checkpoint directory may have been tampered with (health: audit_tamper_suspected). */
export const isTamperSuspected = (e: unknown): boolean => e instanceof CheckpointContinuityError || e instanceof ManifestError;

/**
 * A checkpoint or manifest line attests a head: a key may sign heads from from_seq - 1 (the head it takes over at, after
 * a rotation, or 0 for the first key) up to to_seq. Outside that range the signature proves nothing.
 */
export function headInKeyRange(range: KeyRange | undefined, headSeq: number): boolean {
  if (!range) return true;
  return headSeq >= range.from_seq - 1 && (range.to_seq === null || headSeq <= range.to_seq);
}

/** Checks on the checkpoint directory itself (exported for tests). */
export function assertCheckpointDirStat(st: { mode: number; uid: number; isDirectory(): boolean }, processUid: number | undefined): void {
  if (!st.isDirectory()) throw new CheckpointDirError('checkpoint path is not a directory');
  if ((st.mode & 0o022) !== 0) throw new CheckpointDirError('checkpoint directory is group- or world-writable; chmod 0750 or 0700');
  if (processUid !== undefined && st.uid !== processUid) throw new CheckpointDirError('checkpoint directory must be owned by the server user');
}

/**
 * The checkpoint directory must exist (or be creatable), be owned by this process's user, not be group- or
 * world-writable, and not be inside the database data directory.
 */
export function prepareCheckpointDir(dir: string, dbDataDir?: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o750 });
  const real = realpathSync(dir);
  assertCheckpointDirStat(statSync(real), process.getuid?.());
  if (dbDataDir) {
    let dataReal: string;
    try {
      dataReal = realpathSync(dbDataDir);
    } catch {
      dataReal = dbDataDir;
    }
    if (isInside(real, dataReal)) throw new CheckpointDirError('checkpoint directory must be outside the database volume');
  }
  return real;
}

function parseCheckpoint(raw: string): Checkpoint | null {
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    const ok =
      Number.isSafeInteger(j['head_seq']) &&
      Number.isSafeInteger(j['count']) &&
      typeof j['head_hash'] === 'string' && HEX64.test(j['head_hash']) &&
      typeof j['ts'] === 'string' &&
      typeof j['key_id'] === 'string' &&
      typeof j['signature'] === 'string';
    return ok ? (j as unknown as Checkpoint) : null;
  } catch {
    return null;
  }
}

function parseManifestLine(line: string): ManifestEntry | null {
  try {
    const j = JSON.parse(line) as Record<string, unknown>;
    const nat = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
    const ok =
      nat(j['n']) && (j['n'] as number) >= 1 &&
      typeof j['prev'] === 'string' && HEX64.test(j['prev']) &&
      typeof j['file'] === 'string' && CHECKPOINT_FILE.test(j['file']) &&
      typeof j['file_sha256'] === 'string' && HEX64.test(j['file_sha256']) &&
      nat(j['head_seq']) && nat(j['count']) &&
      typeof j['head_hash'] === 'string' && HEX64.test(j['head_hash']) &&
      typeof j['ts'] === 'string' &&
      typeof j['key_id'] === 'string' && KEY_ID.test(j['key_id']) &&
      typeof j['signature'] === 'string';
    return ok ? (j as unknown as ManifestEntry) : null;
  } catch {
    return null;
  }
}

export interface ManifestRead {
  /** False when there is no manifest file. */
  exists: boolean;
  /** Complete (newline-terminated) lines, raw. */
  raw: string[];
  /** Parsed complete lines; null for a line that does not parse. */
  lines: (ManifestEntry | null)[];
  /** True when the file ends without a newline: the last append was interrupted (or the file was cut). */
  partial: boolean;
}

/** Read the manifest. The writer appends each line with its newline in one write, so a missing final newline is a partial line. */
export function readManifest(dir: string): ManifestRead {
  const path = join(dir, MANIFEST_FILE);
  if (!existsSync(path)) return { exists: false, raw: [], lines: [], partial: false };
  const text = readFileSync(path, 'utf8');
  const raw = text.split('\n');
  const tail = raw.pop() ?? '';
  return { exists: true, raw, lines: raw.map(parseManifestLine), partial: tail !== '' };
}

const checkpointFiles = (dir: string) => readdirSync(dir).filter((n) => CHECKPOINT_FILE.test(n)).sort();
const fileSha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

/**
 * The last manifest entry, trusted only after the whole manifest checks out (N1): every line parses, is numbered in
 * order, links to the line before, and is validly signed by this writer's own key; the file ends in a newline; and the
 * last line's checkpoint file exists with the listed sha256. Anything else is a ManifestError and nothing is signed.
 */
function lastManifestEntry(dir: string, signer: AuditSigner): ManifestEntry | null {
  const m = readManifest(dir);
  if (!m.exists) {
    if (checkpointFiles(dir).length > 0) throw new ManifestError(`checkpoint files exist but ${MANIFEST_FILE} is missing`);
    return null;
  }
  if (m.partial) throw new ManifestPartialLineError(`${MANIFEST_FILE} ends in a partial line (line ${m.raw.length + 1}); refusing to extend it`);
  const own = publicKeySet([signer.publicKey]);
  let prev: ManifestEntry | null = null;
  for (const [i, e] of m.lines.entries()) {
    if (!e) throw new ManifestError(`${MANIFEST_FILE} line ${i + 1} is malformed`);
    if (e.n !== i + 1 || e.prev !== (prev ? manifestEntryHash(prev) : GENESIS_HASH)) throw new ManifestError(`${MANIFEST_FILE} line ${i + 1} breaks the chain`);
    if (!verifySignature(own, e.key_id, manifestSigningMessage(e), e.signature)) {
      throw new ManifestError(`${MANIFEST_FILE} line ${i + 1} is not validly signed by this server's key`);
    }
    prev = e;
  }
  if (prev) {
    const path = join(dir, prev.file);
    if (!existsSync(path)) throw new ManifestError(`checkpoint file listed on ${MANIFEST_FILE} line ${prev.n} is missing`);
    if (fileSha256(path) !== prev.file_sha256) throw new ManifestError(`checkpoint file listed on ${MANIFEST_FILE} line ${prev.n} does not match its sha256`);
  }
  return prev;
}

/** Lock paths held by this process (so a lock with our own pid that we do not hold is known to be stale). */
const heldLocks = new Set<string>();

/** A lock is stale only if it names this host and a pid that is not running (or is ours but not held by us). */
function lockIsStale(path: string): boolean {
  if (heldLocks.has(path)) return false;
  let j: { pid?: unknown; host?: unknown };
  try {
    j = JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown; host?: unknown };
  } catch {
    return false; // unreadable or empty: an operator decides
  }
  if (j.host !== hostname() || !Number.isSafeInteger(j.pid) || (j.pid as number) <= 0) return false;
  if (j.pid === process.pid) return true; // an earlier incarnation with the same pid (pid 1 in a restarted container)
  try {
    process.kill(j.pid as number, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Take the directory's writer lock with O_EXCL (N7). Returns the release function. */
function acquireLock(dir: string): () => void {
  const path = join(dir, LOCK_FILE);
  for (let attempt = 0; ; attempt++) {
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o640);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (attempt === 0 && lockIsStale(path)) {
        try {
          unlinkSync(path);
        } catch {
          // someone else removed it
        }
        continue;
      }
      throw new CheckpointLockError(`another checkpoint writer holds ${LOCK_FILE}; refusing to write (remove it only if no writer is running)`);
    }
    heldLocks.add(path);
    try {
      writeSync(fd, `${JSON.stringify({ pid: process.pid, host: hostname(), ts: new Date().toISOString() })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return () => {
      heldLocks.delete(path);
      try {
        unlinkSync(path);
      } catch {
        // already gone
      }
    };
  }
}

function fsyncDir(dir: string): void {
  try {
    const dfd = openSync(dir, 'r');
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    // Directory fsync is not supported everywhere; the link is still atomic.
  }
}

/**
 * Write a signed checkpoint of the current head (AC6.1a) to `dir` and record it in the manifest.
 *
 * Continuity (C1): the previous checkpoint is the manifest's last entry. In one REPEATABLE READ snapshot the writer
 * reads the head, the count and the row at the previous head_seq, and refuses (CheckpointContinuityError, nothing
 * signed) unless the chain still extends the previous checkpoint: the row exists with the same entry_hash and
 * neither head nor count went down. So a writer never launders a rolled-back or rewritten chain with a fresh
 * signature.
 *
 * File: temp file, fsync, hard-link to the final name (never overwrites), unlink temp, fsync the directory. The temp
 * file is removed on every error path. Then the manifest line is appended and fsynced.
 */
export async function writeCheckpoint(pool: Pool, signer: AuditSigner, dir: string, now: () => Date = () => new Date()): Promise<Checkpoint> {
  return (await writeCheckpointEntry(pool, signer, dir, now)).checkpoint;
}

export interface CheckpointWrite {
  checkpoint: Checkpoint;
  entry: ManifestEntry;
  /** manifestEntryHash(entry): what the next line's `prev` will be; logged as the external anchor (N2). */
  manifestLineHash: string;
}

/** writeCheckpoint, also returning the manifest line written. Holds the directory's writer lock throughout. */
export async function writeCheckpointEntry(pool: Pool, signer: AuditSigner, dir: string, now: () => Date = () => new Date()): Promise<CheckpointWrite> {
  const release = acquireLock(dir);
  try {
    return await writeLocked(pool, signer, dir, now);
  } finally {
    release();
  }
}

async function writeLocked(pool: Pool, signer: AuditSigner, dir: string, now: () => Date): Promise<CheckpointWrite> {
  const prev = lastManifestEntry(dir, signer);
  const client = await pool.connect();
  let head_seq = 0;
  let head_hash = GENESIS_HASH;
  let count: number;
  let atPrev: string | undefined;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const h = await client.query<{ seq: string; entry_hash: string }>('SELECT seq, entry_hash FROM mantle.audit ORDER BY seq DESC LIMIT 1');
    const c = await client.query<{ n: string }>('SELECT count(*) AS n FROM mantle.audit');
    if (prev && prev.head_seq > 0) {
      const p = await client.query<{ entry_hash: string }>('SELECT entry_hash FROM mantle.audit WHERE seq = $1', [prev.head_seq]);
      atPrev = p.rows[0]?.entry_hash;
    }
    await client.query('COMMIT');
    if (h.rows[0]) {
      head_seq = toSafeInt(h.rows[0].seq, 'head seq');
      head_hash = h.rows[0].entry_hash;
    }
    count = toSafeInt(c.rows[0]?.n ?? '0', 'count');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
  if (prev) {
    if (head_seq < prev.head_seq || count < prev.count) {
      throw new CheckpointContinuityError(`audit head ${head_seq} (count ${count}) is below the previous checkpoint ${prev.head_seq} (count ${prev.count}); refusing to sign`);
    }
    if (prev.head_seq > 0 && atPrev !== prev.head_hash) {
      throw new CheckpointContinuityError(`audit entry at seq ${prev.head_seq} is ${atPrev === undefined ? 'missing' : 'not the one'} the previous checkpoint signed; refusing to sign`);
    }
  }

  const cp = signCheckpoint(signer, { head_seq, head_hash, count, ts: now().toISOString() });
  const name = `checkpoint-${String(head_seq).padStart(20, '0')}-${cp.ts.replace(/[:.]/g, '')}.json`;
  const bytes = Buffer.from(`${JSON.stringify(cp)}\n`, 'utf8');
  const tmp = join(dir, `.tmp-${randomBytes(8).toString('hex')}`);
  const fd = openSync(tmp, 'wx', 0o640);
  try {
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(tmp, join(dir, name));
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // already gone
    }
  }
  fsyncDir(dir);

  const body: ManifestEntryBody = {
    n: (prev?.n ?? 0) + 1,
    prev: prev ? manifestEntryHash(prev) : GENESIS_HASH,
    file: name,
    file_sha256: createHash('sha256').update(bytes).digest('hex'),
    head_seq,
    head_hash,
    count,
    ts: cp.ts,
    key_id: signer.keyId,
  };
  const entry: ManifestEntry = { ...body, signature: signer.sign(manifestSigningMessage(body)) };
  const mfd = openSync(join(dir, MANIFEST_FILE), 'a', 0o640);
  try {
    writeSync(mfd, `${JSON.stringify(entry)}\n`);
    fsyncSync(mfd);
  } finally {
    closeSync(mfd);
  }
  fsyncDir(dir);
  return { checkpoint: cp, entry, manifestLineHash: manifestEntryHash(entry) };
}

export interface DirFinding {
  kind: 'invalid_checkpoint' | 'manifest_invalid' | 'manifest_mismatch' | 'manifest_rollback' | 'key_out_of_range';
  detail: string;
}

export interface CheckpointDirRead {
  /** Every validly signed checkpoint file (within its key's range, when ranges are given). */
  checkpoints: Checkpoint[];
  /** Manifest line number n of each checkpoint whose file is listed and matches: the order they were written in. */
  order: Map<Checkpoint, number>;
  /** Checkpoint by file name. */
  byFile: Map<string, Checkpoint>;
  findings: DirFinding[];
}

/**
 * Read and check the whole checkpoint directory against the key set: every checkpoint file's signature, every
 * manifest line (parse, numbering, prev link, signature), and manifest vs files (each listed file present with the
 * listed sha256, no unlisted checkpoint files). Deleting or replacing checkpoint files shows up here; deleting
 * them together with the manifest's tail does not (ship the directory off the host: docs/audit-chain.md).
 */
export function readCheckpointDir(dir: string, keys: PublicKeySet, keyRanges?: ReadonlyMap<string, KeyRange>): CheckpointDirRead {
  const findings: DirFinding[] = [];
  const checkpoints: Checkpoint[] = [];
  const order = new Map<Checkpoint, number>();
  const byFile = new Map<string, Checkpoint>();
  const files = checkpointFiles(dir);
  for (const f of files) {
    const cp = parseCheckpoint(readFileSync(join(dir, f), 'utf8'));
    if (!cp || !verifyCheckpointSignature(keys, cp)) findings.push({ kind: 'invalid_checkpoint', detail: `checkpoint file ${f} is unparseable or badly signed` });
    else if (!headInKeyRange(keyRanges?.get(cp.key_id), cp.head_seq)) {
      findings.push({ kind: 'key_out_of_range', detail: `checkpoint file ${f} at head_seq ${cp.head_seq} is signed by key_id ${cp.key_id} outside its range` });
    } else {
      checkpoints.push(cp);
      byFile.set(f, cp);
    }
  }
  const m = readManifest(dir);
  if (!m.exists) {
    if (files.length > 0) findings.push({ kind: 'manifest_mismatch', detail: `checkpoint files present but ${MANIFEST_FILE} is missing` });
    return { checkpoints, order, byFile, findings };
  }
  if (m.partial) {
    findings.push({ kind: 'manifest_invalid', detail: `manifest ends in a partial line ${m.raw.length + 1} (interrupted append or truncation; compare with the off-box copy)` });
  }
  const listed = new Set<string>();
  let prev: ManifestEntry | null = null;
  for (const [i, e] of m.lines.entries()) {
    const line = i + 1;
    if (!e) {
      findings.push({ kind: 'manifest_invalid', detail: `manifest line ${line} is unparseable` });
      prev = null;
      continue;
    }
    if (e.n !== line) findings.push({ kind: 'manifest_invalid', detail: `manifest line ${line} has n=${e.n}` });
    if (i === 0 ? e.prev !== GENESIS_HASH : prev !== null && e.prev !== manifestEntryHash(prev)) {
      findings.push({ kind: 'manifest_invalid', detail: `manifest line ${line} does not link to the line before it` });
    }
    if (!verifySignature(keys, e.key_id, manifestSigningMessage(e), e.signature)) {
      findings.push({ kind: 'manifest_invalid', detail: `manifest line ${line} is badly signed or signed by an unknown key` });
    } else if (!headInKeyRange(keyRanges?.get(e.key_id), e.head_seq)) {
      findings.push({ kind: 'key_out_of_range', detail: `manifest line ${line} at head_seq ${e.head_seq} is signed by key_id ${e.key_id} outside its range` });
    }
    if (listed.has(e.file)) findings.push({ kind: 'manifest_invalid', detail: `manifest line ${line} lists ${e.file} again` });
    listed.add(e.file);
    const path = join(dir, e.file);
    if (!existsSync(path)) findings.push({ kind: 'manifest_mismatch', detail: `checkpoint file ${e.file} (manifest line ${line}) is missing` });
    else if (fileSha256(path) !== e.file_sha256) findings.push({ kind: 'manifest_mismatch', detail: `checkpoint file ${e.file} does not match its manifest sha256` });
    else {
      const cp = byFile.get(e.file);
      if (cp && !order.has(cp)) order.set(cp, e.n);
    }
    prev = e;
  }
  for (const f of files) if (!listed.has(f)) findings.push({ kind: 'manifest_mismatch', detail: `checkpoint file ${f} is not in the manifest` });
  return { checkpoints, order, byFile, findings };
}

/**
 * N3: compare the local checkpoint directory with an off-box copy. The off-box manifest's complete lines must be an
 * exact prefix of the local manifest (a local manifest that is shorter, or differs on any off-box line, was rolled
 * back or rewritten: `manifest_rollback`), and every checkpoint file present in both must be byte-identical.
 */
export function compareOffbox(localDir: string, offboxDir: string): DirFinding[] {
  const findings: DirFinding[] = [];
  const off = readManifest(offboxDir);
  if (!off.exists) return [{ kind: 'manifest_mismatch', detail: `off-box copy has no ${MANIFEST_FILE}` }];
  const local = readManifest(localDir);
  if (local.raw.length < off.raw.length) {
    findings.push({ kind: 'manifest_rollback', detail: `local manifest has ${local.raw.length} complete lines; the off-box copy has ${off.raw.length}` });
  }
  const n = Math.min(local.raw.length, off.raw.length);
  for (let i = 0; i < n; i++) {
    if (local.raw[i] !== off.raw[i]) {
      findings.push({ kind: 'manifest_rollback', detail: `local manifest line ${i + 1} differs from the off-box copy` });
      break;
    }
  }
  for (const f of checkpointFiles(offboxDir)) {
    const lp = join(localDir, f);
    if (existsSync(lp) && fileSha256(lp) !== fileSha256(join(offboxDir, f))) findings.push({ kind: 'manifest_mismatch', detail: `checkpoint file ${f} differs from the off-box copy` });
  }
  return findings;
}

export interface CheckpointRead {
  latest: Checkpoint | null;
  /** Files that failed to parse or verify: their presence is itself a finding. */
  invalid: string[];
}

/** The validly signed checkpoint with the highest head_seq (latest ts on ties). */
export function latestCheckpoint(cps: readonly Checkpoint[]): Checkpoint | null {
  let latest: Checkpoint | null = null;
  for (const cp of cps) {
    if (!latest || cp.head_seq > latest.head_seq || (cp.head_seq === latest.head_seq && cp.ts > latest.ts)) latest = cp;
  }
  return latest;
}

/** Convenience for tests and tools: the latest valid checkpoint and the invalid files. */
export function readLatestCheckpoint(dir: string, keys: PublicKeySet): CheckpointRead {
  const r = readCheckpointDir(dir, keys);
  return {
    latest: latestCheckpoint(r.checkpoints),
    invalid: r.findings.filter((f) => f.kind === 'invalid_checkpoint').map((f) => f.detail),
  };
}
