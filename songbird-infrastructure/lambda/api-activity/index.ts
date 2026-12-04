/**
 * Activity Feed API Lambda
 *
 * Returns a unified activity feed combining:
 * - Alerts (from alerts table)
 * - Health events (from telemetry table)
 * - Commands (from commands table)
 * - Journey start/end events (from journeys table)
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { parseIntParam, safeStringify } from '../shared/utils';

const ddbClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(ddbClient);

const TELEMETRY_TABLE = process.env.TELEMETRY_TABLE!;
const ALERTS_TABLE = process.env.ALERTS_TABLE!;
const DEVICES_TABLE = process.env.DEVICES_TABLE!;
const COMMANDS_TABLE = process.env.COMMANDS_TABLE!;
const JOURNEYS_TABLE = process.env.JOURNEYS_TABLE!;
const DEVICE_ALIASES_TABLE = process.env.DEVICE_ALIASES_TABLE!;

interface ActivityItem {
  id: string;
  type: 'alert' | 'health' | 'command' | 'journey' | 'mode_change';
  device_uid: string;
  device_name?: string;
  message: string;
  timestamp: string;
  data?: Record<string, unknown>;
}

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  console.log('Request:', safeStringify(event));

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Allow-Methods': 'GET,OPTIONS',
  };

  try {
    const method = (event.requestContext as any)?.http?.method || event.httpMethod;

    if (method === 'OPTIONS') {
      return { statusCode: 200, headers: corsHeaders, body: '' };
    }

    const queryParams = event.queryStringParameters || {};
    const hours = parseIntParam(queryParams.hours, 24, 168); // max 168h = 1 week
    const limit = parseIntParam(queryParams.limit, 50, 500);

    // Alerts, commands, journeys, devices, and aliases do not depend on each
    // other. Telemetry queries need the uids from the device and alias scans.
    const [alerts, commands, journeys, devices, aliases] = await Promise.all([
      getRecentAlerts(hours, limit),
      getRecentCommands(hours, limit),
      getRecentJourneys(hours, limit),
      getDevices(),
      getDeviceAliases(),
    ]);

    const deviceUids = telemetryDeviceUids(devices, aliases);
    const deviceNames = deviceNamesByUid(devices, aliases);

    const [healthEvents, modeChanges] = await Promise.all([
      getRecentTelemetryEvents(deviceUids, 'health', hours, limit),
      getRecentTelemetryEvents(deviceUids, 'mode_change', hours, limit),
    ]);

    // Transform alerts to activity items
    const alertActivities: ActivityItem[] = alerts.map((alert) => ({
      id: `alert-${alert.alert_id}`,
      type: 'alert',
      device_uid: alert.device_uid,
      device_name: deviceNames[alert.device_uid],
      message: formatAlertMessage(alert),
      timestamp: new Date(alert.created_at).toISOString(),
      data: {
        alert_type: alert.type,
        value: alert.value,
        threshold: alert.threshold,
        acknowledged: alert.acknowledged,
      },
    }));

    // Transform health events to activity items
    const healthActivities: ActivityItem[] = healthEvents.map((event) => ({
      id: `health-${event.device_uid}-${event.timestamp}`,
      type: 'health',
      device_uid: event.device_uid,
      device_name: deviceNames[event.device_uid],
      message: formatHealthMessage(event),
      timestamp: new Date(event.timestamp).toISOString(),
      data: {
        method: event.method,
        voltage: event.voltage,
      },
    }));

    // Transform commands to activity items
    const commandActivities: ActivityItem[] = commands.map((cmd) => ({
      id: `command-${cmd.command_id}`,
      type: 'command',
      device_uid: cmd.device_uid,
      device_name: deviceNames[cmd.device_uid],
      message: formatCommandMessage(cmd),
      timestamp: new Date(cmd.created_at).toISOString(),
      data: {
        cmd: cmd.cmd,
        status: cmd.status,
        ack_status: cmd.ack_status,
      },
    }));

    // Transform journeys to activity items (start and end events)
    const journeyActivities: ActivityItem[] = [];
    for (const journey of journeys) {
      // Journey start event
      journeyActivities.push({
        id: `journey-start-${journey.device_uid}-${journey.journey_id}`,
        type: 'journey',
        device_uid: journey.device_uid,
        device_name: deviceNames[journey.device_uid],
        message: 'Journey started',
        timestamp: new Date(journey.start_time).toISOString(),
        data: {
          journey_id: journey.journey_id,
          event: 'start',
        },
      });

      // Journey end event (only if completed)
      if (journey.status === 'completed' && journey.end_time) {
        journeyActivities.push({
          id: `journey-end-${journey.device_uid}-${journey.journey_id}`,
          type: 'journey',
          device_uid: journey.device_uid,
          device_name: deviceNames[journey.device_uid],
          message: formatJourneyEndMessage(journey),
          timestamp: new Date(journey.end_time).toISOString(),
          data: {
            journey_id: journey.journey_id,
            event: 'end',
            point_count: journey.point_count,
            total_distance: journey.total_distance,
          },
        });
      }
    }

    // Transform mode changes to activity items
    const modeChangeActivities: ActivityItem[] = modeChanges.map((change) => ({
      id: `mode-${change.device_uid}-${change.timestamp}`,
      type: 'mode_change',
      device_uid: change.device_uid,
      device_name: deviceNames[change.device_uid],
      message: formatModeChangeMessage(change),
      timestamp: new Date(change.timestamp).toISOString(),
      data: {
        previous_mode: change.previous_mode,
        new_mode: change.new_mode,
      },
    }));

    // Merge all activities and sort by timestamp (newest first)
    const allActivities = [...alertActivities, ...healthActivities, ...commandActivities, ...journeyActivities, ...modeChangeActivities]
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, limit);

    return {
      statusCode: 200,
      headers: corsHeaders,
      body: JSON.stringify({
        hours,
        count: allActivities.length,
        activities: allActivities,
      }),
    };
  } catch (error) {
    console.error('Error:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};

async function getRecentAlerts(hours: number, limit: number): Promise<any[]> {
  const cutoffTime = Date.now() - hours * 60 * 60 * 1000;
  const allItems: any[] = [];
  let lastEvaluatedKey: Record<string, any> | undefined;

  // Paginate through all results
  do {
    const command = new ScanCommand({
      TableName: ALERTS_TABLE,
      FilterExpression: 'created_at > :cutoff',
      ExpressionAttributeValues: {
        ':cutoff': cutoffTime,
      },
      ExclusiveStartKey: lastEvaluatedKey,
    });

    const result = await docClient.send(command);
    allItems.push(...(result.Items || []));
    lastEvaluatedKey = result.LastEvaluatedKey;

    // Stop early if we have enough items
    if (allItems.length >= limit * 2) break;
  } while (lastEvaluatedKey);

  return allItems.slice(0, limit * 2);
}

// In-flight Query cap. A fleet-wide fan-out is one partition per device, not
// one scan of the 90-day telemetry table.
const TELEMETRY_QUERY_CONCURRENCY = 8;

// event-type-index projects ALL (storage-construct), so the attributes the
// activity items render are already on the index. No GetItem follow-up.
const TELEMETRY_ATTRIBUTES = {
  health: ['device_uid', 'timestamp', 'method', 'text', 'voltage'],
  mode_change: ['device_uid', 'timestamp', 'previous_mode', 'new_mode'],
} as const;

/**
 * Newest `limit` health or mode_change rows per device, from event-type-index.
 *
 * Ingest writes the sort key with an unpadded millisecond suffix
 * (`health#<ms>`, `mode_change#<ms>`), using Notehub `when` * 1000. The
 * upper bound is `${dataType}#~` because `~` sorts after every digit, so a
 * note stamped ahead of this clock stays in range. The lower bound is the
 * cutoff. ScanIndexForward false makes the first page the newest rows; a
 * short page is followed via LastEvaluatedKey.
 * Taking the newest `limit` per device is enough for the global top `limit`:
 * a row older than that cannot outrank `limit` newer rows from the same device.
 */
async function getRecentTelemetryEvents(
  deviceUids: string[],
  dataType: 'health' | 'mode_change',
  hours: number,
  limit: number
): Promise<Record<string, any>[]> {
  if (deviceUids.length === 0 || limit <= 0) return [];

  const cutoffTime = Date.now() - hours * 60 * 60 * 1000;
  const cutoffKey = `${dataType}#${cutoffTime}`;
  const endKey = `${dataType}#~`;
  const attributes = TELEMETRY_ATTRIBUTES[dataType];

  const perDevice = await mapWithConcurrency(
    deviceUids,
    TELEMETRY_QUERY_CONCURRENCY,
    (deviceUid) => queryTelemetryPartition(deviceUid, attributes, cutoffKey, endKey, limit)
  );

  return perDevice.flat();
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

async function queryTelemetryPartition(
  deviceUid: string,
  attributes: readonly string[],
  cutoffKey: string,
  endKey: string,
  limit: number
): Promise<Record<string, any>[]> {
  const fields = projectionFields(attributes);
  const items: Record<string, any>[] = [];
  let lastEvaluatedKey: Record<string, any> | undefined;
  const seenKeys = new Set<string>();

  // A 1MB page can return fewer items than Limit and still set
  // LastEvaluatedKey. Keep reading until the cap or the range ends.
  // A repeated key means the page did not advance.
  while (items.length < limit) {
    const command = new QueryCommand({
      TableName: TELEMETRY_TABLE,
      IndexName: 'event-type-index',
      KeyConditionExpression:
        'device_uid = :device_uid AND event_type_timestamp BETWEEN :start AND :end',
      ExpressionAttributeValues: {
        ':device_uid': deviceUid,
        ':start': cutoffKey,
        ':end': endKey,
      },
      ProjectionExpression: fields.ProjectionExpression,
      ExpressionAttributeNames: fields.ExpressionAttributeNames,
      ScanIndexForward: false,
      Limit: limit - items.length,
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

  return items.slice(0, limit);
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Math.min(Math.max(concurrency, 1), items.length);

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await fn(items[current]);
    }
  }

  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

async function getRecentCommands(hours: number, limit: number): Promise<any[]> {
  const cutoffTime = Date.now() - hours * 60 * 60 * 1000;
  const allItems: any[] = [];
  let lastEvaluatedKey: Record<string, any> | undefined;

  do {
    const command = new ScanCommand({
      TableName: COMMANDS_TABLE,
      FilterExpression: 'created_at > :cutoff',
      ExpressionAttributeValues: {
        ':cutoff': cutoffTime,
      },
      ExclusiveStartKey: lastEvaluatedKey,
    });

    const result = await docClient.send(command);
    allItems.push(...(result.Items || []));
    lastEvaluatedKey = result.LastEvaluatedKey;

    if (allItems.length >= limit * 2) break;
  } while (lastEvaluatedKey);

  return allItems.slice(0, limit * 2);
}

async function getRecentJourneys(hours: number, limit: number): Promise<any[]> {
  const cutoffTime = Date.now() - hours * 60 * 60 * 1000;
  const allItems: any[] = [];
  let lastEvaluatedKey: Record<string, any> | undefined;

  do {
    const command = new ScanCommand({
      TableName: JOURNEYS_TABLE,
      FilterExpression: 'start_time > :cutoff',
      ExpressionAttributeValues: {
        ':cutoff': cutoffTime,
      },
      ExclusiveStartKey: lastEvaluatedKey,
    });

    const result = await docClient.send(command);
    allItems.push(...(result.Items || []));
    lastEvaluatedKey = result.LastEvaluatedKey;

    if (allItems.length >= limit * 2) break;
  } while (lastEvaluatedKey);

  return allItems.slice(0, limit * 2);
}

async function getDevices(): Promise<any[]> {
  const allItems: any[] = [];
  let lastEvaluatedKey: Record<string, any> | undefined;
  const seenKeys = new Set<string>();

  for (;;) {
    const result = await docClient.send(new ScanCommand({
      TableName: DEVICES_TABLE,
      ProjectionExpression: 'device_uid, #name, serial_number',
      ExpressionAttributeNames: {
        '#name': 'name',
      },
      ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
    }));
    allItems.push(...(result.Items || []));

    if (!result.LastEvaluatedKey) break;
    const key = JSON.stringify(result.LastEvaluatedKey);
    if (seenKeys.has(key)) break;
    seenKeys.add(key);
    lastEvaluatedKey = result.LastEvaluatedKey;
  }

  return allItems;
}

async function getDeviceAliases(): Promise<any[]> {
  const allItems: any[] = [];
  let lastEvaluatedKey: Record<string, any> | undefined;
  const seenKeys = new Set<string>();

  for (;;) {
    const result = await docClient.send(new ScanCommand({
      TableName: DEVICE_ALIASES_TABLE,
      ProjectionExpression: 'serial_number, device_uid, previous_device_uids',
      ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
    }));
    allItems.push(...(result.Items || []));

    if (!result.LastEvaluatedKey) break;
    const key = JSON.stringify(result.LastEvaluatedKey);
    if (seenKeys.has(key)) break;
    seenKeys.add(key);
    lastEvaluatedKey = result.LastEvaluatedKey;
  }

  return allItems;
}

function addUid(uids: Set<string>, uid: unknown): void {
  if (typeof uid === 'string' && uid.length > 0) uids.add(uid);
}

function telemetryDeviceUids(devices: any[], aliases: any[]): string[] {
  const uids = new Set<string>();
  for (const device of devices) addUid(uids, device.device_uid);
  for (const alias of aliases) {
    addUid(uids, alias.device_uid);
    if (!Array.isArray(alias.previous_device_uids)) continue;
    for (const uid of alias.previous_device_uids) addUid(uids, uid);
  }
  return [...uids];
}

function deviceNamesByUid(devices: any[], aliases: any[]): Record<string, string> {
  const names: Record<string, string> = {};
  for (const device of devices) {
    if (typeof device.device_uid !== 'string' || device.device_uid.length === 0) continue;
    names[device.device_uid] = device.name || device.serial_number || device.device_uid;
  }

  for (const alias of aliases) {
    const currentUid = typeof alias.device_uid === 'string' ? alias.device_uid : '';
    const serial = typeof alias.serial_number === 'string' ? alias.serial_number : '';
    // A merged-away uid has no device row. Use the surviving device's name,
    // then the alias serial number.
    const currentName = (currentUid && names[currentUid]) || serial;
    if (!currentName) continue;
    if (currentUid && !names[currentUid]) names[currentUid] = currentName;
    if (!Array.isArray(alias.previous_device_uids)) continue;
    for (const uid of alias.previous_device_uids) {
      if (typeof uid === 'string' && uid.length > 0 && !names[uid]) {
        names[uid] = currentName;
      }
    }
  }

  return names;
}

function formatAlertMessage(alert: any): string {
  const alertLabels: Record<string, string> = {
    temp_high: 'High temperature alert',
    temp_low: 'Low temperature alert',
    humidity_high: 'High humidity alert',
    humidity_low: 'Low humidity alert',
    pressure_change: 'Pressure change alert',
    low_battery: 'Low battery alert',
    motion: 'Motion detected',
  };

  const label = alertLabels[alert.type] || alert.type;
  if (alert.value !== undefined) {
    return `${label}: ${alert.value.toFixed(1)}`;
  }
  return label;
}

function formatHealthMessage(event: any): string {
  const methodLabels: Record<string, string> = {
    dfu: 'Firmware update',
    boot: 'Device booted',
    reboot: 'Device rebooted',
    reset: 'Device reset',
    usb: 'USB connected',
    battery: 'Battery status update',
    sync: 'Sync completed',
    connected: 'Connected to network',
    disconnected: 'Disconnected from network',
  };

  const label = methodLabels[event.method] || event.method || 'Health event';
  if (event.text) {
    return `${label}: ${event.text}`;
  }
  return label;
}

function formatCommandMessage(cmd: any): string {
  const cmdLabels: Record<string, string> = {
    ping: 'Ping command',
    locate: 'Locate command',
    play_melody: 'Play melody command',
    test_audio: 'Test audio command',
    set_volume: 'Set volume command',
  };

  const label = cmdLabels[cmd.cmd] || cmd.cmd || 'Command';
  const statusLabels: Record<string, string> = {
    queued: 'queued',
    sent: 'sent',
    ok: 'acknowledged',
    error: 'failed',
    ignored: 'ignored',
  };

  const status = statusLabels[cmd.ack_status || cmd.status] || cmd.status;
  return `${label} ${status}`;
}

function formatJourneyEndMessage(journey: any): string {
  const distance = journey.total_distance || 0;
  const points = journey.point_count || 0;

  // Format distance in km or m
  let distanceStr: string;
  if (distance >= 1000) {
    distanceStr = `${(distance / 1000).toFixed(1)} km`;
  } else {
    distanceStr = `${Math.round(distance)} m`;
  }

  return `Journey ended: ${distanceStr}, ${points} points`;
}

function formatModeChangeMessage(change: any): string {
  const modeLabels: Record<string, string> = {
    demo: 'Demo',
    transit: 'Transit',
    storage: 'Storage',
    sleep: 'Sleep',
  };

  const prevLabel = modeLabels[change.previous_mode] || change.previous_mode;
  const newLabel = modeLabels[change.new_mode] || change.new_mode;

  return `Mode changed: ${prevLabel} → ${newLabel}`;
}
