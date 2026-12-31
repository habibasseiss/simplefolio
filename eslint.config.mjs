import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import boundaries from "eslint-plugin-boundaries";

const SOURCE = ["src/**/*.{ts,tsx}"];
const TESTS = ["src/**/__tests__/**", "src/**/*.test.{ts,tsx}"];

/** The architecture table in AGENTS.md: each layer and what it may import. */
const UI_IMPORTS = [
  "services",
  "actions",
  "data",
  "integrations",
  "domain",
  "lib",
  "components",
  "hooks",
  "app",
];
const LAYERS = {
  domain: ["domain"],
  lib: ["domain", "lib"],
  proxy: ["domain", "lib"],
  data: ["domain", "lib", "data"],
  integrations: ["domain", "lib", "integrations"],
  services: ["data", "integrations", "domain", "lib", "services"],
  actions: ["services", "data", "domain", "lib", "actions"],
  app: UI_IMPORTS,
  components: UI_IMPORTS,
  hooks: UI_IMPORTS,
};

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // eslint-config-next already registers the @typescript-eslint plugin and
    // parser; registering them again fails in flat config.
    name: "simplefolio/type-aware",
    files: SOURCE,
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/no-unnecessary-condition": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": [
        "error",
        { checksVoidReturn: { attributes: false } },
      ],
    },
  },
  {
    name: "simplefolio/boundaries",
    files: SOURCE,
    ignores: TESTS,
    plugins: { boundaries },
    settings: {
      "import/resolver": { typescript: { project: "./tsconfig.json" } },
      "boundaries/include": SOURCE,
      // The proxy is a single file, not a folder, so it has a file category.
      "boundaries/files": [{ pattern: "src/proxy.ts", category: "proxy" }],
      "boundaries/elements": Object.keys(LAYERS)
        .filter((type) => type !== "proxy")
        .map((type) => ({ type, pattern: `src/${type}` })),
    },
    rules: {
      "boundaries/no-unknown-files": "error",
      "boundaries/dependencies": [
        "error",
        {
          default: "disallow",
          policies: Object.entries(LAYERS).map(([from, to]) => ({
            from:
              from === "proxy"
                ? { file: { categories: from } }
                : { element: { type: from } },
            allow: { to: { element: { type: to } } },
          })),
        },
      ],
    },
  },
  {
    name: "simplefolio/drizzle-only-in-data",
    files: SOURCE,
    ignores: ["src/data/**", ...TESTS],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["drizzle-orm", "drizzle-orm/*"],
              message: "Only src/data may use Drizzle.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "ImportExpression[source.value=/^drizzle-orm(\\/|$)/]",
          message: "Only src/data may use Drizzle.",
        },
      ],
    },
  },
  {
    name: "simplefolio/size",
    files: SOURCE,
    ignores: ["src/components/ui/**", "**/*.test.*"],
    rules: {
      complexity: ["error", { max: 12 }],
      "max-depth": ["error", 3],
      "max-lines-per-function": [
        "error",
        { max: 80, skipBlankLines: true, skipComments: true },
      ],
      "max-lines": [
        "error",
        { max: 350, skipBlankLines: true, skipComments: true },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    ".open-next/**",
    "**/.wrangler/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "cloudflare-env.d.ts",
  ]),
]);

export default eslintConfig;
