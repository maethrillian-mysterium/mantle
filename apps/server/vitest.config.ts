import { defineConfig } from 'vitest/config';

// Integration tests need a real PostgreSQL: test/helpers/global-setup.ts starts one (docker or local binaries,
// see test/helpers/pg-server.ts) and fails the run if it cannot.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/helpers/global-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
