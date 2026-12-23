import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { APP_ROLE, bootstrapDatabase, OWNER_ROLE } from '../../src/store/bootstrap.js';
import { migrate } from '../../src/store/migrate.js';

export const pgInfo = inject('mantlePg');
/** For describe.skipIf: true only when the run explicitly opted in to skipping (never in CI). */
export const noDb = pgInfo === null;

export interface TestDb {
  name: string;
  /** Pool connected as the app role (what the server runs as). */
  app: pg.Pool;
  /** Pool connected as the owner/migration role. */
  owner: pg.Pool;
  /** Pool connected as the superuser (tests only, e.g. to simulate a host-level attacker). */
  su: pg.Pool;
  close(): Promise<void>;
}

/** A fresh, migrated database per test file (or per test), so files can run in parallel. */
export async function createTestDb(): Promise<TestDb> {
  if (!pgInfo) throw new Error('no test database');
  const name = `mantle_t_${randomBytes(5).toString('hex')}`;
  const base = { host: pgInfo.host, port: pgInfo.port };
  const admin = new pg.Client({ ...base, user: pgInfo.superUser, password: pgInfo.superPassword, database: 'postgres' });
  await admin.connect();
  try {
    await bootstrapDatabase(admin, name);
  } finally {
    await admin.end();
  }
  const owner = new pg.Pool({ ...base, user: OWNER_ROLE, password: pgInfo.ownerPassword, database: name, max: 4 });
  const c = await owner.connect();
  try {
    await migrate(c);
  } finally {
    c.release();
  }
  const app = new pg.Pool({ ...base, user: APP_ROLE, password: pgInfo.appPassword, database: name, max: 25 });
  const su = new pg.Pool({ ...base, user: pgInfo.superUser, password: pgInfo.superPassword, database: name, max: 2 });
  // DROP DATABASE ... WITH (FORCE) in close() terminates any connection still idling in a pool; that is expected and
  // must not surface as an unhandled 'error' event (which would also print the client, password included).
  for (const p of [app, owner, su]) p.on('error', () => undefined);
  return {
    name,
    app,
    owner,
    su,
    async close() {
      await Promise.all([app.end(), owner.end(), su.end()]);
      const a = new pg.Client({ ...base, user: pgInfo.superUser, password: pgInfo.superPassword, database: 'postgres' });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${a.escapeIdentifier(name)} WITH (FORCE)`);
      await a.end();
    },
  };
}

/** The app-role connection string, for code paths that take a URL. */
export function appUrl(db: TestDb): string {
  if (!pgInfo) throw new Error('no test database');
  return `postgres://${APP_ROLE}:${encodeURIComponent(pgInfo.appPassword)}@${pgInfo.host}:${pgInfo.port}/${db.name}`;
}
