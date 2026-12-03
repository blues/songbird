import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import {
  useJourneyTimeframeSeries,
  type JourneyTimeWindow,
} from './useJourneyTimeframeSeries';

const START = '2026-06-01T12:00:00.000Z';
const INSIDE = '2026-06-01T12:30:00.000Z';
const ON_END = '2026-06-01T13:00:00.000Z';
const AFTER_CLOSED = '2026-06-01T13:30:00.000Z';
const LATER = '2026-06-01T13:15:00.000Z';

function point(time: string, id: number) {
  return { time, id };
}

describe('useJourneyTimeframeSeries', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns the same series reference when no journey is being viewed', () => {
    const series = [point(INSIDE, 1)];
    const journey: JourneyTimeWindow = { start_time: START, end_time: ON_END };
    const { result, rerender } = renderHook(
      ({ viewing }: { viewing: boolean }) =>
        useJourneyTimeframeSeries(series, viewing, journey),
      { initialProps: { viewing: false } },
    );

    expect(result.current).toBe(series);
    rerender({ viewing: false });
    expect(result.current).toBe(series);
  });

  it('keeps an inclusive closed window and does not rescan when inputs are unchanged', () => {
    const series = [
      point(START, 1),
      point(INSIDE, 2),
      point(ON_END, 3),
      point(AFTER_CLOSED, 4),
    ];
    const journey: JourneyTimeWindow = { start_time: START, end_time: ON_END };
    const { result, rerender } = renderHook(
      ({ current }: { current: typeof series }) =>
        useJourneyTimeframeSeries(current, true, journey),
      { initialProps: { current: series } },
    );

    expect(result.current.map((entry) => entry.id)).toEqual([1, 2, 3]);
    const filtered = result.current;

    rerender({ current: series });
    expect(result.current).toBe(filtered);
  });

  it('rescans when the series reference changes, and not when a stable empty list rerenders', () => {
    const journey: JourneyTimeWindow = { start_time: START, end_time: ON_END };
    const inside = point(INSIDE, 1);
    const outside = point(AFTER_CLOSED, 2);
    const empty: ReturnType<typeof point>[] = [];
    const { result, rerender } = renderHook(
      ({ series }: { series: ReturnType<typeof point>[] }) =>
        useJourneyTimeframeSeries(series, true, journey),
      { initialProps: { series: empty } },
    );

    const filteredEmpty = result.current;
    expect(filteredEmpty).toEqual([]);

    rerender({ series: empty });
    expect(result.current).toBe(filteredEmpty);

    // A fresh [] is a new dependency, which is why callers must reuse one
    // empty array instead of `data || []`.
    rerender({ series: [] });
    expect(result.current).not.toBe(filteredEmpty);
    expect(result.current).toEqual([]);

    const series = [inside, outside];
    rerender({ series });
    expect(result.current).toEqual([inside]);
    const filtered = result.current;

    rerender({ series: [inside, outside] });
    expect(result.current).not.toBe(filtered);
    expect(result.current).toEqual([inside]);
  });

  it('samples Date.now() for an open journey only when a dependency changes', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-06-01T12:45:00.000Z'));
    const early = point(INSIDE, 1);
    const later = point(LATER, 2);
    const series = [early, later];
    const journey: JourneyTimeWindow = { start_time: START };
    const { result, rerender } = renderHook(
      ({ current }: { current: typeof series }) =>
        useJourneyTimeframeSeries(current, true, journey),
      { initialProps: { current: series } },
    );

    expect(result.current).toEqual([early]);
    const filtered = result.current;

    now.mockReturnValue(Date.parse('2026-06-01T14:00:00.000Z'));
    rerender({ current: series });
    expect(result.current).toBe(filtered);
    expect(result.current).toEqual([early]);

    rerender({ current: [early, later] });
    expect(result.current).toEqual([early, later]);
  });

  it('keeps points when end_time is earlier than start_time', () => {
    const series = [
      point('2025-06-01T10:00:00.000Z', 1),
      point('2025-06-01T10:01:00.000Z', 2),
      point('2025-06-01T10:02:00.000Z', 3),
      point('2025-06-01T10:05:00.000Z', 4),
    ];
    const journey: JourneyTimeWindow = {
      start_time: '2025-06-01T10:02:00.000Z',
      end_time: '2025-06-01T10:00:00.000Z',
    };
    const { result } = renderHook(() => useJourneyTimeframeSeries(series, true, journey));
    expect(result.current.map((entry) => entry.id)).toEqual([1, 2, 3]);
  });

  it('does not swap an open journey whose start is still in the future', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2025-06-01T10:00:00.000Z'));
    const series = [point('2025-06-01T09:59:00.000Z', 1), point('2025-06-01T10:30:00.000Z', 2)];
    const journey: JourneyTimeWindow = { start_time: '2025-06-01T10:30:00.000Z' };
    const { result } = renderHook(() => useJourneyTimeframeSeries(series, true, journey));
    expect(result.current).toEqual([]);
  });

  it('rescans when the journey changes and returns the original series when viewing stops', () => {
    const series = [point(INSIDE, 1), point(AFTER_CLOSED, 2)];
    const closed: JourneyTimeWindow = { start_time: START, end_time: ON_END };
    const narrow: JourneyTimeWindow = {
      start_time: START,
      end_time: '2026-06-01T12:15:00.000Z',
    };
    const { result, rerender } = renderHook(
      ({ active, viewing }: { active: JourneyTimeWindow; viewing: boolean }) =>
        useJourneyTimeframeSeries(series, viewing, active),
      { initialProps: { active: closed, viewing: true } },
    );

    expect(result.current.map((entry) => entry.id)).toEqual([1]);

    rerender({ active: narrow, viewing: true });
    expect(result.current).toEqual([]);

    rerender({ active: narrow, viewing: false });
    expect(result.current).toBe(series);
  });
});
