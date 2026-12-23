import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// n8n-workflow is not an OSI-licensed package; the node may import its TYPES only (erased at build), never values.
describe('n8n-workflow boundary', () => {
  it('the node source has no runtime import of n8n-workflow', () => {
    const src = readFileSync(join(__dirname, '../nodes/MantleApproval/MantleApproval.node.ts'), 'utf8');
    const runtime = src.split('\n').filter((l) => /from ['"]n8n-workflow['"]/.test(l) && !/^\s*import type /.test(l));
    expect(runtime).toEqual([]);
  });
  it('n8n-workflow is a peer dependency only', async () => {
    const pkg = (await import('../package.json')).default as unknown as Record<string, Record<string, string> | undefined>;
    expect(pkg.peerDependencies?.['n8n-workflow']).toBeDefined();
    expect(pkg.dependencies?.['n8n-workflow']).toBeUndefined();
    expect(pkg.devDependencies?.['n8n-workflow']).toBeUndefined();
  });
});
