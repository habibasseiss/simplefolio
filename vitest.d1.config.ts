import { resolve } from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
    },
  },
  test: {
    name: "d1",
    environment: "node",
    globals: true,
    include: ["tests/d1/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
