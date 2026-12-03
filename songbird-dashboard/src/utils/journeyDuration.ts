/**
 * Duration shown on a journey in the device detail Location / Journeys tab.
 *
 * The journey record does not store a duration. Ingest sets `start_time` once
 * from the journey id (Unix seconds × 1000 — the device clock when transit
 * started) and overwrites `end_time` with every tracking point's timestamp
 * (`where_when`, the GPS fix, which is often earlier than the journey id).
 * A point that arrives out of order moves `end_time` backward. See
 * `upsertJourney` in songbird-infrastructure/lambda/api-ingest/index.ts.
 *
 * Subtracting those fields in order (`end - start`) is negative when the last
 * stored point is earlier than the start. `Math.floor` of that negative
 * remainder renders "-2m" for a roughly two-minute reversal.
 *
 * The span is max(timestamp) − min(timestamp). Point times win when the
 * caller has them, because the record's start can sit outside the track.
 * Otherwise the record's start and end are used, in either order. Values may
 * be ISO strings, epoch milliseconds, or epoch seconds. An active journey has
 * no finished end (its `end_time` is only the latest point), so it reads
 * "In progress".
 */

const EPOCH_MS_THRESHOLD = 1e11;

export interface JourneyDurationInput {
  startTime?: string | number | null;
  endTime?: string | number | null;
  status?: 'active' | 'completed' | string | null;
  pointTimes?: Array<string | number | null | undefined>;
}

/** Epoch milliseconds. Numeric values below 1e11 are Unix seconds. */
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

function finiteTimes(values: Array<string | number | null | undefined>): number[] {
  const times: number[] = [];
  for (const value of values) {
    const ms = toEpochMs(value);
    if (ms != null) times.push(ms);
  }
  return times;
}

function formatSpan(durationMs: number): string {
  // min/max already produces a non-negative span. Clamp only if a timestamp
  // was not a real number and slipped through.
  const safeMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  const totalMinutes = Math.floor(safeMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes}m`;
}

export function formatJourneyDuration(input: JourneyDurationInput): string {
  // Active journeys keep receiving points. end_time is not a finish time.
  if (input.status === 'active') return 'In progress';

  const pointTimes = finiteTimes(input.pointTimes ?? []);
  const recordTimes = finiteTimes([input.startTime, input.endTime]);
  const times = pointTimes.length > 0 ? pointTimes : recordTimes;

  // No finish marker and no points yet: the trip has not closed.
  if (pointTimes.length === 0 && toEpochMs(input.endTime) == null) {
    return 'In progress';
  }

  if (times.length === 0) return 'In progress';

  const span = Math.max(...times) - Math.min(...times);
  return formatSpan(span);
}
