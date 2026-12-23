// pnpm --filter @mantle/server audit:query -- [--actor A] [--source S] [--action X] [--outcome O]
//   [--from ISO] [--to ISO] [--after-seq N] [--limit N]
// Prints matching audit entries as JSON lines (AC6.4). Connects with MANTLE_DATABASE_URL_REF.
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { type AuditQuery, AuditQueryError, queryAudit } from '../store/audit-query.js';
import { poolFromEnv, UsageError } from './common.js';

export function parseQueryArgs(argv: string[]): AuditQuery {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      actor: { type: 'string' },
      source: { type: 'string' },
      action: { type: 'string' },
      outcome: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      'after-seq': { type: 'string' },
      limit: { type: 'string' },
    },
  });
  const q: AuditQuery = {};
  for (const k of ['actor', 'source', 'action', 'outcome', 'from', 'to'] as const) {
    const v = values[k];
    if (v !== undefined) q[k] = v;
  }
  const int = (name: string, v: string | undefined) => {
    if (v === undefined) return undefined;
    if (!/^\d{1,15}$/.test(v)) throw new UsageError(`--${name} must be a non-negative integer`);
    return Number(v);
  };
  const afterSeq = int('after-seq', values['after-seq']);
  const limit = int('limit', values.limit);
  if (afterSeq !== undefined) q.afterSeq = afterSeq;
  if (limit !== undefined) q.limit = limit;
  return q;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2).filter((a) => a !== '--');
  let q: AuditQuery;
  try {
    q = parseQueryArgs(argv);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  let pool;
  try {
    pool = poolFromEnv(process.env);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  try {
    for (const row of await queryAudit(pool, q)) process.stdout.write(`${JSON.stringify(row)}\n`);
    return 0;
  } catch (e) {
    console.error(e instanceof AuditQueryError ? e.message : `audit:query failed: ${e instanceof Error ? e.message : String(e)}`);
    return e instanceof AuditQueryError ? 2 : 1;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
