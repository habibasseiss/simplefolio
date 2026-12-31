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
  const queue = items.entries();
  const errors: unknown[] = [];

  async function worker() {
    // The shared iterator hands each item to exactly one worker.
    for (const [index, item] of queue) {
      if (errors.length > 0) return;
      try {
        results[index] = await fn(item);
      } catch (error) {
        errors.push(error);
        return;
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  if (errors.length > 0) {
    throw errors[0];
  }
  return results;
}
