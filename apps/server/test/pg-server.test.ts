import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { POSTGRES_IMAGE, sweepStaleTestContainers, TEST_CONTAINER_LABEL } from './helpers/pg-server.js';

const dockerUsable = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'ignore', timeout: 15_000 }).status === 0;
const exists = (id: string) => execFileSync('docker', ['ps', '-aq', '--no-trunc', '--filter', `id=${id}`], { encoding: 'utf8' }).trim() !== '';

describe.skipIf(!dockerUsable)('test PostgreSQL containers (L7)', () => {
  it('RED-PROOF: sweeps stale labelled containers and keeps fresh ones', () => {
    const run = (startedMs: number) =>
      execFileSync('docker', ['run', '-d', '--rm', '--label', TEST_CONTAINER_LABEL, '--label', `mantle-test.started=${startedMs}`,
        '--entrypoint', 'sleep', POSTGRES_IMAGE, '120'], { encoding: 'utf8' }).trim();
    const stale = run(Date.now() - 3 * 60 * 60 * 1000);
    const fresh = run(Date.now());
    try {
      sweepStaleTestContainers();
      expect(exists(stale)).toBe(false);
      expect(exists(fresh)).toBe(true);
    } finally {
      spawnSync('docker', ['rm', '-f', stale, fresh], { stdio: 'ignore' });
    }
  });

  it.skipIf(inject('mantlePg')?.kind !== 'docker')('RED-PROOF: the run\'s own PostgreSQL container carries the label', () => {
    const port = inject('mantlePg')?.port;
    const ids = execFileSync('docker', ['ps', '-q', '--filter', `label=${TEST_CONTAINER_LABEL}`], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    const ports = ids.map((id) => execFileSync('docker', ['port', id, '5432/tcp'], { encoding: 'utf8' }));
    expect(ports.some((p) => p.includes(`:${port}`))).toBe(true);
  });
});
