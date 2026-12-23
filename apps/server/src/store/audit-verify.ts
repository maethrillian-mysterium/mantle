import type { Pool } from 'pg';
import { type KeyRange, type PublicKeySet, verifySignature } from '../crypto/audit-key.js';
import { AUDIT_COLUMNS, type AuditRow, type DbAuditRow, entryHash, entrySigningMessage, fromDb, GENESIS_HASH } from './audit.js';
import { type Checkpoint, compareOffbox, latestCheckpoint, readCheckpointDir } from './checkpoint.js';

export type FindingKind =
  | 'seq_gap' // a row is missing (deleted) or out of order
  | 'prev_hash_mismatch' // the link to the previous row is broken (deleted, reordered or inserted row)
  | 'hash_mismatch' // the row's content no longer matches its entry_hash (modified)
  | 'unknown_key' // signed with a key_id not in the public key set
  | 'key_out_of_range' // signed by a known key outside that key's from_seq..to_seq validity range
  | 'bad_signature' // signature does not verify (hash recomputed without the key)
  | 'no_checkpoint' // no valid checkpoint to compare against
  | 'invalid_checkpoint' // a checkpoint file is unparseable or its signature fails
  | 'truncated' // fewer rows than a checkpoint records
  | 'checkpoint_mismatch' // the row at a checkpoint's head_seq is missing or not the one the checkpoint signed
  | 'checkpoint_regression' // a later checkpoint records a lower head_seq or count than an earlier one
  | 'manifest_invalid' // a manifest line is unparseable, out of order, unlinked or badly signed
  | 'manifest_mismatch' // manifest and checkpoint files disagree (missing, replaced or unlisted file)
  | 'manifest_rollback'; // the local manifest is not an extension of the off-box copy (rolled back or rewritten)

export interface Finding {
  kind: FindingKind;
  seq?: number;
  detail: string;
}

export interface VerifyResult {
  ok: boolean;
  count: number;
  head: { seq: number; hash: string };
  /** The validly signed checkpoint with the highest head_seq (every one is checked). */
  checkpoint: Checkpoint | null;
  checkpointsChecked: number;
  findings: Finding[];
}

export interface ChainVerifierOptions {
  /** Validity ranges by key_id (from a key-set file). A key without a range is unrestricted. */
  keyRanges?: ReadonlyMap<string, KeyRange>;
  maxFindings?: number;
  /** Manifest line number of each checkpoint: the order they were written in, used instead of ts where known. */
  order?: ReadonlyMap<Checkpoint, number>;
}

/**
 * Incremental chain verifier: feed rows in ascending seq order, then finish(). Every checkpoint given is checked
 * (not only the latest): the row at each head_seq must exist with entry_hash = head_hash, the chain must reach each
 * checkpoint's head_seq and count, and in ts order no checkpoint may record a lower head_seq or count than an
 * earlier one.
 */
export class ChainVerifier {
  private expectSeq = 1;
  private prevHash = GENESIS_HASH;
  private count = 0;
  private headSeq = 0;
  private readonly checkpoints: readonly Checkpoint[];
  /** Checkpoints by head_seq, so each is matched while streaming. */
  private readonly bySeq = new Map<number, Checkpoint[]>();
  private readonly seen = new Set<Checkpoint>();
  private readonly keyRanges: ReadonlyMap<string, KeyRange> | undefined;
  private readonly order: ReadonlyMap<Checkpoint, number>;
  private readonly maxFindings: number;
  readonly findings: Finding[] = [];

  constructor(
    private readonly keys: PublicKeySet,
    checkpoints: readonly Checkpoint[] = [],
    opts: ChainVerifierOptions = {},
  ) {
    this.checkpoints = checkpoints;
    this.keyRanges = opts.keyRanges;
    this.order = opts.order ?? new Map();
    this.maxFindings = opts.maxFindings ?? 1000;
    for (const cp of checkpoints) {
      if (cp.head_seq > 0) this.bySeq.set(cp.head_seq, [...(this.bySeq.get(cp.head_seq) ?? []), cp]);
    }
  }

  add(f: Finding): void {
    if (this.findings.length < this.maxFindings) this.findings.push(f);
  }

  push(r: AuditRow): void {
    this.count++;
    if (r.seq !== this.expectSeq) this.add({ kind: 'seq_gap', seq: r.seq, detail: `expected seq ${this.expectSeq}, found ${r.seq}` });
    if (r.prev_hash !== this.prevHash) this.add({ kind: 'prev_hash_mismatch', seq: r.seq, detail: 'prev_hash does not match the previous entry' });
    if (entryHash(r) !== r.entry_hash) this.add({ kind: 'hash_mismatch', seq: r.seq, detail: 'content does not match entry_hash' });
    if (!this.keys.has(r.key_id)) this.add({ kind: 'unknown_key', seq: r.seq, detail: `key_id ${r.key_id} is not in the public key set` });
    else {
      if (!verifySignature(this.keys, r.key_id, entrySigningMessage(r.entry_hash), r.signature)) {
        this.add({ kind: 'bad_signature', seq: r.seq, detail: 'signature does not verify' });
      }
      const range = this.keyRanges?.get(r.key_id);
      if (range && (r.seq < range.from_seq || (range.to_seq !== null && r.seq > range.to_seq))) {
        this.add({ kind: 'key_out_of_range', seq: r.seq, detail: `key_id ${r.key_id} is valid for seq ${range.from_seq}..${range.to_seq ?? ''}` });
      }
    }
    for (const cp of this.bySeq.get(r.seq) ?? []) {
      this.seen.add(cp);
      if (cp.head_hash !== r.entry_hash) {
        this.add({ kind: 'checkpoint_mismatch', seq: r.seq, detail: `entry at seq ${r.seq} differs from the checkpoint signed at ${cp.ts}` });
      }
    }
    // Continue from the stored values so one bad row is reported once, not as a cascade.
    this.expectSeq = r.seq + 1;
    this.prevHash = r.entry_hash;
    this.headSeq = r.seq;
  }

  finish(): VerifyResult {
    for (const cp of this.checkpoints) {
      if (this.count < cp.count || this.headSeq < cp.head_seq) {
        this.add({ kind: 'truncated', seq: cp.head_seq, detail: `checkpoint at ${cp.ts} records ${cp.count} entries up to seq ${cp.head_seq}; found ${this.count} up to seq ${this.headSeq}` });
      } else if (cp.head_seq > 0 && !this.seen.has(cp)) {
        this.add({ kind: 'checkpoint_mismatch', seq: cp.head_seq, detail: `no entry at seq ${cp.head_seq}, which the checkpoint at ${cp.ts} signed` });
      }
    }
    // Write order: manifest line number where both checkpoints are listed (immune to clock steps), else ts.
    const regression = (a: Checkpoint, b: Checkpoint, by: string) => {
      if (b.head_seq < a.head_seq || b.count < a.count) {
        this.add({ kind: 'checkpoint_regression', seq: b.head_seq, detail: `checkpoint at ${b.ts} (seq ${b.head_seq}, count ${b.count}) is below the earlier one (by ${by}) at ${a.ts} (seq ${a.head_seq}, count ${a.count})` });
      }
    };
    const order = this.order;
    const byLine = this.checkpoints.filter((c) => order.has(c)).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    for (let i = 1; i < byLine.length; i++) regression(byLine[i - 1] as Checkpoint, byLine[i] as Checkpoint, 'manifest line');
    const byTime = [...this.checkpoints].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.head_seq - b.head_seq || a.count - b.count));
    for (let i = 1; i < byTime.length; i++) {
      const a = byTime[i - 1] as Checkpoint;
      const b = byTime[i] as Checkpoint;
      if (!(order.has(a) && order.has(b))) regression(a, b, 'ts');
    }
    return {
      ok: this.findings.length === 0,
      count: this.count,
      head: { seq: this.headSeq, hash: this.prevHash },
      checkpoint: latestCheckpoint(this.checkpoints),
      checkpointsChecked: this.checkpoints.length,
      findings: this.findings,
    };
  }
}

export function verifyRows(rows: Iterable<AuditRow>, keys: PublicKeySet, checkpoints: readonly Checkpoint[] = [], opts: ChainVerifierOptions = {}): VerifyResult {
  const v = new ChainVerifier(keys, checkpoints, opts);
  for (const r of rows) v.push(r);
  return v.finish();
}

export interface VerifyOptions {
  /** Directory of signed checkpoints and their manifest. When given, a missing checkpoint is a finding (fail closed). */
  checkpointDir?: string;
  /**
   * Off-box copy of the checkpoint directory (N3): its manifest must be a prefix of the local one, and its checkpoints
   * are checked against the chain too, so a local rollback of directory and rows shows up.
   */
  offboxDir?: string;
  keyRanges?: ReadonlyMap<string, KeyRange>;
  batchSize?: number;
}

/** Verify the stored chain end to end, reading in seq order in keyset-paginated batches inside one snapshot. */
export async function verifyAuditLog(pool: Pool, keys: PublicKeySet, opts: VerifyOptions = {}): Promise<VerifyResult> {
  let checkpoints: Checkpoint[] = [];
  let order = new Map<Checkpoint, number>();
  const pre: Finding[] = [];
  if (opts.offboxDir !== undefined && opts.checkpointDir === undefined) throw new Error('offboxDir needs checkpointDir');
  if (opts.checkpointDir !== undefined) {
    const read = readCheckpointDir(opts.checkpointDir, keys, opts.keyRanges);
    checkpoints = read.checkpoints;
    order = read.order;
    pre.push(...read.findings);
    if (opts.offboxDir !== undefined) {
      const off = readCheckpointDir(opts.offboxDir, keys, opts.keyRanges);
      pre.push(...off.findings.map((f) => ({ ...f, detail: `off-box: ${f.detail}` })));
      pre.push(...compareOffbox(opts.checkpointDir, opts.offboxDir));
      // Off-box checkpoints the local directory no longer has (or has differently) are checked against the chain too.
      for (const [file, cp] of off.byFile) {
        if (read.byFile.get(file)?.signature === cp.signature) continue;
        checkpoints.push(cp);
      }
    }
    if (checkpoints.length === 0) pre.push({ kind: 'no_checkpoint', detail: 'no validly signed checkpoint found' });
  }
  const v = new ChainVerifier(keys, checkpoints, { order, ...(opts.keyRanges ? { keyRanges: opts.keyRanges } : {}) });
  for (const p of pre) v.add(p);
  const batch = opts.batchSize ?? 1000;
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // Read by physical seq order with no WHERE on content, so reordering cannot be hidden by the query itself.
    let after = -1;
    for (;;) {
      const res = await client.query<DbAuditRow>(`SELECT ${AUDIT_COLUMNS} FROM mantle.audit WHERE seq > $1 ORDER BY seq LIMIT $2`, [after, batch]);
      for (const r of res.rows) v.push(fromDb(r));
      const last = res.rows.at(-1);
      if (!last || res.rows.length < batch) break;
      after = Number(last.seq);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
  return v.finish();
}
