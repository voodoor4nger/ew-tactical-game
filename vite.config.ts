import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Relative base so the production build can be served from any sub-path.
  base: './',
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
