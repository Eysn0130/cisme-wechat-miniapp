import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup/database-target.ts', 'tests/setup/api-evidence.ts'],
    // Avoid starving real loopback sockets during concurrent transforms on
    // developer machines. Keep CI scheduling and all test deadlines intact.
    ...(!process.env.CI && availableParallelism() > 4 ? { maxWorkers: 3 } : {})
  }
});
