import { defineConfig } from 'vitest/config';

// Visibility only, not a substitute for the backend/renderer coverage gate.
// Keep its denominator and thresholds in vitest.config.ts unchanged.
export default defineConfig({
  test: {
    include: ['tests/unit/main/**/*.test.ts'],
    environment: 'node',
    globals: false,
    clearMocks: true,
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      include: ['src/main/**/*.ts'],
      reporter: ['text', 'html', 'lcov', 'json-summary'],
      reportsDirectory: 'coverage-main',
    },
  },
});
