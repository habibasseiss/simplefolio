/** Cloudflare D1 enforces a hard cap of 100 bound parameters per statement. */
export const D1_MAX_BOUND_PARAMETERS = 100;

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
