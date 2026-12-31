import { maybe } from "@/lib/optional";

/** Cloudflare D1 enforces a hard cap of 100 bound parameters per statement. */
export const D1_MAX_BOUND_PARAMETERS = 100;

export interface SqlStatementQuery {
  toSQL(): { sql: string; params: unknown[] };
}

export interface D1BatchClient {
  $client: D1Database;
}

/**
 * Splits `rows` into ordered slices whose bound parameters never exceed D1's
 * 100-parameter limit, accounting for `perRow` parameters per item plus any
 * `reserved` parameters in the surrounding statement (e.g. WHERE / SET slots).
 */
export function chunkForSql<T>(
  rows: readonly T[],
  perRow: number,
  reserved = 0,
): T[][] {
  if (!Number.isInteger(perRow) || perRow <= 0) {
    throw new RangeError(
      `chunkForSql requires a positive integer perRow width, got ${perRow}`,
    );
  }
  if (!Number.isInteger(reserved) || reserved < 0) {
    throw new RangeError(
      `chunkForSql requires a non-negative integer reserved slot count, got ${reserved}`,
    );
  }

  const available = D1_MAX_BOUND_PARAMETERS - reserved;
  if (available < perRow) {
    throw new RangeError(
      `chunkForSql cannot fit perRow=${perRow} with reserved=${reserved} within D1's ${D1_MAX_BOUND_PARAMETERS}-parameter limit`,
    );
  }

  if (rows.length === 0) return [];

  const maxRowsPerChunk = Math.floor(available / perRow);
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += maxRowsPerChunk) {
    chunks.push(rows.slice(i, i + maxRowsPerChunk));
  }
  return chunks;
}

/**
 * Compiles a Drizzle query into a bound `D1PreparedStatement` after verifying
 * that all generated bound parameters (including schema defaults) stay within
 * D1's 100-parameter ceiling.
 */
export function prepareD1Statement(
  client: D1Database,
  query: SqlStatementQuery,
): D1PreparedStatement {
  const { sql, params } = query.toSQL();
  if (params.length > D1_MAX_BOUND_PARAMETERS) {
    throw new RangeError(
      `D1 statement has ${params.length} bound parameters, exceeding D1's ${D1_MAX_BOUND_PARAMETERS}-parameter limit`,
    );
  }
  const statement = client.prepare(sql);
  return params.length > 0 ? statement.bind(...params) : statement;
}

/**
 * Submits all compiled statements in a single atomic native `D1Database.batch`
 * call (no manual BEGIN/COMMIT; D1 rolls back the entire batch on any failure).
 */
export async function execD1Batch(
  db: D1BatchClient,
  queries: readonly SqlStatementQuery[],
): Promise<D1Result[]> {
  if (queries.length === 0) return [];
  const prepared = queries.map((query) =>
    prepareD1Statement(db.$client, query),
  );
  return db.$client.batch(prepared);
}

/** Sums `meta.changes` across the results returned by a D1 batch. */
export function countBatchChanges(results: readonly D1Result[]): number {
  return results.reduce(
    (total, result) => total + (maybe(result.meta)?.changes ?? 0),
    0,
  );
}
