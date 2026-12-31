/**
 * Narrows a value that an invariant says must exist, such as an element at an
 * index already checked to be in range. Throws instead of letting `undefined`
 * reach a calculation.
 */
export function defined<T>(value: T | null | undefined, what = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${what} to exist`);
  }
  return value;
}
