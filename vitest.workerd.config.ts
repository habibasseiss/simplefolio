import { resolve } from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
    },
  },
  test: {
    name: "workerd",
    environment: "node",
    globals: true,
    include: ["tests/workerd/**/*.test.ts"],
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
