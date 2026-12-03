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

/**
 * Query one series for every device_uid and keep the newest `limit` rows.
 *
 * Reads newest-first and pages until that cap (or the partition ends). A
 * window can hold more rows than `limit` — demo devices log about one
 * track.qo a minute, ~10080 in 7 days, and `limit` tops out at 5000 — so
 * stopping an oldest-first scan at `limit` returned the oldest rows and
 * dropped the live end of the chart.
 *
 * Each uid contributes at most `limit` rows. The merge then keeps the
 * newest `limit` across uids, which is the global newest set: any row
 * older than those cannot be in the result. The response stays newest-first
 * (index 0 is the latest sample). Charts reverse that for chronological
 * drawing, and the current reading / location marker use index 0.
 *
 * Rows beyond `limit` are dropped from the old end of the window rather
 * than bucketed. Callers share this query (telemetry, location, power,
 * health); averaging a bucket would blur GPS fixes and discrete health
 * events, and the dashboard already raises `limit` when it wants more of
 * the raw series.
 */
async function queryForAllDeviceUids(
  deviceUids: string[],
  dataType: string,
  cutoffTime: number,
  limit: number
): Promise<Record<string, any>[]> {
  const cutoffKey = `${dataType}#${cutoffTime}`;
  const endKey = `${dataType}#${Date.now() + 1000}`;

  const queryPromises = deviceUids.map(async (deviceUid) => {
    const items: Record<string, any>[] = [];
    let lastEvaluatedKey: Record<string, any> | undefined;

    // A 1MB page can return fewer than Limit and a LastEvaluatedKey.
    // Keep reading until the cap or the range is exhausted, and never
    // ask for more than the rows this uid is allowed to contribute.
    while (items.length < limit) {
      const command = new QueryCommand({
        TableName: TELEMETRY_TABLE,
        IndexName: 'event-type-index',
        KeyConditionExpression: 'device_uid = :device_uid AND event_type_timestamp BETWEEN :start AND :end',
        ExpressionAttributeValues: {
          ':device_uid': deviceUid,
          ':start': cutoffKey,
          ':end': endKey,
        },
        ScanIndexForward: false,
        Limit: limit - items.length,
        ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
      });

      const result = await docClient.send(command);
      const page = result.Items || [];
      items.push(...page);
      lastEvaluatedKey = result.LastEvaluatedKey;

      if (!lastEvaluatedKey || page.length === 0) break;
    }

    return items.slice(0, limit);
  });

  const allResults = await Promise.all(queryPromises);

  // Ascending sort, then keep the tail and reverse: index 0 is newest,
  // matching the previous response contract for distinct timestamps.
  const merged = allResults.flat().sort((a, b) => a.timestamp - b.timestamp);
  return merged.slice(-limit).reverse();
}

async function getTelemetryHistory(
  serialNumber: string,
  deviceUids: string[],
  hours: number,
  limit: number,
  headers: Record<string, string>
): Promise<APIGatewayProxyResult> {
  const cutoffTime = Date.now() - (hours * 60 * 60 * 1000);

  const items = await queryForAllDeviceUids(deviceUids, 'telemetry', cutoffTime, limit);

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

  const items = await queryForAllDeviceUids(deviceUids, 'telemetry', cutoffTime, limit);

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

  const items = await queryForAllDeviceUids(deviceUids, 'power', cutoffTime, limit);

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

  const items = await queryForAllDeviceUids(deviceUids, 'health', cutoffTime, limit);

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
