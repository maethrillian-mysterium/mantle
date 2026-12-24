import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// n8n-workflow is not an OSI-licensed package; the node may import its TYPES only (erased at build), never values.
// The check transpiles the source the way the build does and inspects the emitted JavaScript, so it is independent of
// formatting (multi-line `import type`) and also catches `import('n8n-workflow')` and `require('n8n-workflow')`.
const emit = (src: string): string =>
  ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: false },
  }).outputText;

const mentionsN8n = (js: string): boolean => /['"`]n8n-workflow['"`]/.test(js);

describe('n8n-workflow boundary', () => {
  it('the node emits no runtime reference to n8n-workflow', () => {
    const src = readFileSync(join(__dirname, '../nodes/MantleApproval/MantleApproval.node.ts'), 'utf8');
    expect(mentionsN8n(emit(src))).toBe(false);
  });
  it('the check accepts multi-line type-only imports', () => {
    const src = "import type {\n  INodeType,\n  INodeTypeDescription,\n} from 'n8n-workflow';\nexport const x = 1;\n";
    expect(mentionsN8n(emit(src))).toBe(false);
  });
  it.each([
    "import { NodeConnectionTypes } from 'n8n-workflow';\nexport const x = NodeConnectionTypes;\n",
    "export const load = () => import('n8n-workflow');\n",
    "export const m = require('n8n-workflow');\n",
  ])('the check catches a runtime reference: %s', (src) => {
    expect(mentionsN8n(emit(src))).toBe(true);
  });
  it('n8n-workflow is a peer dependency only', async () => {
    const pkg = (await import('../package.json')).default as unknown as Record<string, Record<string, string> | undefined>;
    expect(pkg.peerDependencies?.['n8n-workflow']).toBeDefined();
    expect(pkg.dependencies?.['n8n-workflow']).toBeUndefined();
    expect(pkg.devDependencies?.['n8n-workflow']).toBeUndefined();
  });
});
