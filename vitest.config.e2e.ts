import { defineConfig } from 'vitest/config';

// Integration tests: real HTTP stack + a throwaway embedded PostgreSQL (never Neon).
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/**/*.e2e-spec.ts'],
    globalSetup: ['./test/global-setup.ts'],
    fileParallelism: false, // one shared database
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
