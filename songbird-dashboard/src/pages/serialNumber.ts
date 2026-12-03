import { z } from 'zod';

/**
 * Serial numbers come straight from the (unauthenticated) URL path, so they are
 * untrusted. Constrain to a conservative allowlist before we ever build a
 * request URL or enable the query — this prevents path injection and stops the
 * component from polling a 404 forever for garbage input.
 */
export const serialNumberSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

export function isValidSerialNumber(value: string | undefined): value is string {
  return serialNumberSchema.safeParse(value).success;
}
