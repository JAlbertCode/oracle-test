import { defineConfig } from 'vitest/config';

// Only this example's tests; Thoth's own suite lives in .thoth/.
export default defineConfig({ test: { include: ['contract/test/**/*.test.ts'] } });
