import { defineConfig } from 'vitest/config';

// Opt-in live Jira tests: `npm run test:jira`.
export default defineConfig({
  test: {
    include: ['test/integration/**/*.int.test.js'],
    environment: 'node',
    testTimeout: 120000,
  },
});
