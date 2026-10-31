import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@rag/shared': `${root}packages/shared/src/index.ts`,
      '@rag/database': `${root}packages/database/src/index.ts`,
      '@rag/security': `${root}packages/security/src/index.ts`
    }
  },
  test: {
    include: ['apps/**/*.test.ts', 'packages/**/*.test.ts'],
    setupFiles: ['packages/database/src/test-env.ts']
  }
});
