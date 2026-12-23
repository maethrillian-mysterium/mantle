import type { Pool } from 'pg';
import type { AuditSigner } from '../crypto/audit-key.js';
import { type Checkpoint, isTamperSuspected, ManifestPartialLineError, PARTIAL_LINE_RECOVERY, writeCheckpointEntry } from '../store/checkpoint.js';

export const CHECKPOINT_INTERVAL_MS = 60 * 60 * 1000;
/** Consecutive failed writes after which /healthz reports degraded. */
export const CHECKPOINT_MAX_FAILURES = 3;

export type CheckpointHealth = { status: 'ok' } | { status: 'degraded'; reason: 'audit_checkpoint_stale' | 'audit_tamper_suspected' };

/** The subset of the Fastify/pino logger the scheduler uses. */
export interface SchedulerLogger {
  error(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
}

export interface CheckpointScheduler {
  /** Stop the timer and write a final checkpoint (call on shutdown). */
  stop(): Promise<Checkpoint>;
  /**
   * Readiness of the audit controls (not liveness). Degraded at once, until restart, with `audit_tamper_suspected`
   * when the writer refused to sign because the chain or the manifest does not check out; degraded with
   * `audit_checkpoint_stale` when the first write failed (until a write succeeds), after CHECKPOINT_MAX_FAILURES
   * consecutive failures, or when the last success is older than twice the interval. Carries no path or error text
   * (it backs an unauthenticated endpoint).
   */
  health(): CheckpointHealth;
}

export interface CheckpointSchedulerOptions {
  intervalMs?: number;
  /**
   * Structured logger (the app's pino logger). Each failed write is logged at error level; a tamper refusal with
   * event "audit_tamper_suspected". Each successful write logs the anchor line at info (N2):
   * {event: "audit_checkpoint", head_seq, head_hash, count, manifest_line_hash, key_id}.
   */
  logger?: SchedulerLogger;
  /** Called when a scheduled write fails, after logging; the scheduler keeps running. Gets no key material. */
  onError?: (e: unknown) => void;
  onWrite?: (c: Checkpoint) => void;
  /** Clock in ms (tests). */
  now?: () => number;
}

/**
 * AC6.1a: write a checkpoint now, every `intervalMs` (default hourly), and once more on stop(). Writes never overlap.
 * A failed first write does not stop startup (no crash loop): the scheduler starts degraded and still signs nothing
 * the writer refuses. Failures are logged and tracked for /healthz.
 */
export async function startCheckpointScheduler(pool: Pool, signer: AuditSigner, dir: string, opts: CheckpointSchedulerOptions = {}): Promise<CheckpointScheduler> {
  const intervalMs = opts.intervalMs ?? CHECKPOINT_INTERVAL_MS;
  const now = opts.now ?? Date.now;
  const log = opts.logger;
  let lastSuccess = now();
  let succeeded = false;
  let failures = 0;
  let tamper = false;
  let running: Promise<unknown> = Promise.resolve();
  const write = () => {
    const p = running.then(() => writeCheckpointEntry(pool, signer, dir)).then(
      (w) => {
        lastSuccess = now();
        succeeded = true;
        failures = 0;
        const c = w.checkpoint;
        log?.info(
          { event: 'audit_checkpoint', head_seq: c.head_seq, head_hash: c.head_hash, count: c.count, manifest_line_hash: w.manifestLineHash, key_id: c.key_id },
          'audit checkpoint written',
        );
        return c;
      },
      (e: unknown) => {
        failures++;
        const err = e instanceof Error ? { name: e.name, message: e.message } : { message: String(e) };
        if (isTamperSuspected(e)) {
          tamper = true;
          log?.error({ event: 'audit_tamper_suspected', err, consecutiveFailures: failures }, 'audit tamper suspected: checkpoint writer refused to sign');
          if (e instanceof ManifestPartialLineError) {
            log?.error({ event: 'audit_manifest_partial_line', recovery: PARTIAL_LINE_RECOVERY }, 'audit manifest ends in a partial line; operator recovery needed');
          }
        } else {
          log?.error({ event: 'audit_checkpoint_failed', err, consecutiveFailures: failures }, 'audit checkpoint write failed');
        }
        throw e;
      },
    );
    running = p.catch(() => undefined);
    return p;
  };
  // A failed first write is logged and reflected in health(); startup carries on (see docs/audit-chain.md, Health).
  await write().then(
    (c) => opts.onWrite?.(c),
    () => undefined,
  );
  const timer = setInterval(() => {
    write().then(
      (c) => opts.onWrite?.(c),
      (e: unknown) => opts.onError?.(e),
    );
  }, intervalMs);
  timer.unref();
  let stopped: Promise<Checkpoint> | undefined;
  return {
    stop() {
      if (!stopped) {
        clearInterval(timer);
        stopped = write().then((c) => (opts.onWrite?.(c), c));
      }
      return stopped;
    },
    health() {
      if (tamper) return { status: 'degraded', reason: 'audit_tamper_suspected' };
      return (!succeeded && failures > 0) || failures >= CHECKPOINT_MAX_FAILURES || now() - lastSuccess > 2 * intervalMs
        ? { status: 'degraded', reason: 'audit_checkpoint_stale' }
        : { status: 'ok' };
    },
  };
}
