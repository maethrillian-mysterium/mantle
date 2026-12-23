/**
 * Starts a throwaway PostgreSQL 16 for integration tests. Strategies, in order (or forced with MANTLE_TEST_PG):
 *   url    MANTLE_TEST_DATABASE_URL: an existing server's superuser URL (you manage it).
 *   docker postgres:16-alpine pinned by digest, tmpfs data dir, bound to 127.0.0.1 on a random port.
 *   local  initdb + postgres from MANTLE_PG_BIN (default /usr/lib/postgresql/16/bin) in a temp dir;
 *          as root it runs as the `postgres` OS user, because postgres refuses to run as root.
 * If none works the run FAILS. Only outside CI, with MANTLE_ALLOW_SKIP_DB=1, are integration tests skipped
 * (with a loud warning). The superuser password is random per run and passed via environment, never argv.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chownSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

export const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93';

/** Every test container carries this label, plus mantle-test.started=<epoch ms>, so stale ones can be swept. */
export const TEST_CONTAINER_LABEL = 'mantle-test=1';
const STARTED_LABEL = 'mantle-test.started';
/** A labelled container older than this is left over from a crashed or killed run (runs take seconds). */
export const STALE_CONTAINER_MS = 2 * 60 * 60 * 1000;

/**
 * Remove labelled test containers started more than `maxAgeMs` ago (or with no readable start time). Fresh ones are
 * kept, so a concurrent run on the same daemon is not disturbed. Returns the ids removed.
 */
export function sweepStaleTestContainers(maxAgeMs = STALE_CONTAINER_MS, now = Date.now()): string[] {
  const r = spawnSync('docker', ['ps', '-a', '--no-trunc', '--filter', `label=${TEST_CONTAINER_LABEL}`, '--format', `{{.ID}} {{.Label "${STARTED_LABEL}"}}`], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (r.status !== 0) return [];
  const stale = r.stdout
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter(([id]) => !!id && /^[0-9a-f]{12,64}$/.test(id))
    .filter(([, started]) => {
      const t = Number(started);
      return !Number.isFinite(t) || t <= 0 || now - t > maxAgeMs;
    })
    .map(([id]) => id as string);
  if (stale.length > 0) spawnSync('docker', ['rm', '-f', ...stale], { stdio: 'ignore', timeout: 60_000 });
  return stale;
}

export interface PgServer {
  kind: 'url' | 'docker' | 'local';
  host: string;
  port: number;
  user: string;
  password: string;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.unref();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => (a && typeof a === 'object' ? res(a.port) : rej(new Error('no port'))));
    });
  });
}

async function waitReady(host: string, port: number, user: string, password: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    const c = new pg.Client({ host, port, user, password, database: 'postgres', connectionTimeoutMillis: 2000 });
    try {
      await c.connect();
      await c.query('SELECT 1');
      await c.end();
      return;
    } catch (e) {
      last = e;
      await c.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw new Error(`postgres did not become ready: ${last instanceof Error ? last.message : String(last)}`);
}

function dockerUsable(): boolean {
  return spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'ignore', timeout: 15_000 }).status === 0;
}

async function startDocker(): Promise<PgServer> {
  const password = randomBytes(18).toString('hex');
  const name = `mantle-test-pg-${randomBytes(4).toString('hex')}`;
  // -e NAME without a value: docker copies it from its own environment, so the password is not in argv.
  execFileSync(
    'docker',
    ['run', '-d', '--rm', '--name', name, '--label', TEST_CONTAINER_LABEL, '--label', `${STARTED_LABEL}=${Date.now()}`,
      '-e', 'POSTGRES_PASSWORD', '--tmpfs', '/var/lib/postgresql/data',
      '-p', '127.0.0.1::5432', POSTGRES_IMAGE],
    { env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: ['ignore', 'ignore', 'inherit'], timeout: 300_000 },
  );
  const stop = async () => void spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
  try {
    const out = execFileSync('docker', ['port', name, '5432/tcp'], { encoding: 'utf8' }).trim().split('\n')[0] ?? '';
    const port = Number(out.slice(out.lastIndexOf(':') + 1));
    await waitReady('127.0.0.1', port, 'postgres', password);
    return { kind: 'docker', host: '127.0.0.1', port, user: 'postgres', password, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

async function startLocal(): Promise<PgServer> {
  const bin = process.env['MANTLE_PG_BIN'] ?? '/usr/lib/postgresql/16/bin';
  if (!existsSync(join(bin, 'initdb'))) throw new Error(`no initdb in ${bin}`);
  const password = randomBytes(18).toString('hex');
  const base = mkdtempSync(join(tmpdir(), 'mantle-pg-'));
  const data = join(base, 'data');
  const pwfile = join(base, 'pw');
  writeFileSync(pwfile, password, { mode: 0o600 });
  let ids: { uid: number; gid: number } | undefined;
  if (process.getuid?.() === 0) {
    const uid = Number(execFileSync('id', ['-u', 'postgres'], { encoding: 'utf8' }).trim());
    const gid = Number(execFileSync('id', ['-g', 'postgres'], { encoding: 'utf8' }).trim());
    ids = { uid, gid };
    chownSync(base, uid, gid);
    chownSync(pwfile, uid, gid);
  }
  execFileSync(join(bin, 'initdb'), ['-D', data, '-U', 'postgres', '--pwfile', pwfile, '--auth=scram-sha-256', '-E', 'UTF8', '--no-sync'], {
    stdio: ['ignore', 'ignore', 'inherit'],
    ...(ids ?? {}),
  });
  rmSync(pwfile);
  const port = await freePort();
  const child: ChildProcess = spawn(
    join(bin, 'postgres'),
    ['-D', data, '-p', String(port), '-c', 'listen_addresses=127.0.0.1', '-k', base, '-c', 'fsync=off'],
    { stdio: ['ignore', 'ignore', 'pipe'], ...(ids ?? {}) },
  );
  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => void (stderr = (stderr + d.toString()).slice(-4000)));
  const stop = async () => {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGINT');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    }
    rmSync(base, { recursive: true, force: true });
  };
  try {
    await waitReady('127.0.0.1', port, 'postgres', password, 30_000);
  } catch (e) {
    await stop();
    throw new Error(`${e instanceof Error ? e.message : String(e)}\n${stderr}`, { cause: e });
  }
  return { kind: 'local', host: '127.0.0.1', port, user: 'postgres', password, stop };
}

function fromUrl(url: string): PgServer {
  const u = new URL(url);
  return {
    kind: 'url',
    host: u.hostname,
    port: Number(u.port || 5432),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    stop: async () => undefined,
  };
}

export async function startTestPostgres(): Promise<PgServer> {
  const forced = process.env['MANTLE_TEST_PG'];
  const url = process.env['MANTLE_TEST_DATABASE_URL'];
  const errors: string[] = [];
  const tryOne = async (kind: string, f: () => Promise<PgServer>) => {
    try {
      return await f();
    } catch (e) {
      errors.push(`${kind}: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
  };
  if (forced === 'url' || (!forced && url)) {
    if (!url) throw new Error('MANTLE_TEST_PG=url needs MANTLE_TEST_DATABASE_URL');
    const s = fromUrl(url);
    await waitReady(s.host, s.port, s.user, s.password, 10_000);
    return s;
  }
  if (forced === 'docker' || !forced) {
    if (dockerUsable()) {
      const swept = sweepStaleTestContainers();
      if (swept.length > 0) console.warn(`[mantle tests] removed ${swept.length} stale test PostgreSQL container(s)`);
      const s = await tryOne('docker', startDocker);
      if (s) return s;
    } else errors.push('docker: daemon not reachable');
  }
  if (forced === 'local' || !forced) {
    const s = await tryOne('local', startLocal);
    if (s) return s;
  }
  throw new Error(`could not start PostgreSQL for integration tests:\n  ${errors.join('\n  ')}`);
}
