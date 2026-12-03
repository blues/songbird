import { useMemo } from 'react';

export interface JourneyTimeWindow {
  start_time: string;
  end_time?: string | null;
}

/**
 * Points whose timestamps fall inside the selected journey.
 *
 * When no journey is on screen, the input array is returned as-is.
 * An open journey (no end_time) uses Date.now() as the end of the window.
 * That timestamp is read only when `points`, `isViewingJourney`, or `journey`
 * changes, so an unrelated render does not scan the series again.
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

    const startTime = new Date(journey.start_time).getTime();
    const endTime = journey.end_time
      ? new Date(journey.end_time).getTime()
      : Date.now();

    return points.filter((point) => {
      const time = new Date(point.time).getTime();
      return time >= startTime && time <= endTime;
    });
  }, [points, isViewingJourney, journey]);
}
