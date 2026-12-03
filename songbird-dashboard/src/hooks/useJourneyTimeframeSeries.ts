import { useMemo } from 'react';
import { toEpochMs } from '@/utils/epoch';

export interface JourneyTimeWindow {
  start_time: string;
  end_time?: string | null;
}

/**
 * Points whose timestamps fall inside the selected journey.
 *
 * When no journey is on screen, the input array is returned as-is.
 * An open journey (no end_time) uses Date.now() as the end of the window and
 * does not swap a future start. A closed journey whose end is earlier than
 * its start — an out-of-order tracking point moved `end_time` backward — uses
 * that span in either order, so the window is not empty. Date.now() is read
 * only when `points`, `isViewingJourney`, or `journey` changes, so an
 * unrelated render does not scan the series again.
 *
 * `points` must be referentially stable when its contents have not changed.
 * A fresh `[]` fallback each render would invalidate this memo while data is
 * still loading.
 */
export function useJourneyTimeframeSeries<T extends { time: string }>(
  points: T[],
  isViewingJourney: boolean,
  journey: JourneyTimeWindow | null,
): T[] {
  return useMemo(() => {
    if (!isViewingJourney || !journey) {
      return points;
    }

    const startMs = toEpochMs(journey.start_time);
    if (startMs == null) return [];

    const endProvided = journey.end_time != null && journey.end_time.trim() !== '';
    const endMs = endProvided ? toEpochMs(journey.end_time) : Date.now();
    if (endMs == null) return [];

    const lower = endProvided ? Math.min(startMs, endMs) : startMs;
    const upper = endProvided ? Math.max(startMs, endMs) : endMs;

    return points.filter((point) => {
      const time = toEpochMs(point.time);
      return time != null && time >= lower && time <= upper;
    });
  }, [points, isViewingJourney, journey]);
}
