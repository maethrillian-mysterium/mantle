import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ClientBase } from 'pg';
import { sha256Hex } from './canonical.js';

/** apps/server/migrations, from both src/store and dist/store. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));
const MIGRATION_LOCK_KEY = '30787019629282669';

export interface Migration {
  version: string;
  name: string;
  sql: string;
  sha256: string;
}

export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((f) => {
      const sql = readFileSync(`${dir}/${f}`, 'utf8');
      return { version: f.slice(0, 4), name: f, sql, sha256: sha256Hex(sql) };
    });
}

/**
 * Apply pending migrations in order, each in its own transaction, under an advisory lock. Must run as the owner
 * role, never the app role. Refuses if an already-applied migration's file changed (checksum), so history is fixed.
 */
export async function migrate(client: ClientBase, dir = MIGRATIONS_DIR): Promise<string[]> {
  const applied: string[] = [];
  await client.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS public.mantle_schema_migrations (
         version text PRIMARY KEY, name text NOT NULL, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    await client.query('REVOKE ALL ON public.mantle_schema_migrations FROM PUBLIC');
    const done = new Map(
      (await client.query<{ version: string; sha256: string }>('SELECT version, sha256 FROM public.mantle_schema_migrations')).rows.map((r) => [r.version, r.sha256]),
    );
    for (const m of loadMigrations(dir)) {
      const prior = done.get(m.version);
      if (prior !== undefined) {
        if (prior !== m.sha256) throw new Error(`migration ${m.name} was changed after it was applied; add a new migration instead`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO public.mantle_schema_migrations (version, name, sha256) VALUES ($1, $2, $3)', [m.version, m.name, m.sha256]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      }
      applied.push(m.name);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_LOCK_KEY]);
  }
  return applied;
}
