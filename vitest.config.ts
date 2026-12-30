import react from "@vitejs/plugin-react";
import { resolve } from "path";
import { defineConfig } from "vitest/config";

const alias = { "@": resolve(__dirname, "./src") };

/** Only component tests pay for a browser environment; logic runs in Node. */
export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: "logic",
          environment: "node",
          globals: true,
          include: ["src/**/*.test.ts"],
          exclude: ["src/**/*.integration.test.ts"],
        },
      },
      {
        plugins: [react()],
        resolve: { alias },
        test: {
          name: "components",
          environment: "jsdom",
          globals: true,
          include: ["src/**/*.test.tsx"],
          setupFiles: ["./vitest.setup.ts"],
        },
      },
      {
        resolve: { alias },
        test: {
          name: "parity",
          environment: "node",
          globals: true,
          include: ["tests/parity/**/*.test.ts"],
        },
      },
      {
        resolve: { alias },
        test: {
          name: "ops",
          environment: "node",
          globals: true,
          include: ["tests/ops/**/*.test.ts"],
          testTimeout: 90_000,
          hookTimeout: 90_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: "smoke",
          environment: "node",
          globals: true,
          include: ["tests/smoke/**/*.test.ts"],
        },
      },
      {
        resolve: { alias },
        test: {
          name: "tesouro",
          environment: "node",
          globals: true,
          include: ["tests/tesouro/**/*.test.ts"],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
