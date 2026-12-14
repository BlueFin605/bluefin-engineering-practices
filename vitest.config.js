import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['**/*.test.js'],
    exclude: ['node_modules/**', '**/*.int.test.js', '**/*.live.test.js'],
    environment: 'node',
    setupFiles: ['./vitest.setup.js'],
    // Hook runs set CLAUDE_PROJECT_DIR; tests anchor to their own temp dirs.
    env: { CLAUDE_PROJECT_DIR: '', BEP_TEST: '1' },
  },
});
