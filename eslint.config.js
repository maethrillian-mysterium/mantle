import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export const EE_RESTRICTION = {
  patterns: [
    {
      group: ['ee', 'ee/**', '**/ee', '**/ee/**', '@mantle/ee', '@mantle/ee-*', '@mantle/ee/**'],
      message: 'Community code (AGPL) must not import from ee/ (constitution VIII.1).',
    },
  ],
};

// Module specifiers that reach ee/ by path or by package name (esquery regex; '/' is escaped).
const EE_SPEC = String.raw`/(^|\/)ee(\/|$)|^(@mantle\/ee|mantle-ee)/`;
const eeSelectors = () => [
  { selector: `ImportExpression[source.value=${EE_SPEC}]`, message: 'Dynamic import of ee/ is forbidden outside ee/ (constitution VIII.1).' },
  { selector: `ImportExpression > TemplateLiteral[quasis.0.value.raw=${EE_SPEC}]`, message: 'Dynamic import of ee/ is forbidden outside ee/ (constitution VIII.1).' },
  { selector: `CallExpression[callee.name='require'][arguments.0.value=${EE_SPEC}]`, message: 'require() of ee/ is forbidden outside ee/ (constitution VIII.1).' },
  { selector: `CallExpression[callee.name='require'] > TemplateLiteral[quasis.0.value.raw=${EE_SPEC}]`, message: 'require() of ee/ is forbidden outside ee/ (constitution VIII.1).' },
  { selector: `CallExpression[callee.type='CallExpression'][callee.callee.name='createRequire'][arguments.0.value=${EE_SPEC}]`, message: 'createRequire()(ee/...) is forbidden outside ee/ (constitution VIII.1).' },
  { selector: `CallExpression[callee.name='createRequire'][arguments.0.value=${EE_SPEC}]`, message: 'createRequire(ee/...) is forbidden outside ee/ (constitution VIII.1).' },
  { selector: `TSExternalModuleReference[expression.value=${EE_SPEC}]`, message: 'import = require() of ee/ is forbidden outside ee/ (constitution VIII.1).' },
];

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', '**/coverage/**', '**/generated/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ['apps/inbox/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // Everything outside ee/: apps, packages, test-fixtures and root configs alike.
    files: ['**/*.{ts,tsx,mts,cts,js,mjs,cjs}'],
    ignores: ['ee/**'],
    rules: {
      'no-restricted-imports': ['error', EE_RESTRICTION],
      'no-restricted-syntax': ['error', ...eeSelectors()],
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
);
