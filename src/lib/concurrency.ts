/**
 * Like `Promise.all(items.map(fn))`, but runs at most `limit` calls at a time
 * so external APIs are not flooded. Results keep the order of `items`.
 *
 * On failure, stops dispatching new items and waits for all already in-flight
 * workers to settle before rethrowing the first error so callers can safely
 * clean up without racing against straggler writes.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let hasError = false;
  let firstError: unknown;

  async function worker() {
    while (!hasError && next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index]);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  if (hasError) {
    throw firstError;
  }
  return results;
}
