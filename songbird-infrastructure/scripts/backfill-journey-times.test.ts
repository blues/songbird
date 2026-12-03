import { describe, expect, it } from 'vitest';
import { parseBackfillArgs, planJourneyTimeFix } from './backfill-journey-times';

describe('planJourneyTimeFix', () => {
  it('un-swaps end_time and start_time when the journey has no points', () => {
    expect(planJourneyTimeFix(
      { start_time: 1_700_003_600_000, end_time: 1_700_000_000_000 },
      null
    )).toEqual({
      start_time: 1_700_000_000_000,
      end_time: 1_700_003_600_000,
      reasons: ['end_before_start'],
    });
  });

  it('recomputes bounds from points, moving start only earlier and end only later', () => {
    const fix = planJourneyTimeFix(
      { start_time: 1_700_000_000_000, end_time: 1_699_999_000_000 },
      [1_699_998_000_000, 1_700_000_500_000, 1_699_999_500_000]
    );
    expect(fix).toEqual({
      start_time: 1_699_998_000_000,
      end_time: 1_700_000_500_000,
      reasons: ['end_before_start', 'end_before_max_point', 'start_after_min_point'],
    });
  });

  it('moves end_time forward to the latest point without moving start forward', () => {
    expect(planJourneyTimeFix(
      { start_time: 1_700_000_000_000, end_time: 1_700_000_400_000 },
      [1_700_000_100_000, 1_700_000_800_000]
    )).toEqual({
      start_time: 1_700_000_000_000,
      end_time: 1_700_000_800_000,
      reasons: ['end_before_max_point'],
    });
  });

  it('extends start_time backward to an earlier point and leaves a later end', () => {
    expect(planJourneyTimeFix(
      { start_time: 1_700_000_000_000, end_time: 1_700_000_800_000 },
      [1_699_999_000_000, 1_700_000_500_000]
    )).toEqual({
      start_time: 1_699_999_000_000,
      end_time: 1_700_000_800_000,
      reasons: ['start_after_min_point'],
    });
  });

  it('leaves a healthy journey alone when start is before the points and end is the latest', () => {
    expect(planJourneyTimeFix(
      { start_time: 1_700_000_000_000, end_time: 1_700_000_800_000 },
      [1_700_000_100_000, 1_700_000_800_000]
    )).toBeNull();
  });

  it('does not move end_time backward when it is already past the latest point', () => {
    expect(planJourneyTimeFix(
      { start_time: 1_700_000_000_000, end_time: 1_700_000_900_000 },
      [1_700_000_100_000, 1_700_000_800_000]
    )).toBeNull();
  });

  it('fills a missing end_time from the latest point', () => {
    expect(planJourneyTimeFix(
      { start_time: 1_700_000_000_000 },
      [1_700_000_100_000, 1_700_000_400_000]
    )).toEqual({
      start_time: 1_700_000_000_000,
      end_time: 1_700_000_400_000,
      reasons: ['end_before_max_point'],
    });
  });

  it('ignores non-finite point timestamps', () => {
    expect(planJourneyTimeFix(
      { start_time: 1_700_000_000_000, end_time: 1_700_000_200_000 },
      [Number.NaN, Number.POSITIVE_INFINITY, 1_700_000_100_000]
    )).toBeNull();
  });

  it('returns null when there is nothing to repair', () => {
    expect(planJourneyTimeFix({ start_time: 10, end_time: 10 }, [])).toBeNull();
    expect(planJourneyTimeFix({}, null)).toBeNull();
  });
});

describe('parseBackfillArgs', () => {
  it('defaults to dry-run and reads table names from the environment', () => {
    expect(parseBackfillArgs([], {
      AWS_REGION: 'eu-west-1',
      JOURNEYS_TABLE: 'journeys-dev',
      LOCATIONS_TABLE: 'locations-dev',
    })).toMatchObject({
      apply: false,
      noPoints: false,
      region: 'eu-west-1',
      journeysTable: 'journeys-dev',
      locationsTable: 'locations-dev',
      sampleSize: 10,
    });
  });

  it('turns writes on only with --apply', () => {
    const args = parseBackfillArgs([
      '--apply',
      '--region',
      'us-west-2',
      '--journeys-table',
      'j',
      '--locations-table',
      'l',
      '--sample',
      '3',
      '--no-points',
    ]);
    expect(args).toMatchObject({
      apply: true,
      noPoints: true,
      region: 'us-west-2',
      journeysTable: 'j',
      locationsTable: 'l',
      sampleSize: 3,
    });
  });
});
