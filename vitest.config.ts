import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@agentorg/protocol': resolve(__dirname, 'packages/protocol/src/index.ts'),
      '@agentorg/store': resolve(__dirname, 'packages/store/src/index.ts'),
      '@agentorg/gateway': resolve(__dirname, 'packages/gateway/src/index.ts'),
      '@agentorg/sandbox': resolve(__dirname, 'packages/sandbox/src/index.ts'),
      '@agentorg/core': resolve(__dirname, 'packages/core/src/index.ts'),
      '@agentorg/adapters': resolve(__dirname, 'packages/adapters/src/index.ts'),
      '@agentorg/server': resolve(__dirname, 'packages/server/src/index.ts'),
    },
  },
  test: {
    include: ['packages/**/test/**/*.test.ts'],
    testTimeout: 60000,
  },
});
