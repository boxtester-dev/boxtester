import { defineConfig } from "vitest/config"

export default defineConfig({
  cacheDir: "../../node_modules/.vite-fixtures",
  test: { root: import.meta.dirname, include: ["*.check.ts"], testTimeout: 40_000 },
})
