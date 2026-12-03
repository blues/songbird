import { describe, expect, it } from 'vitest';
import { formatJourneyDuration } from './journeyDuration';

const START = '2025-06-01T10:02:00.000Z';
const TWO_MINUTES_EARLIER = '2025-06-01T10:00:00.000Z';

describe('formatJourneyDuration', () => {
  it('is positive when start and end are swapped', () => {
    // end stored 2 minutes before start used to render "-2m"
    // (Math.floor of a negative remainder).
    expect(
      formatJourneyDuration({
        status: 'completed',
        startTime: START,
        endTime: TWO_MINUTES_EARLIER,
      })
    ).toBe('2m');
  });

  it('uses min and max of out-of-order point timestamps', () => {
    expect(
      formatJourneyDuration({
        status: 'completed',
        // Record fields are swapped and sit inside the real track.
        startTime: '2025-06-01T10:08:00.000Z',
        endTime: '2025-06-01T10:01:00.000Z',
        pointTimes: [
          '2025-06-01T10:12:00.000Z',
          '2025-06-01T10:00:00.000Z',
          '2025-06-01T10:05:00.000Z',
        ],
      })
    ).toBe('12m');
  });

  it('treats epoch seconds and epoch milliseconds as the same instant', () => {
    const startSeconds = 1_700_000_000;
    const endMs = startSeconds * 1000 + 2 * 60 * 60 * 1000 + 30 * 60 * 1000;
    expect(
      formatJourneyDuration({
        status: 'completed',
        startTime: startSeconds,
        endTime: endMs,
      })
    ).toBe('2h 30m');
  });

  it('formats an in-order completed journey from the record fields', () => {
    expect(
      formatJourneyDuration({
        status: 'completed',
        startTime: '2025-01-15T10:00:00Z',
        endTime: '2025-01-15T12:30:00Z',
      })
    ).toBe('2h 30m');
  });

  it('shows In progress for an active journey even when end is before start', () => {
    expect(
      formatJourneyDuration({
        status: 'active',
        startTime: START,
        endTime: TWO_MINUTES_EARLIER,
        pointTimes: [TWO_MINUTES_EARLIER, START],
      })
    ).toBe('In progress');
  });

  it('shows In progress when a journey has no end and no points', () => {
    expect(
      formatJourneyDuration({
        status: 'completed',
        startTime: START,
      })
    ).toBe('In progress');
  });

  it('ignores null, zero, and near-epoch timestamps instead of spanning back to 1970', () => {
    expect(
      formatJourneyDuration({
        status: 'completed',
        startTime: '2025-06-01T10:00:00.000Z',
        endTime: 0,
        pointTimes: [null, undefined, '0', 60, '1970-01-01T00:01:00.000Z'],
      })
    ).toBe('In progress');

    expect(
      formatJourneyDuration({
        status: 'completed',
        startTime: '2025-06-01T10:00:00.000Z',
        endTime: '2025-06-01T10:02:00.000Z',
        pointTimes: [0, 60, null, '1970-01-01T00:01:00.000Z', '2025-06-01T10:00:00.000Z', '2025-06-01T10:02:00.000Z'],
      })
    ).toBe('2m');
  });

  it('accepts a future instant in seconds or milliseconds', () => {
    const startSeconds = 4_102_444_800; // 2100-01-01T00:00:00.000Z
    const endMs = startSeconds * 1000 + 2 * 60 * 60 * 1000 + 30 * 60 * 1000;
    expect(
      formatJourneyDuration({
        status: 'completed',
        startTime: startSeconds,
        endTime: endMs,
      })
    ).toBe('2h 30m');
    expect(
      formatJourneyDuration({
        status: 'completed',
        startTime: '2100-01-01T00:00:00.000Z',
        endTime: '2100-01-01T02:30:00.000Z',
      })
    ).toBe('2h 30m');
  });
});
