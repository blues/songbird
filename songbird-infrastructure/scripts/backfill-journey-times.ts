#!/usr/bin/env npx ts-node
/**
 * Repair journey rows whose end_time moved backward.
 *
 * songbird-journeys stores start_time and end_time as Unix milliseconds.
 * Ingest used to overwrite end_time with each _track.qo where_when, so an
 * out-of-order point could move end_time backward — including below
 * start_time. This scan finds those rows and rows whose end is earlier than
 * the latest location point (or whose start is later than the earliest
 * point). Repaired start_time only moves earlier and repaired end_time only
 * moves later. With no location points, a swapped pair is un-swapped; a
 * journey with no points and no swapped pair is left alone (never written
 * as zero). --apply writes each bound in its own conditional update, so a
 * live ingest that already moved end_time later or start_time earlier is
 * not overwritten.
 *
 * Dry-run is the default. It prints counts and a sample of journey ids.
 *
 * Usage:
 *   npx ts-node scripts/backfill-journey-times.ts
 *   npx ts-node scripts/backfill-journey-times.ts --apply
 *   npx ts-node scripts/backfill-journey-times.ts \
 *     --region us-east-1 \
 *     --journeys-table songbird-journeys \
 *     --locations-table songbird-locations
 *   npx ts-node scripts/backfill-journey-times.ts --no-points
 *
 * Flags override env: AWS_REGION (or AWS_DEFAULT_REGION), JOURNEYS_TABLE,
 * LOCATIONS_TABLE. Defaults: us-east-1, songbird-journeys, songbird-locations.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

export type JourneyTimeReason =
  | 'end_before_start'
  | 'end_before_max_point'
  | 'start_after_min_point';

export interface JourneyTimeFix {
  start_time: number;
  end_time: number;
  reasons: JourneyTimeReason[];
}

export interface JourneyTimes {
  start_time?: number | null;
  end_time?: number | null;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Plan a monotonic repair of one journey.
 *
 * `pointTimestamps` are location-point times in the same unit as the journey
 * row (Unix milliseconds). Pass null or an empty list when points were not
 * read. Returns null when the row already covers its points and is ordered.
 */
export function planJourneyTimeFix(
  journey: JourneyTimes,
  pointTimestamps: readonly number[] | null
): JourneyTimeFix | null {
  const points = (pointTimestamps ?? []).filter(finiteNumber);
  const minPoint = points.length > 0 ? Math.min(...points) : undefined;
  const maxPoint = points.length > 0 ? Math.max(...points) : undefined;
  const start = finiteNumber(journey.start_time) ? journey.start_time : undefined;
  const end = finiteNumber(journey.end_time) ? journey.end_time : undefined;

  const reasons: JourneyTimeReason[] = [];
  if (start !== undefined && end !== undefined && end < start) {
    reasons.push('end_before_start');
  }
  if (maxPoint !== undefined && (end === undefined || end < maxPoint)) {
    reasons.push('end_before_max_point');
  }
  if (minPoint !== undefined && (start === undefined || start > minPoint)) {
    reasons.push('start_after_min_point');
  }
  if (reasons.length === 0) {
    return null;
  }

  let nextStart: number | undefined;
  let nextEnd: number | undefined;
  if (minPoint !== undefined && maxPoint !== undefined) {
    nextStart = start === undefined ? minPoint : Math.min(start, minPoint);
    nextEnd = end === undefined ? maxPoint : Math.max(end, maxPoint);
  } else if (start !== undefined && end !== undefined && end < start) {
    nextStart = end;
    nextEnd = start;
  } else {
    return null;
  }

  if (nextStart === start && nextEnd === end) {
    return null;
  }
  return { start_time: nextStart, end_time: nextEnd, reasons };
}

export function journeySampleId(deviceUid: string, journeyId: number): string {
  return `${deviceUid}#${journeyId}`;
}

export interface JourneyTimeAttributeWrite {
  attribute: 'start_time' | 'end_time';
  alias: '#start_time' | '#end_time';
  valueName: ':start_time' | ':end_time';
  value: number;
  updateExpression: string;
  /**
   * Item must still exist. start_time is written only when missing or
   * strictly later than `value` (move earlier). end_time is written only
   * when missing or strictly earlier than `value` (move later).
   */
  conditionExpression: string;
}

const START_TIME_CONDITION =
  'attribute_exists(device_uid) AND (attribute_not_exists(#start_time) OR #start_time > :start_time)';
const END_TIME_CONDITION =
  'attribute_exists(device_uid) AND (attribute_not_exists(#end_time) OR #end_time < :end_time)';

/**
 * Conditional updates for one planned repair.
 *
 * A bound that already matches the plan is omitted. The conditions compare
 * against the row at write time, in milliseconds, so a live ingest that
 * moved the bound further in the allowed direction is not clobbered.
 */
export function journeyTimeAttributeWrites(
  current: JourneyTimes,
  fix: JourneyTimeFix
): JourneyTimeAttributeWrite[] {
  const writes: JourneyTimeAttributeWrite[] = [];
  const start = finiteNumber(current.start_time) ? current.start_time : undefined;
  const end = finiteNumber(current.end_time) ? current.end_time : undefined;

  if (start === undefined || fix.start_time < start) {
    writes.push({
      attribute: 'start_time',
      alias: '#start_time',
      valueName: ':start_time',
      value: fix.start_time,
      updateExpression: 'SET #start_time = :start_time',
      conditionExpression: START_TIME_CONDITION,
    });
  }
  if (end === undefined || fix.end_time > end) {
    writes.push({
      attribute: 'end_time',
      alias: '#end_time',
      valueName: ':end_time',
      value: fix.end_time,
      updateExpression: 'SET #end_time = :end_time',
      conditionExpression: END_TIME_CONDITION,
    });
  }
  return writes;
}

export interface BackfillArgs {
  apply: boolean;
  noPoints: boolean;
  help: boolean;
  region: string;
  journeysTable: string;
  locationsTable: string;
  sampleSize: number;
}

export function parseBackfillArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): BackfillArgs {
  const args: BackfillArgs = {
    apply: false,
    noPoints: false,
    help: false,
    region: env.AWS_REGION || env.AWS_DEFAULT_REGION || 'us-east-1',
    journeysTable: env.JOURNEYS_TABLE || 'songbird-journeys',
    locationsTable: env.LOCATIONS_TABLE || 'songbird-locations',
    sampleSize: 10,
  };

  const take = (flag: string, index: number): string => {
    const value = argv[index];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') {
      args.apply = true;
    } else if (arg === '--no-points') {
      args.noPoints = true;
    } else if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--region') {
      args.region = take(arg, ++i);
    } else if (arg === '--journeys-table') {
      args.journeysTable = take(arg, ++i);
    } else if (arg === '--locations-table') {
      args.locationsTable = take(arg, ++i);
    } else if (arg === '--sample') {
      const raw = take(arg, ++i);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error('--sample must be a non-negative integer');
      }
      args.sampleSize = parsed;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return args;
}

interface JourneyRow extends JourneyTimes {
  device_uid?: string;
  journey_id?: number;
}

interface BackfillStats {
  scanned: number;
  needsFix: number;
  endBeforeStart: number;
  endBeforeMaxPoint: number;
  startAfterMinPoint: number;
  updated: number;
  skipped: number;
  errors: number;
}

function emptyStats(): BackfillStats {
  return {
    scanned: 0,
    needsFix: 0,
    endBeforeStart: 0,
    endBeforeMaxPoint: 0,
    startAfterMinPoint: 0,
    updated: 0,
    skipped: 0,
    errors: 0,
  };
}

async function loadPointTimestamps(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  deviceUid: string,
  journeyId: number
): Promise<number[]> {
  const timestamps: number[] = [];
  let startKey: Record<string, unknown> | undefined;

  do {
    const result = await docClient.send(new QueryCommand({
      TableName: tableName,
      IndexName: 'journey-index',
      KeyConditionExpression: 'device_uid = :device_uid AND journey_id = :journey_id',
      ProjectionExpression: '#ts',
      ExpressionAttributeNames: { '#ts': 'timestamp' },
      ExpressionAttributeValues: {
        ':device_uid': deviceUid,
        ':journey_id': journeyId,
      },
      ExclusiveStartKey: startKey,
    }));
    for (const item of result.Items ?? []) {
      if (finiteNumber(item.timestamp)) {
        timestamps.push(item.timestamp);
      }
    }
    startKey = result.LastEvaluatedKey;
  } while (startKey);

  return timestamps;
}

function isConditionalCheckFailed(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: string }).name === 'ConditionalCheckFailedException'
  );
}

async function backfill(args: BackfillArgs): Promise<void> {
  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: args.region }), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const readPoints = !args.noPoints && args.locationsTable.length > 0;
  const stats = emptyStats();
  const samples: string[] = [];
  let startKey: Record<string, unknown> | undefined;

  console.log('='.repeat(60));
  console.log('Journey time backfill');
  console.log('='.repeat(60));
  console.log(`Mode:            ${args.apply ? 'apply' : 'dry-run'}`);
  console.log(`Region:          ${args.region}`);
  console.log(`Journeys table:  ${args.journeysTable}`);
  console.log(`Locations table: ${readPoints ? args.locationsTable : '(not read)'}`);
  console.log('='.repeat(60));

  do {
    const page = await docClient.send(new ScanCommand({
      TableName: args.journeysTable,
      ProjectionExpression: 'device_uid, journey_id, start_time, end_time',
      ExclusiveStartKey: startKey,
    }));

    for (const item of (page.Items ?? []) as JourneyRow[]) {
      stats.scanned += 1;
      if (typeof item.device_uid !== 'string' || !finiteNumber(item.journey_id)) {
        stats.errors += 1;
        console.error('Skipping journey row with no device_uid or journey_id');
        continue;
      }

      const sampleId = journeySampleId(item.device_uid, item.journey_id);
      try {
        const points = readPoints
          ? await loadPointTimestamps(docClient, args.locationsTable, item.device_uid, item.journey_id)
          : null;
        const fix = planJourneyTimeFix(item, points);
        if (!fix) {
          continue;
        }

        stats.needsFix += 1;
        if (fix.reasons.includes('end_before_start')) stats.endBeforeStart += 1;
        if (fix.reasons.includes('end_before_max_point')) stats.endBeforeMaxPoint += 1;
        if (fix.reasons.includes('start_after_min_point')) stats.startAfterMinPoint += 1;
        if (samples.length < args.sampleSize) {
          samples.push(sampleId);
        }

        if (!args.apply) {
          continue;
        }

        const writes = journeyTimeAttributeWrites(item, fix);
        let wrote = false;
        let conditionalSkips = 0;
        for (const write of writes) {
          try {
            await docClient.send(new UpdateCommand({
              TableName: args.journeysTable,
              Key: {
                device_uid: item.device_uid,
                journey_id: item.journey_id,
              },
              UpdateExpression: write.updateExpression,
              ConditionExpression: write.conditionExpression,
              ExpressionAttributeNames: {
                [write.alias]: write.attribute,
              },
              ExpressionAttributeValues: {
                [write.valueName]: write.value,
              },
            }));
            wrote = true;
          } catch (error) {
            if (!isConditionalCheckFailed(error)) {
              throw error;
            }
            conditionalSkips += 1;
            console.log(
              `SKIP ${sampleId} ${write.attribute}: live bound already moved or the journey was deleted`
            );
          }
        }
        if (wrote) {
          stats.updated += 1;
        } else if (conditionalSkips > 0) {
          stats.skipped += 1;
        }
      } catch (error) {
        stats.errors += 1;
        console.error(`ERROR ${sampleId}:`, error);
      }
    }

    startKey = page.LastEvaluatedKey;
    console.log(`Scanned ${stats.scanned} journeys...`);
  } while (startKey);

  console.log('');
  console.log('='.repeat(60));
  console.log(`Scanned:                 ${stats.scanned}`);
  console.log(`Needs fix:               ${stats.needsFix}`);
  console.log(`  end before start:      ${stats.endBeforeStart}`);
  console.log(`  end before max point:  ${stats.endBeforeMaxPoint}`);
  console.log(`  start after min point: ${stats.startAfterMinPoint}`);
  console.log(`Updated:                 ${stats.updated}${args.apply ? '' : ' (dry-run)'}`);
  console.log(`Skipped:                 ${stats.skipped}`);
  console.log(`Errors:                  ${stats.errors}`);
  console.log('Sample journey ids:');
  if (samples.length === 0) {
    console.log('  (none)');
  } else {
    for (const id of samples) {
      console.log(`  ${id}`);
    }
  }
  console.log('='.repeat(60));
  if (!args.apply) {
    console.log('Dry run: no writes. Pass --apply to update the journeys table.');
  }
}

function printHelp(): void {
  console.log(`Repair journey start_time / end_time that moved backward.

Times are Unix milliseconds. Dry-run is the default.

  npx ts-node scripts/backfill-journey-times.ts [--apply] [--no-points]
      [--region <region>] [--journeys-table <name>] [--locations-table <name>]
      [--sample <n>]

Env fallbacks: AWS_REGION, JOURNEYS_TABLE, LOCATIONS_TABLE.
`);
}

function invokedAsScript(): boolean {
  const entry = (process.argv[1] ?? '').replace(/\\/g, '/');
  return /backfill-journey-times\.(ts|js|mjs|cjs)$/.test(entry);
}

if (process.env.VITEST !== 'true' && invokedAsScript()) {
  let parsed: BackfillArgs;
  try {
    parsed = parseBackfillArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  if (parsed.help) {
    printHelp();
    process.exit(0);
  }
  backfill(parsed)
    .then(() => {
      process.exit(0);
    })
    .catch((error) => {
      console.error('Backfill failed:', error);
      process.exit(1);
    });
}
