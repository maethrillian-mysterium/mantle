import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';

const eslint = new ESLint({ cwd: process.cwd() });

async function lint(code: string, filePath: string, ruleId = 'no-restricted-imports') {
  const [res] = await eslint.lintText(code, { filePath });
  return res?.messages.filter((m) => m.ruleId === ruleId) ?? [];
}

describe('ee/ import boundary (constitution VIII.1)', () => {
  const imports = [
    "import { x } from '../../../ee/billing';",
    "import { x } from '../../ee/foo/bar';",
    "import { x } from 'ee/billing';",
    "import { x } from '@mantle/ee-reports';",
  ];
  for (const filePath of ['apps/server/src/sample.ts', 'packages/contract/src/sample.ts']) {
    for (const code of imports) {
      it(`RED-PROOF: ${filePath} importing ${code.slice(19)} is an error`, async () => {
        const m = await lint(code + '\nexport const y = x;\n', filePath);
        expect(m.length).toBeGreaterThan(0);
      });
    }
  }
  it('dynamic-free control: normal imports are allowed', async () => {
    const m = await lint("import { y } from './local.js';\nexport const z = y;\n", 'apps/server/src/sample.ts');
    expect(m).toHaveLength(0);
  });
  it('ee/ itself may import community code', async () => {
    const m = await lint("import { y } from '../packages/contract/src/index.js';\nexport const z = y;\n", 'ee/sample.ts');
    expect(m).toHaveLength(0);
  });
});

describe('ee/ boundary: dynamic import / require / createRequire (M7)', () => {
  const bad = [
    "const m = await import('../../ee/billing');",
    "const m = await import('ee/billing');",
    "const m = await import(`../ee/billing`);",
    "const m = await import('@mantle/ee-reports');",
    "const m = await import('mantle-ee');",
    "const m = require('../ee/x');",
    "const m = require('@mantle/ee');",
    "const m = require('mantle-ee-core');",
    "const m = createRequire(import.meta.url)('../ee/x');",
    "const r = createRequire('../ee/x');",
  ];
  const files = [
    'apps/server/src/sample.ts',
    'apps/server/src/sample.mjs',
    'apps/server/src/sample.cjs',
    'apps/inbox/src/sample.tsx',
    'packages/contract/src/sample.mts',
    'test-fixtures/sample.test.ts',
    'vitest.root.config.ts',
    'eslint.config.js',
  ];
  for (const f of files) {
    for (const code of bad) {
      it(`RED-PROOF: ${f}: ${code} is an error`, async () => {
        const m = await lint(code + '\n', f, 'no-restricted-syntax');
        expect(m.length).toBeGreaterThan(0);
      });
    }
  }
  it('static imports are also blocked in test-fixtures and root configs', async () => {
    for (const f of ['test-fixtures/x.ts', 'vitest.root.config.ts', 'eslint.config.js', 'apps/server/src/x.mjs']) {
      expect((await lint("import { x } from '../ee/a';\nexport const y = x;\n", f)).length).toBeGreaterThan(0);
    }
  });
  it('controls: lookalike names and non-ee dynamic imports are allowed', async () => {
    const ok = [
      "const m = await import('./feed.js');",
      "const m = await import('free/thing');",
      "const m = require('sleep');",
      "const m = await import('@mantle/contract');",
      "const m = createRequire(import.meta.url)('left-pad');",
    ];
    for (const code of ok) {
      expect(await lint(code + '\n', 'apps/server/src/sample.ts', 'no-restricted-syntax')).toHaveLength(0);
    }
  });
  it('ee/ itself may use dynamic import of ee paths', async () => {
    expect(await lint("const m = await import('./ee/x');\n", 'ee/sample.ts', 'no-restricted-syntax')).toHaveLength(0);
  });
});
