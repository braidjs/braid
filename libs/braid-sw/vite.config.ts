import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/libs/braid-sw',
  resolve: {
    alias: [
      {
        find: '@braidlabs/gateway',
        replacement: resolve(
          import.meta.dirname,
          '../braid-gateway/src/index.ts',
        ),
      },
      {
        find: '@braidlabs/skew',
        replacement: resolve(import.meta.dirname, '../skew/src/index.ts'),
      },
      // test-only: contracts.spec.ts runs the real interpreter; the package imports neither
      {
        find: '@braidlabs/sdui/interpret',
        replacement: resolve(import.meta.dirname, '../sdui/src/interpret.ts'),
      },
      {
        find: '@braidlabs/contract',
        replacement: resolve(import.meta.dirname, '../contract/src/index.ts'),
      },
      {
        find: '@braidlabs/data',
        replacement: resolve(import.meta.dirname, '../data/src/index.ts'),
      },
    ],
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.{test,spec}.{js,ts}'],
    reporters: ['default'],
  },
});
