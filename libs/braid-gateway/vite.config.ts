import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/libs/braid-gateway',
  resolve: {
    // Test-only: contracts.spec.ts runs the real interpreter. The package itself imports none of these.
    alias: {
      '@braidlabs/sdui/interpret': resolve(
        import.meta.dirname,
        '../sdui/src/interpret.ts',
      ),
      '@braidlabs/contract': resolve(
        import.meta.dirname,
        '../contract/src/index.ts',
      ),
      '@braidlabs/skew': resolve(import.meta.dirname, '../skew/src/index.ts'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.{test,spec}.{js,ts}'],
    reporters: ['default'],
  },
});
