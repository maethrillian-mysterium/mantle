import { defineConfig } from 'vitest/config';

// Repo-level tests (lint-boundary fixtures etc.)
export default defineConfig({
  test: { include: ['test-fixtures/**/*.test.ts'] },
});
