import { describe, expect, it } from 'vitest';
import {
  journeyTimeAttributeWrites,
  parseBackfillArgs,
  planJourneyTimeFix,
} from './backfill-journey-times';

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

describe('journeyTimeAttributeWrites', () => {
  it('writes end_time only when the new value is later, and only under that condition', () => {
    const writes = journeyTimeAttributeWrites(
      { start_time: 1_700_000_000_000, end_time: 1_700_000_400_000 },
      {
        start_time: 1_700_000_000_000,
        end_time: 1_700_000_800_000,
        reasons: ['end_before_max_point'],
      }
    );
    expect(writes).toEqual([
      {
        attribute: 'end_time',
        alias: '#end_time',
        valueName: ':end_time',
        value: 1_700_000_800_000,
        updateExpression: 'SET #end_time = :end_time',
        conditionExpression:
          'attribute_exists(device_uid) AND (attribute_not_exists(#end_time) OR #end_time < :end_time)',
      },
    ]);
  });

  it('writes start_time only when the new value is earlier', () => {
    const writes = journeyTimeAttributeWrites(
      { start_time: 1_700_000_000_000, end_time: 1_700_000_800_000 },
      {
        start_time: 1_699_999_000_000,
        end_time: 1_700_000_800_000,
        reasons: ['start_after_min_point'],
      }
    );
    expect(writes.map((write) => write.attribute)).toEqual(['start_time']);
    expect(writes[0]?.value).toBe(1_699_999_000_000);
    expect(writes[0]?.conditionExpression).toBe(
      'attribute_exists(device_uid) AND (attribute_not_exists(#start_time) OR #start_time > :start_time)'
    );
  });

  it('splits an un-swap so a live later end_time is not pulled backward', () => {
    const writes = journeyTimeAttributeWrites(
      { start_time: 1_700_003_600_000, end_time: 1_700_000_000_000 },
      {
        start_time: 1_700_000_000_000,
        end_time: 1_700_003_600_000,
        reasons: ['end_before_start'],
      }
    );
    expect(writes.map((write) => [write.attribute, write.value])).toEqual([
      ['start_time', 1_700_000_000_000],
      ['end_time', 1_700_003_600_000],
    ]);
    expect(writes.every((write) => write.conditionExpression.includes('attribute_exists(device_uid)'))).toBe(true);
  });

  it('does not emit a write that would move end backward or start forward', () => {
    expect(journeyTimeAttributeWrites(
      { start_time: 100, end_time: 900 },
      { start_time: 400, end_time: 500, reasons: ['end_before_start'] }
    )).toEqual([]);
  });

  it('fills a missing end_time and does not emit a write that would not move the bound', () => {
    const writes = journeyTimeAttributeWrites(
      { start_time: 1_700_000_000_000 },
      {
        start_time: 1_700_000_000_000,
        end_time: 1_700_000_400_000,
        reasons: ['end_before_max_point'],
      }
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.attribute).toBe('end_time');
    expect(writes[0]?.conditionExpression).toContain('attribute_not_exists(#end_time)');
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
