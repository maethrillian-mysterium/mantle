import type { ClientBase } from 'pg';

export const OWNER_ROLE = 'mantle_owner';
export const APP_ROLE = 'mantle_app';

export interface BootstrapOptions {
  database: string;
  /** Read from secret references by the caller; never literals in code, config or a command line. */
  ownerPassword: string;
  appPassword: string;
}

const ident = (c: ClientBase, s: string) => c.escapeIdentifier(s);

/**
 * One-time cluster setup, run by a database superuser (an operator step, or the test harness):
 *  - mantle_owner: owns the database and schema and runs migrations; not a superuser, cannot create roles or DBs.
 *  - mantle_app: the role the server runs as; owns nothing, not a member of any role, no BYPASSRLS.
 * Idempotent (passwords are reset); creates the database if it does not exist.
 */
export async function bootstrapCluster(su: ClientBase, o: BootstrapOptions): Promise<void> {
  await bootstrapRoles(su, o);
  await bootstrapDatabase(su, o.database);
}

export async function bootstrapRoles(su: ClientBase, o: Omit<BootstrapOptions, 'database'>): Promise<void> {
  const flags = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS';
  for (const [role, pw, inherit] of [
    [OWNER_ROLE, o.ownerPassword, 'INHERIT'],
    [APP_ROLE, o.appPassword, 'NOINHERIT'],
  ] as const) {
    const exists = (await su.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount === 1;
    await su.query(`${exists ? 'ALTER' : 'CREATE'} ROLE ${ident(su, role)} ${flags} ${inherit} PASSWORD ${su.escapeLiteral(pw)}`);
  }
  const member = await su.query(
    `SELECT 1 FROM pg_auth_members m JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1`,
    [APP_ROLE],
  );
  if ((member.rowCount ?? 0) > 0) throw new Error(`${APP_ROLE} must not be a member of any role`);
}

/**
 * Create the database owned by mantle_owner (if missing): UTF8, C collation and ctype, from template0 (so neither
 * the cluster's locale nor anything added to template1 leaks in, and text ordering is byte-stable).
 * Only mantle_app and the owner may connect.
 */
export async function bootstrapDatabase(su: ClientBase, database: string): Promise<void> {
  const db = await su.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
  if (db.rowCount === 0) {
    await su.query(
      `CREATE DATABASE ${ident(su, database)} OWNER ${ident(su, OWNER_ROLE)} ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`,
    );
  }
  await su.query(`REVOKE ALL ON DATABASE ${ident(su, database)} FROM PUBLIC`);
  await su.query(`GRANT CONNECT ON DATABASE ${ident(su, database)} TO ${ident(su, APP_ROLE)}`);
}
