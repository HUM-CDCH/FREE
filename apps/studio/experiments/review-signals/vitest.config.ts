import { defineConfig } from 'vitest/config'

// Only the review-signal harness: pnpm exec vitest run --config experiments/review-signals/vitest.config.ts
export default defineConfig({ test: { include: ['experiments/review-signals/*.harness.tsx'], root: '.' } })
