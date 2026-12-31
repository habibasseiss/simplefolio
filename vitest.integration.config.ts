import { resolve } from "path";
import { defineConfig } from "vitest/config";

/**
 * Integration test config — no mocks, a private D1 copy of the owner's data.
 * Run with: SIMPLEFOLIO_OWNER_D1_PERSIST=<dir> npm run test:integration
 * Never part of synthetic CI: it asserts figures from the owner's own data.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.integration.test.ts"],
    globals: true,
    alias: {
      "@": resolve(__dirname, "./src"),
    },
    // Binds the repositories to the private D1 copy; no mocks, no jest-dom.
    setupFiles: ["./tests/d1/owner-setup.ts"],
    testTimeout: 30000,
  },
});
