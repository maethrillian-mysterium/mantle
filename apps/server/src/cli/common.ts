import pg from 'pg';
import { readSecretRef } from '../crypto/secret-ref.js';

export class UsageError extends Error {}

/** Connection pool from MANTLE_DATABASE_URL_REF (a file: reference). The URL never appears on a command line. */
export function poolFromEnv(env: NodeJS.ProcessEnv): pg.Pool {
  const ref = env['MANTLE_DATABASE_URL_REF']?.trim();
  if (!ref) throw new UsageError('MANTLE_DATABASE_URL_REF must be set (file:/path to a file holding the connection string)');
  const forbiddenDirs = env['MANTLE_DB_DATA_DIR']?.trim() ? [env['MANTLE_DB_DATA_DIR'].trim()] : [];
  return new pg.Pool({ connectionString: readSecretRef(ref, { forbiddenDirs }).toString('utf8').trim(), max: 2 });
}
