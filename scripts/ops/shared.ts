/** Paths, safe errors and CLI helpers shared by the operator scripts. */
import { chmodSync, writeFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../..",
);

/** The application's tables (parents before children). */
export const APP_TABLES = [
  "users",
  "accounts",
  "symbols",
  "transactions",
  "price_history",
  "fx_rate_history",
] as const;

/** An error whose message is safe to print. */
export class OpsError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2 = 1,
  ) {
    super(message);
    this.name = "OpsError";
  }
}

/** Database errors can quote row values, so only their name and code survive. */
export function describeError(error: unknown): string {
  if (error instanceof OpsError) return error.message;
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  const safe = (value: unknown) =>
    typeof value === "string" && /^[A-Za-z0-9_]{1,40}$/.test(value)
      ? value
      : undefined;
  return [safe(name) ?? "Error", safe(code)].filter(Boolean).join(" ");
}

export async function runCli(run: () => Promise<void>): Promise<number> {
  try {
    await run();
    return 0;
  } catch (error) {
    console.error(`Failed: ${describeError(error)}`);
    return error instanceof OpsError ? error.exitCode : 1;
  }
}

export function isMainModule(moduleUrl: string): boolean {
  const entry = process.argv[1];
  return Boolean(entry) && resolve(entry) === fileURLToPath(moduleUrl);
}

/** Object keys sorted recursively, so equal values serialize identically. */
export function canonicalizeJson<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item)) as unknown as T;
  }
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalizeJson((value as Record<string, unknown>)[key]);
    }
    return sorted as T;
  }
  if (Object.is(value, -0)) return 0 as T;
  return value;
}

export function writePrivateFile(path: string, data: unknown): void {
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Inside the checkout, only the git-ignored private folders are allowed. */
export function assertPrivateLocation(outDir: string): void {
  const inside = relative(REPO_ROOT, resolve(outDir));
  const top = inside.split(sep)[0];
  if (top !== ".." && !["private", "backups"].includes(top)) {
    throw new OpsError(
      "Inside the repository, export only under private/ or backups/.",
      2,
    );
  }
}
