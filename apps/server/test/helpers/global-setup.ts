import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { bootstrapRoles } from '../../src/store/bootstrap.js';
import { startTestPostgres, type PgServer } from './pg-server.js';

export interface ProvidedPg {
  kind: PgServer['kind'];
  host: string;
  port: number;
  superUser: string;
  superPassword: string;
  ownerPassword: string;
  appPassword: string;
}

declare module 'vitest' {
  export interface ProvidedContext {
    mantlePg: ProvidedPg | null;
  }
}

const truthy = (v: string | undefined) => !!v && v !== '0' && v.toLowerCase() !== 'false';

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  let server: PgServer;
  try {
    server = await startTestPostgres();
  } catch (e) {
    if (!truthy(process.env['CI']) && process.env['MANTLE_ALLOW_SKIP_DB'] === '1') {
      const bar = '!'.repeat(100);
      console.warn(`\n${bar}\n!! MANTLE_ALLOW_SKIP_DB=1: DATABASE INTEGRATION TESTS ARE SKIPPED. Audit/store controls are UNTESTED.\n!! ${String(e)}\n${bar}\n`);
      project.provide('mantlePg', null);
      return async () => undefined;
    }
    throw e; // CI, or no explicit opt-in: fail, never skip silently.
  }
  const ownerPassword = randomBytes(18).toString('hex');
  const appPassword = randomBytes(18).toString('hex');
  const su = new pg.Client({ host: server.host, port: server.port, user: server.user, password: server.password, database: 'postgres' });
  await su.connect();
  try {
    await bootstrapRoles(su, { ownerPassword, appPassword });
  } finally {
    await su.end();
  }
  console.log(`[mantle tests] PostgreSQL via ${server.kind} on ${server.host}:${server.port}`);
  project.provide('mantlePg', {
    kind: server.kind,
    host: server.host,
    port: server.port,
    superUser: server.user,
    superPassword: server.password,
    ownerPassword,
    appPassword,
  });
  return () => server.stop();
}
