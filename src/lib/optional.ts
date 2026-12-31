/**
 * For values whose declared type promises more than runtime does (an external
 * response, a binding or an environment variable), so the check stays.
 */
export const maybe = <T>(value: T): T | undefined => value;
