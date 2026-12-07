import { defineConfig } from 'vitest/config';

// Opt-in live reviewer tests (spawn `claude -p`, cost tokens): `npm run test:reviewer`.
export default defineConfig({
  test: {
    include: ['test/reviewer/**/*.live.test.js'],
    environment: 'node',
    testTimeout: 180000,
  },
});
