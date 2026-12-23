import pg from 'pg';
import { type AuditSigner, loadAuditSigner } from '../crypto/audit-key.js';
import { readSecretRef } from '../crypto/secret-ref.js';
import type { Config } from '../config.js';
import { prepareCheckpointDir } from './checkpoint.js';
import { type CheckpointScheduler, type SchedulerLogger, startCheckpointScheduler } from '../workers/checkpoint-writer.js';

export interface Store {
  pool: pg.Pool;
  signer: AuditSigner;
  checkpoints: CheckpointScheduler;
  /** Final checkpoint, then close the pool. Idempotent. */
  close(): Promise<void>;
}

/** The store refused to start (wrong database encoding). */
export class StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreError';
  }
}

/**
 * Canonical JSON and hashes are over UTF-8 text, so the database must store text as UTF8 (bootstrapDatabase creates it
 * that way). An existing database in another encoding (SQL_ASCII stores bytes unchecked) is refused.
 */
export async function assertUtf8Database(pool: pg.Pool): Promise<void> {
  const r = await pool.query<{ server_encoding: string }>('SHOW server_encoding');
  const enc = r.rows[0]?.server_encoding;
  if (enc !== 'UTF8') throw new StoreError(`database encoding is ${enc ?? 'unknown'}; Mantle requires a UTF8 database (see docs/audit-chain.md)`);
}

/** Load the signing key by reference, refusing locations inside the database volume (AC6.3). */
export function loadSigner(config: Config): AuditSigner {
  return loadAuditSigner(config.auditKeyRef, { forbiddenDirs: config.dbDataDir ? [config.dbDataDir] : [] });
}

/**
 * Open the store: app-role pool from a referenced connection string, checkpoint scheduler started. Failures are
 * logged at error level through `logger` (the app's structured logger).
 */
export async function openStore(config: Config, signer: AuditSigner, logger: SchedulerLogger): Promise<Store> {
  if (!config.databaseUrlRef || !config.checkpointDir || !config.dbDataDir) throw new Error('store not configured');
  const onError = (e: unknown) => logger.error({ err: e instanceof Error ? { name: e.name, message: e.message } : { message: String(e) } }, 'store error');
  const forbiddenDirs = config.dbDataDir ? [config.dbDataDir] : [];
  const connectionString = readSecretRef(config.databaseUrlRef, { forbiddenDirs }).toString('utf8').trim();
  const dir = prepareCheckpointDir(config.checkpointDir, config.dbDataDir);
  const pool = new pg.Pool({ connectionString, max: 10 });
  pool.on('error', onError);
  let checkpoints: CheckpointScheduler;
  try {
    await assertUtf8Database(pool);
    checkpoints = await startCheckpointScheduler(pool, signer, dir, { logger });
  } catch (e) {
    await pool.end();
    throw e;
  }
  let closing: Promise<void> | undefined;
  return {
    pool,
    signer,
    checkpoints,
    close() {
      closing ??= checkpoints
        .stop()
        .then(() => undefined, () => undefined) // already logged by the scheduler
        .finally(() => pool.end());
      return closing;
    },
  };
}
