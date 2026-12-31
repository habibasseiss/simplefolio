import { maybe } from "@/lib/optional";
import { AsyncLocalStorage } from "node:async_hooks";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import * as schema from "@/data/schema";
import { getCurrentUserId } from "@/data/user";

export type Database = DrizzleD1Database<typeof schema> & {
  $client: D1Database;
};

export type D1BindingResolver = () => D1Database;

export const DEFAULT_USER_NAME = "Default User";

let testBindingResolver: D1BindingResolver | null = null;
const scopedBinding = new AsyncLocalStorage<D1Database>();

/**
 * Uses `binding` for everything `run` does. For code outside an HTTP request,
 * such as the Cron Trigger, where OpenNext has no Cloudflare context.
 */
export function runWithD1<T>(binding: D1Database, run: () => T): T {
  return scopedBinding.run(binding, run);
}

/**
 * Returns a schema-aware Drizzle ORM client bound to the given D1 database.
 */
export function createDatabase(binding: D1Database): Database {
  return drizzle(binding, { schema });
}

/**
 * Registers a test-only D1 binding resolver so tests can inject an isolated Miniflare D1 database without
 * relying on a live Cloudflare Worker request context.
 */
export function setTestDbResolver(resolver: D1BindingResolver | null): void {
  if (
    resolver !== null &&
    process.env.NODE_ENV === "production" &&
    !process.env.VITEST
  ) {
    throw new Error(
      "Test database resolver cannot be configured in production.",
    );
  }
  testBindingResolver = resolver;
}

/**
 * Resolves the active D1 binding lazily per invocation.
 */
export function getD1Binding(): D1Database {
  if (testBindingResolver) {
    return testBindingResolver();
  }
  const scoped = scopedBinding.getStore();
  if (scoped) return scoped;
  const { env } = getCloudflareContext();
  const binding = maybe(env.DB);
  if (!binding) {
    throw new Error(
      'Cloudflare D1 binding "DB" is not configured in the current context.',
    );
  }
  return binding;
}

/**
 * Lazily creates a schema-aware Drizzle instance for the current Worker
 * invocation (or injected test binding). Never caches bindings globally.
 */
export function getDb(): Database {
  return createDatabase(getD1Binding());
}

/**
 * Seeds the single-user `default` row idempotently for fresh installations
 * only. Imported installations that already have a source user row are left
 * untouched so they retain their original user ID, name, and timestamp.
 *
 * Returns `true` if the `default` user was inserted, `false` if skipped.
 */
export async function seedDefaultUser(
  db: Database,
  now: Date = new Date(),
): Promise<boolean> {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new RangeError("seedDefaultUser requires a valid Date");
  }
  const userId = getCurrentUserId();
  const result = await db.$client
    .prepare(
      `INSERT INTO "users" ("id", "name", "created_at")
       SELECT ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM "users")`,
    )
    .bind(userId, DEFAULT_USER_NAME, now.getTime())
    .run();
  return (maybe(result.meta.changes) ?? 0) > 0;
}
