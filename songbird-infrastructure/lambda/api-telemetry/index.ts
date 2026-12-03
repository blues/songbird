/**
 * Telemetry API Lambda
 *
 * Queries DynamoDB for device telemetry data:
 * - GET /devices/{serial_number}/telemetry - Get telemetry history
 * - GET /devices/{serial_number}/location - Get location history
 * - GET /devices/{serial_number}/power - Get Mojo power history
 * - GET /devices/{serial_number}/health - Get health event history
 *
 * Note: When a Notecard is swapped, historical data is merged from all device_uids
 * associated with the serial_number.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { resolveDevice } from '../shared/device-lookup';
import { parseIntParam, safeStringify } from '../shared/utils';

const ddbClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(ddbClient);

const TELEMETRY_TABLE = process.env.TELEMETRY_TABLE!;

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  console.log('Request:', safeStringify(event));

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Allow-Methods': 'GET,OPTIONS',
  };

  try {
    // HTTP API v2 uses requestContext.http.method, REST API v1 uses httpMethod
    const method = (event.requestContext as any)?.http?.method || event.httpMethod;
    const path = (event.requestContext as any)?.http?.path || event.path;

    if (method === 'OPTIONS') {
      return { statusCode: 200, headers: corsHeaders, body: '' };
    }

    const serialNumber = event.pathParameters?.serial_number;
    if (!serialNumber) {
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({ error: 'serial_number required' }),
      };
    }

    // Resolve serial_number to all associated device_uids
    const resolved = await resolveDevice(serialNumber);
    if (!resolved) {
      return {
        statusCode: 404,
        headers: corsHeaders,
        body: JSON.stringify({ error: 'Device not found' }),
      };
    }

    const queryParams = event.queryStringParameters || {};

    // Parse time range
    const hours = parseIntParam(queryParams.hours, 24, 168); // max 168h = 1 week
    const limit = parseIntParam(queryParams.limit, 1000, 5000);

    // All queries now use all_device_uids to get merged history
    if (path.endsWith('/location')) {
      return await getLocationHistory(resolved.serial_number, resolved.all_device_uids, hours, limit, corsHeaders);
    }

    if (path.endsWith('/power')) {
      return await getPowerHistory(resolved.serial_number, resolved.all_device_uids, hours, limit, corsHeaders);
    }

    if (path.endsWith('/health')) {
      return await getHealthHistory(resolved.serial_number, resolved.all_device_uids, hours, limit, corsHeaders);
    }

    return await getTelemetryHistory(resolved.serial_number, resolved.all_device_uids, hours, limit, corsHeaders);
  } catch (error) {
    console.error('Error:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};

/** Fields each route actually returns. The GSI projects ALL, so this does not change RCU. */
const SERIES_FIELDS = {
  telemetry: ['timestamp', 'temperature', 'humidity', 'pressure', 'motion'],
  location: ['timestamp', 'latitude', 'longitude', 'location_source'],
  power: ['timestamp', 'mojo_voltage', 'milliamp_hours'],
  health: ['timestamp', 'method', 'text', 'voltage', 'voltage_mode', 'milliamp_hours'],
} as const;

type SampleMode = 'newest' | 'stride';

/**
 * Query one series for every device_uid.
 *
 * Reads newest-first (`ScanIndexForward: false`) and pages with
 * `ExclusiveStartKey`. The key condition is `event_type_timestamp BETWEEN`
 * the window start and now, so rows outside the window never enter the merge.
 *
 * `newest` (location, health) stops each uid at `limit`, then keeps the
 * newest `limit` across uids. That set is the global newest: a row older
 * than every uid's newest `limit` cannot be in the top `limit` overall.
 * Location fixes and health events are discrete, so they stay unsampled.
 *
 * `stride` (telemetry, power) reads every row in the window and, when there
 * are more than `limit`, returns an even sample of those real rows from the
 * newest to the oldest. A 7-day demo series is about 10k items (~300 bytes
 * each on this ALL-projected index, ~3 MB). That is about 370 eventually
 * consistent RCUs and a few Query pages — well under the 256 MB / 30 s
 * Lambda — and on-demand billing is about $0.0001 per chart load.
 * ProjectionExpression only shrinks the payload Lambda holds.
 *
 * Index 0 is always the newest sample. Charts reverse that to draw
 * oldest → newest; sparklines and the current fix read index 0.
 */
async function queryForAllDeviceUids(
  deviceUids: string[],
  dataType: string,
  cutoffTime: number,
  limit: number,
  sample: SampleMode,
  projection: readonly string[]
): Promise<Record<string, any>[]> {
  const cutoffKey = `${dataType}#${cutoffTime}`;
  const endKey = `${dataType}#${Date.now() + 1000}`;
  const fields = projectionFields(projection);
  // Newest-mode uids contribute at most `limit` rows. Stride must see the
  // whole window or the oldest sample is not the oldest row.
  const cap = sample === 'newest' ? limit : undefined;

  const queryPromises = deviceUids.map((deviceUid) =>
    queryPartition(deviceUid, fields, cutoffKey, endKey, cap)
  );

  const allResults = await Promise.all(queryPromises);
  return sampleSeries(allResults.flat(), limit, sample);
}

function projectionFields(attributes: readonly string[]): {
  ProjectionExpression: string;
  ExpressionAttributeNames: Record<string, string>;
} {
  const ExpressionAttributeNames: Record<string, string> = {};
  const tokens = attributes.map((attribute, index) => {
    const token = `#p${index}`;
    ExpressionAttributeNames[token] = attribute;
    return token;
  });
  return {
    ProjectionExpression: tokens.join(', '),
    ExpressionAttributeNames,
  };
}

async function queryPartition(
  deviceUid: string,
  fields: { ProjectionExpression: string; ExpressionAttributeNames: Record<string, string> },
  cutoffKey: string,
  endKey: string,
  cap: number | undefined
): Promise<Record<string, any>[]> {
  const items: Record<string, any>[] = [];
  let lastEvaluatedKey: Record<string, any> | undefined;
  const seenKeys = new Set<string>();

  // A 1MB page can return fewer items than Limit and a LastEvaluatedKey.
  // Keep reading until the cap or the range is exhausted. A repeated key
  // means the page did not advance; stop rather than loop until timeout.
  while (cap === undefined || items.length < cap) {
    const command = new QueryCommand({
      TableName: TELEMETRY_TABLE,
      IndexName: 'event-type-index',
      KeyConditionExpression: 'device_uid = :device_uid AND event_type_timestamp BETWEEN :start AND :end',
      ExpressionAttributeValues: {
        ':device_uid': deviceUid,
        ':start': cutoffKey,
        ':end': endKey,
      },
      ProjectionExpression: fields.ProjectionExpression,
      ExpressionAttributeNames: fields.ExpressionAttributeNames,
      ScanIndexForward: false,
      ...(cap !== undefined ? { Limit: cap - items.length } : {}),
      ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
    });

    const result = await docClient.send(command);
    const page = result.Items || [];
    items.push(...page);

    if (!result.LastEvaluatedKey || page.length === 0) break;
    const key = JSON.stringify(result.LastEvaluatedKey);
    if (seenKeys.has(key)) break;
    seenKeys.add(key);
    lastEvaluatedKey = result.LastEvaluatedKey;
  }

  return cap !== undefined ? items.slice(0, cap) : items;
}

/**
 * Newest-first sample. `stride` picks `limit` real rows, always including
 * the newest and the oldest, spaced by round(i * (n - 1) / (limit - 1)).
 * That step is greater than 1 whenever n > limit, so the indexes do not collide.
 */
function sampleSeries(
  items: Record<string, any>[],
  limit: number,
  sample: SampleMode
): Record<string, any>[] {
  const ascending = items.sort((a, b) => a.timestamp - b.timestamp);
  if (sample === 'newest' || ascending.length <= limit || limit < 2) {
    return ascending.slice(-limit).reverse();
  }

  const span = ascending.length - 1;
  const picked: Record<string, any>[] = new Array(limit);
  for (let i = 0; i < limit; i++) {
    const fromNewest = Math.round((i * span) / (limit - 1));
    picked[i] = ascending[span - fromNewest];
  }
  return picked;
}

async function getTelemetryHistory(
  serialNumber: string,
  deviceUids: string[],
  hours: number,
  limit: number,
  headers: Record<string, string>
): Promise<APIGatewayProxyResult> {
  const cutoffTime = Date.now() - (hours * 60 * 60 * 1000);

  const items = await queryForAllDeviceUids(
    deviceUids,
    'telemetry',
    cutoffTime,
    limit,
    'stride',
    SERIES_FIELDS.telemetry
  );

  // Transform to API response format
  // Note: voltage is no longer included in track.qo telemetry; battery info comes from power API
  const telemetry = items.map((item) => ({
    time: new Date(item.timestamp).toISOString(),
    temperature: item.temperature,
    humidity: item.humidity,
    pressure: item.pressure,
    motion: item.motion,
  }));

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      serial_number: serialNumber,
      hours,
      count: telemetry.length,
      telemetry,
    }),
  };
}

async function getLocationHistory(
  serialNumber: string,
  deviceUids: string[],
  hours: number,
  limit: number,
  headers: Record<string, string>
): Promise<APIGatewayProxyResult> {
  const cutoffTime = Date.now() - (hours * 60 * 60 * 1000);

  const items = await queryForAllDeviceUids(
    deviceUids,
    'telemetry',
    cutoffTime,
    limit,
    'newest',
    SERIES_FIELDS.location
  );

  // Transform to API response format - filter to only items with location
  const locations = items
    .filter((item) => item.latitude !== undefined && item.longitude !== undefined)
    .map((item) => ({
      time: new Date(item.timestamp).toISOString(),
      lat: item.latitude,
      lon: item.longitude,
      source: item.location_source,
    }));

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      serial_number: serialNumber,
      hours,
      count: locations.length,
      locations,
    }),
  };
}

async function getPowerHistory(
  serialNumber: string,
  deviceUids: string[],
  hours: number,
  limit: number,
  headers: Record<string, string>
): Promise<APIGatewayProxyResult> {
  const cutoffTime = Date.now() - (hours * 60 * 60 * 1000);

  const items = await queryForAllDeviceUids(
    deviceUids,
    'power',
    cutoffTime,
    limit,
    'stride',
    SERIES_FIELDS.power
  );

  // Transform to API response format
  const power = items.map((item) => ({
    time: new Date(item.timestamp).toISOString(),
    voltage: item.mojo_voltage,
    milliamp_hours: item.milliamp_hours,
  }));

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      serial_number: serialNumber,
      hours,
      count: power.length,
      power,
    }),
  };
}

async function getHealthHistory(
  serialNumber: string,
  deviceUids: string[],
  hours: number,
  limit: number,
  headers: Record<string, string>
): Promise<APIGatewayProxyResult> {
  const cutoffTime = Date.now() - (hours * 60 * 60 * 1000);

  const items = await queryForAllDeviceUids(
    deviceUids,
    'health',
    cutoffTime,
    limit,
    'newest',
    SERIES_FIELDS.health
  );

  // Transform to API response format
  const health = items.map((item) => ({
    time: new Date(item.timestamp).toISOString(),
    method: item.method,
    text: item.text,
    voltage: item.voltage,
    voltage_mode: item.voltage_mode,
    milliamp_hours: item.milliamp_hours,
  }));

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      serial_number: serialNumber,
      hours,
      count: health.length,
      health,
    }),
  };
}
