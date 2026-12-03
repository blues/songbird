/**
 * Coerce an ISO string, epoch milliseconds, or epoch seconds to milliseconds.
 *
 * Numeric values with absolute value below 1e11 are Unix seconds. That cut is
 * 1973-03-03 as milliseconds and year 5138 as seconds, so it does not swap
 * units for current or future Songbird timestamps (seconds ~1e9, milliseconds
 * ~1e12), including year 2100. Zero is the same instant in either unit. Null,
 * blank, and non-numeric garbage are missing.
 */
export const EPOCH_MS_THRESHOLD = 1e11;

export function toEpochMs(value: string | number | null | undefined): number | null {
  if (value == null || value === '') return null;

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Math.abs(value) < EPOCH_MS_THRESHOLD ? value * 1000 : value;
  }

  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return toEpochMs(Number(trimmed));
  }

  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}
