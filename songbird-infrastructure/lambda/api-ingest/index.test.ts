/**
 * Tests for the Ingest API Lambda
 *
 * Tests event processing for all Notehub event types:
 * track.qo, _track.qo, _log.qo, _health.qo, _geolocate.qo,
 * alert.qo, command_ack.qo, _session.qo
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, PutCommand, UpdateCommand, QueryCommand, GetCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import type { APIGatewayProxyEvent } from 'aws-lambda';

// Mock the device-lookup module before importing handler
vi.mock('../shared/device-lookup', () => ({
  handleDeviceAlias: vi.fn().mockResolvedValue({ isNewDevice: false, isSwap: false }),
}));

import { handler } from './index';
import { handleDeviceAlias } from '../shared/device-lookup';

const ddbMock = mockClient(DynamoDBDocumentClient);
const snsMock = mockClient(SNSClient);
const secretsMock = mockClient(SecretsManagerClient);

// The shared secret the handler expects (returned by the mocked Secrets Manager).
const INGEST_SECRET = 'test-ingest-secret-value';
const INGEST_SECRET_HEADER = 'x-songbird-ingest-secret';

beforeEach(() => {
  ddbMock.reset();
  snsMock.reset();
  secretsMock.reset();
  vi.mocked(handleDeviceAlias).mockReset();
  vi.mocked(handleDeviceAlias).mockResolvedValue({ isNewDevice: false, isSwap: false });
  // Default: no existing device state, no unacknowledged alerts
  ddbMock.on(GetCommand).resolves({ Item: undefined });
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(DeleteCommand).resolves({});
  snsMock.on(PublishCommand).resolves({});
  // Secrets Manager returns the expected ingest shared secret.
  secretsMock.on(GetSecretValueCommand).resolves({ SecretString: INGEST_SECRET });
});

function makeEvent(body: any, headers: Record<string, string> = { [INGEST_SECRET_HEADER]: INGEST_SECRET }): APIGatewayProxyEvent {
  return {
    body: JSON.stringify(body),
    headers,
    multiValueHeaders: {},
    httpMethod: 'POST',
    isBase64Encoded: false,
    path: '/ingest',
    pathParameters: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    requestContext: {} as any,
    resource: '',
  };
}

function makeNotehubEvent(overrides: Record<string, any> = {}) {
  return {
    event: 'dev:1234#track.qo#1',
    session: 'session-1',
    best_id: 'dev:1234',
    device: 'dev:1234',
    sn: 'songbird01-bds',
    product: 'product:test',
    app: 'app:test',
    received: 1700000000,
    req: 'note.add',
    when: 1700000000,
    file: 'track.qo',
    body: {
      temp: 22.5,
      humidity: 45,
      pressure: 1013.25,
      mode: 'demo',
    },
    best_lat: 37.7749,
    best_lon: -122.4194,
    best_location_when: 1700000000,
    best_location_type: 'gps',
    ...overrides,
  };
}

describe('handler - shared-secret authentication (C2)', () => {
  it('rejects requests with no secret header (401) before any write', async () => {
    const event = makeEvent(makeNotehubEvent(), {}); // no secret header

    const result = await handler(event);

    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body).error).toBe('Unauthorized');
    // No DynamoDB writes should have occurred.
    expect(ddbMock.commandCalls(PutCommand).length).toBe(0);
    expect(ddbMock.commandCalls(UpdateCommand).length).toBe(0);
    expect(ddbMock.commandCalls(DeleteCommand).length).toBe(0);
    expect(ddbMock.commandCalls(GetCommand).length).toBe(0);
    expect(vi.mocked(handleDeviceAlias)).not.toHaveBeenCalled();
  });

  it('rejects requests with an incorrect secret (401)', async () => {
    const event = makeEvent(makeNotehubEvent(), { [INGEST_SECRET_HEADER]: 'wrong-secret' });

    const result = await handler(event);

    expect(result.statusCode).toBe(401);
    expect(ddbMock.commandCalls(PutCommand).length).toBe(0);
    expect(ddbMock.commandCalls(UpdateCommand).length).toBe(0);
    expect(ddbMock.commandCalls(DeleteCommand).length).toBe(0);
    expect(ddbMock.commandCalls(GetCommand).length).toBe(0);
    expect(vi.mocked(handleDeviceAlias)).not.toHaveBeenCalled();
  });

  it('accepts requests with the correct secret header', async () => {
    const event = makeEvent(makeNotehubEvent()); // default header includes correct secret

    const result = await handler(event);

    expect(result.statusCode).toBe(200);
  });

  it('accepts the secret header regardless of header casing', async () => {
    const event = makeEvent(makeNotehubEvent(), { 'X-Songbird-Ingest-Secret': INGEST_SECRET });

    const result = await handler(event);

    expect(result.statusCode).toBe(200);
  });
});

describe('handler - request validation', () => {
  it('returns 400 when body is missing', async () => {
    const event = makeEvent(null);
    event.body = null;

    const result = await handler(event);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toBe('Request body required');
  });

  it('returns 400 when serial number is missing', async () => {
    const event = makeEvent(makeNotehubEvent({ sn: '' }));

    const result = await handler(event);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toContain('Serial number');
  });

  it('returns 400 when serial number is whitespace', async () => {
    const event = makeEvent(makeNotehubEvent({ sn: '   ' }));

    const result = await handler(event);
    expect(result.statusCode).toBe(400);
  });

  it('returns 200 for valid track.qo event', async () => {
    const event = makeEvent(makeNotehubEvent());

    const result = await handler(event);
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).status).toBe('ok');
  });
});

// IngestFunction timeout is 30s (lib/api-construct.ts). The claim lease is that
// timeout plus a 30s margin. Tests assert the handler uses this value rather
// than importing it, so a silent lease change fails here.
const EXPECTED_CLAIM_LEASE_MS = 30_000 + 30_000;
const IDEMPOTENCY_TTL_SECONDS = 7 * 24 * 60 * 60;

function conditionalCheckFailed(): Error {
  const error: any = new Error('The conditional request failed');
  error.name = 'ConditionalCheckFailedException';
  return error;
}

function dataPuts() {
  return ddbMock.commandCalls(PutCommand).filter(
    c => c.args[0].input.TableName !== process.env.IDEMPOTENCY_TABLE
  );
}

function loggedText(
  ...spies: Array<{ mock: { calls: unknown[][] } }>
): string {
  return spies
    .flatMap((spy) => spy.mock.calls)
    .map((args) =>
      args
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part instanceof Error) return `${part.name}: ${part.message}`;
          try {
            return JSON.stringify(part);
          } catch {
            return String(part);
          }
        })
        .join(' ')
    )
    .join('\n');
}

/**
 * In-memory idempotency table. The conditional put matches the handler:
 * succeed when the id is absent, or when the row is pending and claimedAt is
 * older than :staleCutoff. Complete and fresh-pending rows reject the put.
 */
function installIdempotencyStore(options?: {
  initial?: Record<string, any> | null;
  failComplete?: boolean;
  failDelete?: boolean;
  onDataUpdate?: (input: any) => unknown;
}) {
  const items = new Map<string, Record<string, any>>();
  if (options?.initial?.event_id) {
    items.set(options.initial.event_id, { ...options.initial });
  }

  ddbMock.on(PutCommand).callsFake((input: any) => {
    if (input.TableName !== process.env.IDEMPOTENCY_TABLE) {
      return Promise.resolve({});
    }
    const existing = items.get(input.Item.event_id);
    const values = input.ExpressionAttributeValues ?? {};
    const allowed =
      !existing ||
      (existing.status === values[':pending'] && existing.claimedAt < values[':staleCutoff']);
    if (!allowed) {
      return Promise.reject(conditionalCheckFailed());
    }
    items.set(input.Item.event_id, { ...input.Item });
    return Promise.resolve({});
  });

  ddbMock.on(GetCommand).callsFake((input: any) => {
    if (input.TableName === process.env.IDEMPOTENCY_TABLE) {
      const item = items.get(input.Key.event_id);
      return Promise.resolve({ Item: item ? { ...item } : undefined });
    }
    return Promise.resolve({ Item: undefined });
  });

  ddbMock.on(UpdateCommand).callsFake((input: any) => {
    if (input.TableName !== process.env.IDEMPOTENCY_TABLE) {
      if (options?.onDataUpdate) {
        return options.onDataUpdate(input);
      }
      return Promise.resolve({});
    }
    if (options?.failComplete) {
      return Promise.reject(new Error('complete failed'));
    }
    const existing = items.get(input.Key.event_id);
    const values = input.ExpressionAttributeValues ?? {};
    if (
      !existing ||
      existing.status !== values[':pending'] ||
      existing.claimedAt !== values[':claimedAt']
    ) {
      return Promise.reject(conditionalCheckFailed());
    }
    existing.status = values[':complete'];
    existing.completedAt = values[':now'];
    return Promise.resolve({});
  });

  ddbMock.on(DeleteCommand).callsFake((input: any) => {
    if (input.TableName !== process.env.IDEMPOTENCY_TABLE) {
      return Promise.resolve({});
    }
    if (options?.failDelete) {
      return Promise.reject(new Error('delete failed'));
    }
    const existing = items.get(input.Key.event_id);
    const values = input.ExpressionAttributeValues ?? {};
    if (
      !existing ||
      existing.status !== values[':pending'] ||
      existing.claimedAt !== values[':claimedAt']
    ) {
      return Promise.reject(conditionalCheckFailed());
    }
    items.delete(input.Key.event_id);
    return Promise.resolve({});
  });

  return items;
}

describe('handler - idempotency (H9)', () => {
  it('claims the Notehub event id as pending with a lease the timeout cannot outlive', async () => {
    const event = makeEvent(makeNotehubEvent({ event: 'dev:1234#track.qo#42' }));
    const result = await handler(event);

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).status).toBe('ok');

    const claim = ddbMock.commandCalls(PutCommand).find(
      c => c.args[0].input.TableName === process.env.IDEMPOTENCY_TABLE
    );
    expect(claim).toBeDefined();
    const item = claim!.args[0].input.Item!;
    expect(item.event_id).toBe('dev:1234#track.qo#42');
    expect(item.status).toBe('pending');
    expect(item.ttl).toBe(Math.floor(item.claimedAt / 1000) + IDEMPOTENCY_TTL_SECONDS);
    expect(claim!.args[0].input.ConditionExpression).toBe(
      'attribute_not_exists(event_id) OR (#status = :pending AND claimedAt < :staleCutoff)'
    );
    expect(claim!.args[0].input.ExpressionAttributeNames).toEqual({ '#status': 'status' });
    expect(claim!.args[0].input.ExpressionAttributeValues[':pending']).toBe('pending');
    expect(item.claimedAt - claim!.args[0].input.ExpressionAttributeValues[':staleCutoff'])
      .toBe(EXPECTED_CLAIM_LEASE_MS);

    const complete = ddbMock.commandCalls(UpdateCommand).find(
      c => c.args[0].input.TableName === process.env.IDEMPOTENCY_TABLE
    );
    expect(complete).toBeDefined();
    expect(complete!.args[0].input.UpdateExpression).toContain('#status = :complete');
    expect(complete!.args[0].input.ExpressionAttributeValues[':complete']).toBe('complete');
    expect(complete!.args[0].input.ExpressionAttributeValues[':claimedAt']).toBe(item.claimedAt);
    expect(complete!.args[0].input.ConditionExpression).toContain('#status = :pending');
    expect(complete!.args[0].input.ConditionExpression).toContain('claimedAt = :claimedAt');
  });

  it('returns 500 when a write fails after the claim, then reprocesses on retry', async () => {
    const items = installIdempotencyStore();
    vi.mocked(handleDeviceAlias).mockRejectedValueOnce(new Error('alias failed'));

    const event = makeEvent(makeNotehubEvent({ event: 'dev:1234#track.qo#fail' }));
    const first = await handler(event);

    expect(first.statusCode).toBe(500);
    expect(dataPuts()).toHaveLength(0);
    expect(items.has('dev:1234#track.qo#fail')).toBe(false);

    const release = ddbMock.commandCalls(DeleteCommand).find(
      c => c.args[0].input.TableName === process.env.IDEMPOTENCY_TABLE
    );
    expect(release).toBeDefined();
    expect(release!.args[0].input.ConditionExpression).toBe(
      '#status = :pending AND claimedAt = :claimedAt'
    );
    expect(release!.args[0].input.ExpressionAttributeValues[':pending']).toBe('pending');
    expect(release!.args[0].input.Key).toEqual({ event_id: 'dev:1234#track.qo#fail' });

    const second = await handler(event);
    expect(second.statusCode).toBe(200);
    expect(JSON.parse(second.body).status).toBe('ok');
    expect(dataPuts().length).toBeGreaterThan(0);
    expect(items.get('dev:1234#track.qo#fail')?.status).toBe('complete');
  });

  it('still returns 500 when releasing the pending claim fails', async () => {
    const items = installIdempotencyStore({ failDelete: true });
    vi.mocked(handleDeviceAlias).mockRejectedValueOnce(new Error('alias failed'));

    const event = makeEvent(makeNotehubEvent({ event: 'dev:1234#track.qo#release-fail' }));
    const result = await handler(event);

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).error).toBe('Internal server error');
    expect(items.get('dev:1234#track.qo#release-fail')?.status).toBe('pending');
    expect(dataPuts()).toHaveLength(0);
  });

  it('acks a completed duplicate with 200 and does not write', async () => {
    const eventId = 'dev:1234#track.qo#done';
    installIdempotencyStore({
      initial: {
        event_id: eventId,
        status: 'complete',
        claimedAt: Date.now() - 10_000,
        ttl: Math.floor(Date.now() / 1000) + IDEMPOTENCY_TTL_SECONDS,
      },
    });

    const result = await handler(makeEvent(makeNotehubEvent({ event: eventId })));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ status: 'duplicate', event: eventId });
    expect(dataPuts()).toHaveLength(0);
    expect(vi.mocked(handleDeviceAlias)).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  it('returns 409 for a fresh pending claim and does not write', async () => {
    const eventId = 'dev:1234#track.qo#inflight';
    installIdempotencyStore({
      initial: {
        event_id: eventId,
        status: 'pending',
        claimedAt: Date.now(),
        ttl: Math.floor(Date.now() / 1000) + IDEMPOTENCY_TTL_SECONDS,
      },
    });

    const result = await handler(makeEvent(makeNotehubEvent({ event: eventId })));

    expect(result.statusCode).toBe(409);
    expect(result.statusCode).toBeGreaterThanOrEqual(400);
    expect(JSON.parse(result.body)).toEqual({ status: 'in_flight', event: eventId });
    expect(dataPuts()).toHaveLength(0);
    expect(vi.mocked(handleDeviceAlias)).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  it('does not ack 200 when the conditional check fails and the row is gone', async () => {
    ddbMock.on(PutCommand).callsFake((input: any) => {
      if (input.TableName === process.env.IDEMPOTENCY_TABLE) {
        return Promise.reject(conditionalCheckFailed());
      }
      return Promise.resolve({});
    });

    const result = await handler(makeEvent(makeNotehubEvent({ event: 'dev:1234#track.qo#missing' })));

    expect(result.statusCode).toBe(409);
    expect(JSON.parse(result.body).status).toBe('in_flight');
    expect(dataPuts()).toHaveLength(0);
    expect(vi.mocked(handleDeviceAlias)).not.toHaveBeenCalled();
  });

  it('reprocesses a stale pending claim', async () => {
    const eventId = 'dev:1234#track.qo#stale';
    const items = installIdempotencyStore({
      initial: {
        event_id: eventId,
        status: 'pending',
        claimedAt: Date.now() - EXPECTED_CLAIM_LEASE_MS - 5_000,
        ttl: Math.floor(Date.now() / 1000) + IDEMPOTENCY_TTL_SECONDS,
      },
    });

    const result = await handler(makeEvent(makeNotehubEvent({ event: eventId })));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).status).toBe('ok');
    expect(dataPuts().length).toBeGreaterThan(0);
    expect(vi.mocked(handleDeviceAlias)).toHaveBeenCalled();
    expect(items.get(eventId)?.status).toBe('complete');
    expect(items.get(eventId)?.claimedAt).toBeGreaterThan(Date.now() - EXPECTED_CLAIM_LEASE_MS);
  });

  it('still returns 200 when marking the claim complete fails', async () => {
    const eventId = 'dev:1234#track.qo#complete-fail';
    const items = installIdempotencyStore({ failComplete: true });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const result = await handler(makeEvent(makeNotehubEvent({ event: eventId })));

      expect(result.statusCode).toBe(200);
      expect(JSON.parse(result.body).status).toBe('ok');
      expect(dataPuts().length).toBeGreaterThan(0);
      expect(items.get(eventId)?.status).toBe('pending');
      expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
      expect(errSpy.mock.calls.some(call => String(call[0]).includes('not marked complete'))).toBe(true);

      const writesAfterFirst = dataPuts().length;
      const retry = await handler(makeEvent(makeNotehubEvent({ event: eventId })));
      expect(retry.statusCode).toBe(409);
      expect(JSON.parse(retry.body).status).toBe('in_flight');
      expect(dataPuts()).toHaveLength(writesAfterFirst);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('returns 200 (ignored) for permanently-malformed JSON input', async () => {
    const event = makeEvent(null);
    event.body = '{ not valid json';

    const result = await handler(event);
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).status).toBe('ignored');
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  it('redacts secrets in request and event logs while claiming and completing the event', async () => {
    const eventId = 'dev:1234#track.qo#redact';
    const wifiPassword = 'wifi-password-should-not-log';
    const wifiSsid = 'office-ssid-should-not-log';
    const bodyPassword = 'body-password-should-not-log';
    const mapboxToken = 'pk.abcdefghijklmnopqrst.uvwxyz1234';
    const bearer = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.ingest-jwt-should-not-log';
    const items = installIdempotencyStore();

    const event = makeEvent(
      makeNotehubEvent({
        event: eventId,
        body: {
          temp: 22.5,
          humidity: 45,
          pressure: 1013.25,
          mode: 'demo',
          password: bodyPassword,
          _wifi: [wifiSsid, wifiPassword],
          note: `see map ${mapboxToken}`,
        },
      }),
      {
        [INGEST_SECRET_HEADER]: INGEST_SECRET,
        Authorization: `Bearer ${bearer}`,
      },
    );

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await handler(event);

      expect(result.statusCode).toBe(200);
      expect(JSON.parse(result.body).status).toBe('ok');
      expect(items.get(eventId)?.status).toBe('complete');
      expect(dataPuts().length).toBeGreaterThan(0);

      const logged = loggedText(logSpy, errSpy);
      expect(logged).toContain('Ingest request:');
      expect(logged).toContain('Processing Notehub event:');
      expect(logged).toContain('songbird01-bds');
      expect(logged).toContain('track.qo');
      expect(logged).toContain('demo');
      expect(logged).toContain('[REDACTED]');
      expect(logged).not.toContain(INGEST_SECRET);
      expect(logged).not.toContain(bearer);
      expect(logged).not.toContain(bodyPassword);
      expect(logged).not.toContain(wifiPassword);
      expect(logged).not.toContain(wifiSsid);
      expect(logged).not.toContain(mapboxToken);
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});

describe('handler - device alias handling', () => {
  it('calls handleDeviceAlias with serial and device_uid', async () => {
    const event = makeEvent(makeNotehubEvent());

    await handler(event);

    expect(handleDeviceAlias).toHaveBeenCalledWith('songbird01-bds', 'dev:1234');
  });

  it('writes swap event when Notecard swap is detected', async () => {
    vi.mocked(handleDeviceAlias).mockResolvedValue({
      isNewDevice: false,
      isSwap: true,
      oldDeviceUid: 'dev:old',
    });

    const event = makeEvent(makeNotehubEvent());
    await handler(event);

    // Should write a notecard_swap telemetry record
    const putCalls = ddbMock.commandCalls(PutCommand);
    const swapRecord = putCalls.find(
      c => c.args[0].input.Item?.data_type === 'notecard_swap'
    );
    expect(swapRecord).toBeDefined();
    expect(swapRecord!.args[0].input.Item?.old_device_uid).toBe('dev:old');
    expect(swapRecord!.args[0].input.Item?.new_device_uid).toBe('dev:1234');
  });
});

describe('handler - track.qo events', () => {
  it('writes telemetry record with sensor data', async () => {
    const event = makeEvent(makeNotehubEvent());

    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const telemetryRecord = putCalls.find(
      c => c.args[0].input.Item?.data_type === 'telemetry'
    );
    expect(telemetryRecord).toBeDefined();
    const item = telemetryRecord!.args[0].input.Item!;
    expect(item.temperature).toBe(22.5);
    expect(item.humidity).toBe(45);
    expect(item.pressure).toBe(1013.25);
    expect(item.device_uid).toBe('dev:1234');
  });

  it('writes location history when location is present', async () => {
    const event = makeEvent(makeNotehubEvent());

    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const locationRecord = putCalls.find(
      c => c.args[0].input.TableName === process.env.LOCATIONS_TABLE
    );
    expect(locationRecord).toBeDefined();
    expect(locationRecord!.args[0].input.Item?.latitude).toBe(37.7749);
    expect(locationRecord!.args[0].input.Item?.longitude).toBe(-122.4194);
  });

  it('updates device metadata', async () => {
    const event = makeEvent(makeNotehubEvent());

    await handler(event);

    const updateCalls = ddbMock.commandCalls(UpdateCommand);
    expect(updateCalls.length).toBeGreaterThan(0);

    // Find the device metadata update (to DEVICES_TABLE)
    const deviceUpdate = updateCalls.find(
      c => c.args[0].input.TableName === process.env.DEVICES_TABLE
    );
    expect(deviceUpdate).toBeDefined();
  });

  it('checks GPS power save alert when gps_power_saving is true', async () => {
    const notehubEvent = makeNotehubEvent({
      body: { temp: 22, humidity: 45, pressure: 1013, gps_power_saving: true },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    // Should check device state for gps_power_saving
    const getCalls = ddbMock.commandCalls(GetCommand);
    const gpsPowerSaveCheck = getCalls.find(
      c => c.args[0].input.ProjectionExpression === 'gps_power_saving'
    );
    expect(gpsPowerSaveCheck).toBeDefined();
  });
});

describe('handler - _track.qo events (GPS tracking)', () => {
  it('writes tracking event with GPS data', async () => {
    const notehubEvent = makeNotehubEvent({
      file: '_track.qo',
      body: {
        velocity: 15.5,
        bearing: 180,
        distance: 500,
        dop: 1.2,
        journey: 1700000000,
        jcount: 5,
      },
      where_when: 1700000100,
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const trackingRecord = putCalls.find(
      c => c.args[0].input.Item?.data_type === 'tracking'
    );
    expect(trackingRecord).toBeDefined();
    const item = trackingRecord!.args[0].input.Item!;
    expect(item.velocity).toBe(15.5);
    expect(item.bearing).toBe(180);
    expect(item.journey_id).toBe(1700000000);
  });

  it('uses where_when timestamp for _track.qo events', async () => {
    const notehubEvent = makeNotehubEvent({
      file: '_track.qo',
      when: 1700000000,
      where_when: 1700000100,
      body: { journey: 1700000000, jcount: 1, velocity: 10 },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const trackingRecord = putCalls.find(
      c => c.args[0].input.Item?.data_type === 'tracking'
    );
    // Timestamp should be where_when * 1000
    expect(trackingRecord!.args[0].input.Item?.timestamp).toBe(1700000100 * 1000);
  });

  it('creates journey on jcount === 1', async () => {
    const notehubEvent = makeNotehubEvent({
      file: '_track.qo',
      body: { journey: 1700000000, jcount: 1, velocity: 10 },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    // Should query for previous active journey to mark completed
    const queryCalls = ddbMock.commandCalls(QueryCommand);
    const journeyQuery = queryCalls.find(
      c => c.args[0].input.TableName === process.env.JOURNEYS_TABLE
    );
    expect(journeyQuery).toBeDefined();
  });

  it('detects no-sat status and creates alert', async () => {
    // No existing device state or unacknowledged alerts
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const notehubEvent = makeNotehubEvent({
      file: '_track.qo',
      status: 'no-sat',
      body: { journey: 1700000000, jcount: 1 },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const alertRecord = putCalls.find(
      c => c.args[0].input.Item?.type === 'gps_no_sat'
    );
    expect(alertRecord).toBeDefined();
  });
});

describe('handler - journey time monotonicity', () => {
  // Journey rows store Unix milliseconds. where_when and the journey id are seconds.
  const journeyId = 1700000000;
  const startSeedMs = journeyId * 1000;

  function trackPoint(options: {
    eventId: string;
    jcount: number;
    whereWhen: number;
    distance?: number;
  }) {
    return makeEvent(makeNotehubEvent({
      event: options.eventId,
      file: '_track.qo',
      when: 1700000300,
      where_when: options.whereWhen,
      body: {
        journey: journeyId,
        jcount: options.jcount,
        velocity: 10,
        distance: options.distance ?? 0,
      },
    }));
  }

  function journeyUpdates() {
    return ddbMock.commandCalls(UpdateCommand).filter(
      (call) => call.args[0].input.TableName === process.env.JOURNEYS_TABLE
    );
  }

  it('does not move end_time backward when an earlier point arrives later', async () => {
    const laterMs = 1700000200 * 1000;
    const earlierMs = 1700000050 * 1000;
    let storedEnd: number | undefined;

    ddbMock.on(UpdateCommand).callsFake(async (input) => {
      if (input.TableName !== process.env.JOURNEYS_TABLE) {
        return {};
      }
      const values = input.ExpressionAttributeValues ?? {};
      const condition = input.ConditionExpression ?? '';
      if (condition.includes('#end_time')) {
        const next = values[':t'];
        // attribute_not_exists(end_time) OR end_time < :t
        if (storedEnd !== undefined && !(storedEnd < next)) {
          return Promise.reject(conditionalCheckFailed());
        }
        storedEnd = next;
        return {};
      }
      // The pre-fix upsert assigned end_time unconditionally.
      if (values[':end_time'] !== undefined) {
        storedEnd = values[':end_time'];
      }
      return {};
    });

    const later = await handler(trackPoint({
      eventId: 'evt-later',
      jcount: 4,
      whereWhen: 1700000200,
    }));
    expect(later.statusCode).toBe(200);
    expect(storedEnd).toBe(laterMs);

    const earlier = await handler(trackPoint({
      eventId: 'evt-earlier',
      jcount: 7,
      whereWhen: 1700000050,
      distance: 12.5,
    }));
    expect(earlier.statusCode).toBe(200);
    expect(storedEnd).toBe(laterMs);

    const backwardWrites = journeyUpdates().filter((call) => {
      const values = call.args[0].input.ExpressionAttributeValues ?? {};
      return values[':t'] === earlierMs || values[':end_time'] === earlierMs;
    });
    expect(backwardWrites.length).toBeGreaterThan(0);
    for (const call of backwardWrites) {
      expect(call.args[0].input.ConditionExpression).toBe(
        'attribute_not_exists(#end_time) OR #end_time < :t'
      );
      expect(call.args[0].input.ExpressionAttributeValues?.[':t']).toBe(earlierMs);
    }

    const pointUpdate = journeyUpdates().find(
      (call) => call.args[0].input.ExpressionAttributeValues?.[':point_count'] === 7
    );
    expect(pointUpdate).toBeDefined();
    expect(pointUpdate!.args[0].input.ConditionExpression).toBeUndefined();
    expect(pointUpdate!.args[0].input.UpdateExpression).not.toContain('#end_time');
    expect(pointUpdate!.args[0].input.UpdateExpression).toContain('#total_distance');
    expect(pointUpdate!.args[0].input.ExpressionAttributeValues?.[':distance']).toBe(12.5);
  });

  it('extends start_time backward for an earlier point and does not move it forward', async () => {
    const earlierMs = 1699999900 * 1000;
    const laterMs = 1700000500 * 1000;

    const earlier = await handler(trackPoint({
      eventId: 'evt-start-earlier',
      jcount: 1,
      whereWhen: 1699999900,
    }));
    expect(earlier.statusCode).toBe(200);

    const retreat = journeyUpdates().find((call) =>
      (call.args[0].input.ConditionExpression ?? '').includes('#start_time')
    );
    expect(retreat).toBeDefined();
    expect(retreat!.args[0].input.ConditionExpression).toBe(
      'attribute_not_exists(#start_time) OR #start_time > :t'
    );
    expect(retreat!.args[0].input.ExpressionAttributeValues?.[':t']).toBe(earlierMs);

    const seed = journeyUpdates().find((call) =>
      (call.args[0].input.UpdateExpression ?? '').includes('if_not_exists(#start_time')
    );
    expect(seed!.args[0].input.ExpressionAttributeValues?.[':start_time']).toBe(startSeedMs);

    ddbMock.resetHistory();

    const later = await handler(trackPoint({
      eventId: 'evt-start-later',
      jcount: 2,
      whereWhen: 1700000500,
    }));
    expect(later.statusCode).toBe(200);

    for (const call of journeyUpdates()) {
      const input = call.args[0].input;
      const condition = input.ConditionExpression ?? '';
      expect(condition).not.toContain('#start_time');
      if (input.ExpressionAttributeValues?.[':start_time'] !== undefined) {
        expect(input.ExpressionAttributeValues[':start_time']).toBe(startSeedMs);
      }
      if (input.ExpressionAttributeValues?.[':t'] !== undefined) {
        expect(input.ExpressionAttributeValues[':t']).toBe(laterMs);
        expect(condition).toBe('attribute_not_exists(#end_time) OR #end_time < :t');
      }
    }
  });

  it('sets end_time on the first write when the attribute is missing', async () => {
    const whereWhen = 1700000100;
    const result = await handler(trackPoint({
      eventId: 'evt-first',
      jcount: 1,
      whereWhen,
    }));
    expect(result.statusCode).toBe(200);

    const endUpdate = journeyUpdates().find((call) =>
      (call.args[0].input.ConditionExpression ?? '').includes('#end_time')
    );
    expect(endUpdate).toBeDefined();
    expect(endUpdate!.args[0].input.UpdateExpression).toBe('SET #end_time = :t');
    expect(endUpdate!.args[0].input.ConditionExpression).toBe(
      'attribute_not_exists(#end_time) OR #end_time < :t'
    );
    // Milliseconds, matching start_time (journey id × 1000) and telemetry rows.
    expect(endUpdate!.args[0].input.ExpressionAttributeValues?.[':t']).toBe(whereWhen * 1000);
    expect(endUpdate!.args[0].input.ExpressionAttributeValues?.[':t']).not.toBe(whereWhen);

    const stats = journeyUpdates().find((call) =>
      (call.args[0].input.UpdateExpression ?? '').includes('#point_count')
    );
    expect(stats!.args[0].input.UpdateExpression).not.toContain('#end_time');
    expect(stats!.args[0].input.ExpressionAttributeValues?.[':end_time']).toBeUndefined();
  });

  it('completes the claim when the end_time condition fails', async () => {
    const eventId = 'evt-end-condition';
    const items = installIdempotencyStore({
      onDataUpdate: (input) => {
        if (
          input.TableName === process.env.JOURNEYS_TABLE &&
          String(input.ConditionExpression ?? '').includes('#end_time')
        ) {
          return Promise.reject(conditionalCheckFailed());
        }
        return Promise.resolve({});
      },
    });

    const result = await handler(trackPoint({
      eventId,
      jcount: 3,
      whereWhen: 1700000100,
    }));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).status).toBe('ok');
    expect(items.get(eventId)?.status).toBe('complete');
    const releases = ddbMock.commandCalls(DeleteCommand).filter(
      (call) => call.args[0].input.TableName === process.env.IDEMPOTENCY_TABLE
    );
    expect(releases).toHaveLength(0);
  });

  it('releases the claim and returns 500 when a journey timestamp update fails', async () => {
    const eventId = 'evt-end-throttle';
    const items = installIdempotencyStore({
      onDataUpdate: (input) => {
        if (
          input.TableName === process.env.JOURNEYS_TABLE &&
          String(input.ConditionExpression ?? '').includes('#end_time')
        ) {
          const error = new Error('provisioned throughput exceeded');
          error.name = 'ProvisionedThroughputExceededException';
          return Promise.reject(error);
        }
        return Promise.resolve({});
      },
    });

    const result = await handler(trackPoint({
      eventId,
      jcount: 3,
      whereWhen: 1700000100,
    }));

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).error).toBe('Internal server error');
    expect(items.has(eventId)).toBe(false);
  });
});

describe('handler - _log.qo events (power telemetry)', () => {
  it('writes power telemetry for battery-powered devices', async () => {
    const notehubEvent = makeNotehubEvent({
      file: '_log.qo',
      body: { voltage: 3.8, milliamp_hours: 150 },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const powerRecord = putCalls.find(
      c => c.args[0].input.Item?.data_type === 'power'
    );
    expect(powerRecord).toBeDefined();
    expect(powerRecord!.args[0].input.Item?.mojo_voltage).toBe(3.8);
    expect(powerRecord!.args[0].input.Item?.milliamp_hours).toBe(150);
  });

  it('skips power telemetry for USB-powered devices', async () => {
    const notehubEvent = makeNotehubEvent({
      file: '_log.qo',
      body: { voltage_mode: 'usb', voltage: 5.0 },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const powerRecord = putCalls.find(
      c => c.args[0].input.Item?.data_type === 'power'
    );
    expect(powerRecord).toBeUndefined();
  });
});

describe('handler - _health.qo events', () => {
  it('writes health event record', async () => {
    const notehubEvent = makeNotehubEvent({
      file: '_health.qo',
      body: { voltage: 3.5, text: 'device started', method: 'normal' },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const healthRecord = putCalls.find(
      c => c.args[0].input.Item?.data_type === 'health'
    );
    expect(healthRecord).toBeDefined();
    expect(healthRecord!.args[0].input.Item?.voltage).toBe(3.5);
    expect(healthRecord!.args[0].input.Item?.method).toBe('normal');
  });

  it('creates low battery alert when voltage < 3.0 and restarted', async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const notehubEvent = makeNotehubEvent({
      file: '_health.qo',
      body: { voltage: 2.8, text: 'device restarted due to low power' },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const lowBatteryAlert = putCalls.find(
      c => c.args[0].input.Item?.type === 'low_battery'
    );
    expect(lowBatteryAlert).toBeDefined();
    expect(lowBatteryAlert!.args[0].input.Item?.message).toBe(
      'Device restarted due to low battery (2.80V)'
    );

    // Should also publish to SNS
    const snsCalls = snsMock.commandCalls(PublishCommand);
    const lowBatterySnS = snsCalls.find(
      c => c.args[0].input.MessageAttributes?.alert_type?.StringValue === 'low_battery'
    );
    expect(lowBatterySnS).toBeDefined();
  });

  it('does NOT create low battery alert when voltage >= 3.0', async () => {
    const notehubEvent = makeNotehubEvent({
      file: '_health.qo',
      body: { voltage: 3.5, text: 'device restarted' },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const lowBatteryAlert = putCalls.find(
      c => c.args[0].input.Item?.type === 'low_battery'
    );
    expect(lowBatteryAlert).toBeUndefined();
  });

  it('does NOT create low battery alert when text does not include restarted', async () => {
    const notehubEvent = makeNotehubEvent({
      file: '_health.qo',
      body: { voltage: 2.5, text: 'normal operation' },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const lowBatteryAlert = putCalls.find(
      c => c.args[0].input.Item?.type === 'low_battery'
    );
    expect(lowBatteryAlert).toBeUndefined();
  });

  it('skips duplicate low battery alert when unacknowledged exists', async () => {
    // Return an existing unacknowledged alert
    ddbMock.on(QueryCommand).resolves({
      Items: [{ alert_id: 'existing', type: 'low_battery', acknowledged: 'false' }],
    });

    const notehubEvent = makeNotehubEvent({
      file: '_health.qo',
      body: { voltage: 2.5, text: 'device restarted' },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const lowBatteryAlert = putCalls.find(
      c => c.args[0].input.Item?.type === 'low_battery'
    );
    expect(lowBatteryAlert).toBeUndefined();
  });
});

describe('handler - app health.qo events (firmware-emitted)', () => {
  it('persists a firmware health note (not dropped)', async () => {
    const notehubEvent = makeNotehubEvent({
      file: 'health.qo',
      body: {
        firmware: '1.2.3',
        uptime_sec: 3600,
        boot_count: 5,
        last_gps_fix_sec: 120,
        sensor_errors: 0,
        notecard_errors: 1,
      },
    });

    const result = await handler(makeEvent(notehubEvent));
    expect(result.statusCode).toBe(200);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const rec = putCalls.find(
      c => c.args[0].input.Item?.data_type === 'app_health'
    );
    expect(rec).toBeDefined();
    expect(rec!.args[0].input.Item?.firmware).toBe('1.2.3');
    expect(rec!.args[0].input.Item?.boot_count).toBe(5);
    expect(rec!.args[0].input.Item?.notecard_errors).toBe(1);
    // A plain health note must not be recorded as a shutdown
    expect(rec!.args[0].input.Item?.shutdown_reason).toBeUndefined();
  });

  it('persists a shutdown note distinctly from firmware health', async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const notehubEvent = makeNotehubEvent({
      file: 'health.qo',
      body: { shutdown: 'pvd_brownout', voltage: 2.85, uptime_sec: 42 },
    });

    const result = await handler(makeEvent(notehubEvent));
    expect(result.statusCode).toBe(200);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const rec = putCalls.find(
      c => c.args[0].input.Item?.data_type === 'shutdown'
    );
    expect(rec).toBeDefined();
    expect(rec!.args[0].input.Item?.shutdown_reason).toBe('pvd_brownout');
    expect(rec!.args[0].input.Item?.voltage).toBe(2.85);
  });

  it('raises a low battery alert on a brownout shutdown note', async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const notehubEvent = makeNotehubEvent({
      file: 'health.qo',
      body: { shutdown: 'pvd_brownout', voltage: 2.85 },
    });

    await handler(makeEvent(notehubEvent));

    const putCalls = ddbMock.commandCalls(PutCommand);
    const alert = putCalls.find(
      c => c.args[0].input.Item?.type === 'low_battery'
    );
    expect(alert).toBeDefined();
  });

  it('words a brownout alert as a shutdown and includes the reported voltage', async () => {
    const notehubEvent = makeNotehubEvent({
      file: 'health.qo',
      body: { shutdown: 'pvd_brownout', voltage: 2.85 },
    });

    await handler(makeEvent(notehubEvent));

    const alert = ddbMock.commandCalls(PutCommand).find(
      c => c.args[0].input.Item?.type === 'low_battery'
    );
    expect(alert).toBeDefined();
    expect(alert!.args[0].input.Item?.message).toBe(
      'Device shut down due to low battery (2.85V)'
    );
    expect(String(alert!.args[0].input.Item?.message)).not.toContain('undefined');
    expect(String(alert!.args[0].input.Item?.message)).not.toContain('restarted');

    const sns = snsMock.commandCalls(PublishCommand).find(
      c => c.args[0].input.MessageAttributes?.alert_type?.StringValue === 'low_battery'
    );
    expect(sns).toBeDefined();
    const published = JSON.parse(sns!.args[0].input.Message!);
    expect(published.message).toBe('Device shut down due to low battery (2.85V)');
    expect(sns!.args[0].input.Message).not.toContain('undefinedV');
  });

  it('words a brownout with no voltage as unknown and never undefinedV', async () => {
    const notehubEvent = makeNotehubEvent({
      file: 'health.qo',
      body: { shutdown: 'pvd_brownout', uptime_sec: 9 },
    });

    await handler(makeEvent(notehubEvent));

    const alert = ddbMock.commandCalls(PutCommand).find(
      c => c.args[0].input.Item?.type === 'low_battery'
    );
    expect(alert).toBeDefined();
    expect(alert!.args[0].input.Item?.message).toBe(
      'Device shut down due to low battery (voltage unknown)'
    );
    expect(String(alert!.args[0].input.Item?.message)).not.toContain('undefined');

    const sns = snsMock.commandCalls(PublishCommand).find(
      c => c.args[0].input.MessageAttributes?.alert_type?.StringValue === 'low_battery'
    );
    expect(sns).toBeDefined();
    const published = JSON.parse(sns!.args[0].input.Message!);
    expect(published.message).toBe('Device shut down due to low battery (voltage unknown)');
    expect(sns!.args[0].input.Message).not.toContain('undefinedV');
  });

  it('does NOT raise a low battery alert for a firmware health note', async () => {
    const notehubEvent = makeNotehubEvent({
      file: 'health.qo',
      body: { firmware: '1.2.3', boot_count: 5 },
    });

    await handler(makeEvent(notehubEvent));

    const putCalls = ddbMock.commandCalls(PutCommand);
    const alert = putCalls.find(
      c => c.args[0].input.Item?.type === 'low_battery'
    );
    expect(alert).toBeUndefined();
  });
});

describe('handler - _geolocate.qo events', () => {
  it('writes location event for triangulation results', async () => {
    const notehubEvent = makeNotehubEvent({
      file: '_geolocate.qo',
      body: {},
      tri_lat: 37.77,
      tri_lon: -122.42,
      tri_when: 1700000000,
      best_lat: undefined,
      best_lon: undefined,
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const locationRecord = putCalls.find(
      c => c.args[0].input.Item?.location_source === 'triangulation' &&
        c.args[0].input.TableName === process.env.TELEMETRY_TABLE
    );
    expect(locationRecord).toBeDefined();
  });
});

describe('handler - alert.qo events', () => {
  it('stores and publishes alert', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const notehubEvent = makeNotehubEvent({
      file: 'alert.qo',
      body: {
        type: 'temp_high',
        value: 35,
        threshold: 30,
        message: 'Temperature exceeded threshold',
      },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    // Should store alert
    const putCalls = ddbMock.commandCalls(PutCommand);
    const alertRecord = putCalls.find(
      c => c.args[0].input.Item?.type === 'temp_high'
    );
    expect(alertRecord).toBeDefined();
    expect(alertRecord!.args[0].input.Item?.acknowledged).toBe('false');

    // Should publish to SNS
    const snsCalls = snsMock.commandCalls(PublishCommand);
    expect(snsCalls.length).toBeGreaterThan(0);
  });

  it('skips duplicate alert when unacknowledged exists', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{ alert_id: 'existing', type: 'temp_high', acknowledged: 'false' }],
    });

    const notehubEvent = makeNotehubEvent({
      file: 'alert.qo',
      body: { type: 'temp_high', value: 35, threshold: 30 },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const alertRecord = putCalls.find(
      c => c.args[0].input.Item?.type === 'temp_high'
    );
    expect(alertRecord).toBeUndefined();
  });
});

describe('handler - command_ack.qo events', () => {
  it('updates command status on acknowledgment', async () => {
    const notehubEvent = makeNotehubEvent({
      file: 'command_ack.qo',
      body: {
        cmd_id: 'cmd_abc123',
        status: 'completed',
        message: 'Command executed successfully',
        executed_at: 1700000100,
      },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const updateCalls = ddbMock.commandCalls(UpdateCommand);
    const commandUpdate = updateCalls.find(
      c => c.args[0].input.TableName === process.env.COMMANDS_TABLE
    );
    expect(commandUpdate).toBeDefined();
    expect(commandUpdate!.args[0].input.Key).toEqual({
      device_uid: 'dev:1234',
      command_id: 'cmd_abc123',
    });
  });

  it('skips when cmd_id is missing', async () => {
    const notehubEvent = makeNotehubEvent({
      file: 'command_ack.qo',
      body: { status: 'completed' },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const updateCalls = ddbMock.commandCalls(UpdateCommand);
    const commandUpdate = updateCalls.find(
      c => c.args[0].input.TableName === process.env.COMMANDS_TABLE
    );
    expect(commandUpdate).toBeUndefined();
  });
});

describe('handler - location extraction', () => {
  it('prefers GPS location (best_lat/best_lon)', async () => {
    const notehubEvent = makeNotehubEvent({
      best_lat: 37.77,
      best_lon: -122.42,
      best_location_type: 'gps',
      tri_lat: 37.78,
      tri_lon: -122.43,
      tower_lat: 37.79,
      tower_lon: -122.44,
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const locationRecord = putCalls.find(
      c => c.args[0].input.TableName === process.env.LOCATIONS_TABLE
    );
    expect(locationRecord!.args[0].input.Item?.latitude).toBe(37.77);
    expect(locationRecord!.args[0].input.Item?.source).toBe('gps');
  });

  it('falls back to triangulation when GPS not available', async () => {
    const notehubEvent = makeNotehubEvent({
      best_lat: undefined,
      best_lon: undefined,
      tri_lat: 37.78,
      tri_lon: -122.43,
      tri_when: 1700000000,
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const locationRecord = putCalls.find(
      c => c.args[0].input.TableName === process.env.LOCATIONS_TABLE
    );
    expect(locationRecord!.args[0].input.Item?.latitude).toBe(37.78);
    expect(locationRecord!.args[0].input.Item?.source).toBe('triangulation');
  });

  it('falls back to tower when GPS and triangulation not available', async () => {
    const notehubEvent = makeNotehubEvent({
      best_lat: undefined,
      best_lon: undefined,
      tri_lat: undefined,
      tri_lon: undefined,
      tower_lat: 37.79,
      tower_lon: -122.44,
      tower_when: 1700000000,
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const locationRecord = putCalls.find(
      c => c.args[0].input.TableName === process.env.LOCATIONS_TABLE
    );
    expect(locationRecord!.args[0].input.Item?.latitude).toBe(37.79);
    expect(locationRecord!.args[0].input.Item?.source).toBe('tower');
  });
});

describe('handler - session info extraction', () => {
  it('extracts firmware versions from _session.qo events', async () => {
    const notehubEvent = makeNotehubEvent({
      file: 'track.qo',
      firmware_host: JSON.stringify({ version: '1.2.3' }),
      firmware_notecard: JSON.stringify({ version: '4.5.6' }),
      sku: 'NOTE-WBGLW',
      power_usb: true,
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const updateCalls = ddbMock.commandCalls(UpdateCommand);
    const deviceUpdate = updateCalls.find(
      c => c.args[0].input.TableName === process.env.DEVICES_TABLE
    );
    expect(deviceUpdate).toBeDefined();
    const values = deviceUpdate!.args[0].input.ExpressionAttributeValues!;
    expect(values[':fw_version']).toBe('1.2.3');
    expect(values[':nc_version']).toBe('4.5.6');
    expect(values[':nc_sku']).toBe('NOTE-WBGLW');
  });

  it('stores versions from a single-quoted host dict and a plain Notecard string', async () => {
    const notehubEvent = makeNotehubEvent({
      file: '_session.qo',
      firmware_host:
        "{'org':'Blues Inc.'s','product':'Songbird','version':'1.7.17','ver_major':1,'debug':True,'beta':False,'extra':None,}",
      firmware_notecard: 'notecard-7.5.2.17004',
      sku: 'NOTE-WBGLW',
    });

    await handler(makeEvent(notehubEvent));

    const deviceUpdate = ddbMock.commandCalls(UpdateCommand).find(
      c => c.args[0].input.TableName === process.env.DEVICES_TABLE
    );
    const values = deviceUpdate!.args[0].input.ExpressionAttributeValues!;
    expect(values[':fw_version']).toBe('1.7.17');
    expect(values[':nc_version']).toBe('notecard-7.5.2.17004');
    expect(values[':fw_version']).not.toContain('{');
    expect(values[':nc_version']).not.toContain('{');
  });

  it('stores an already-parsed firmware object and a single-quoted Notecard dict', async () => {
    const notehubEvent = makeNotehubEvent({
      file: '_session.qo',
      firmware_host: { org: 'Blues Inc.', product: 'Songbird', version: '3.0.0' },
      firmware_notecard: "{'org':'Blues Wireless','product':'Notecard','version':'notecard-7.5.2.17004'}",
    });

    await handler(makeEvent(notehubEvent));

    const deviceUpdate = ddbMock.commandCalls(UpdateCommand).find(
      c => c.args[0].input.TableName === process.env.DEVICES_TABLE
    );
    const values = deviceUpdate!.args[0].input.ExpressionAttributeValues!;
    expect(values[':fw_version']).toBe('3.0.0');
    expect(values[':nc_version']).toBe('notecard-7.5.2.17004');
  });

  it('does not write firmware versions when the session blobs are unparsable', async () => {
    const notehubEvent = makeNotehubEvent({
      file: '_session.qo',
      firmware_host: "{'org':'Blues Inc.', 'product':",
      firmware_notecard: 'not a version',
      sku: 'NOTE-WBGLW',
    });

    await handler(makeEvent(notehubEvent));

    const deviceUpdate = ddbMock.commandCalls(UpdateCommand).find(
      c => c.args[0].input.TableName === process.env.DEVICES_TABLE
    );
    const input = deviceUpdate!.args[0].input;
    const values = input.ExpressionAttributeValues!;
    expect(values[':fw_version']).toBeUndefined();
    expect(values[':nc_version']).toBeUndefined();
    expect(input.UpdateExpression).not.toContain('firmware_version');
    expect(input.UpdateExpression).not.toContain('notecard_version');
    expect(values[':nc_sku']).toBe('NOTE-WBGLW');
  });
});

describe('handler - mode change tracking', () => {
  it('records mode change when mode differs from stored', async () => {
    // Device currently in 'demo' mode
    ddbMock.on(GetCommand, {
      TableName: process.env.DEVICES_TABLE,
      ProjectionExpression: 'current_mode',
    }).resolves({ Item: { current_mode: 'demo' } });

    const notehubEvent = makeNotehubEvent({
      body: { temp: 22, humidity: 45, pressure: 1013, mode: 'transit' },
    });

    const event = makeEvent(notehubEvent);
    await handler(event);

    const putCalls = ddbMock.commandCalls(PutCommand);
    const modeChangeRecord = putCalls.find(
      c => c.args[0].input.Item?.data_type === 'mode_change'
    );
    expect(modeChangeRecord).toBeDefined();
    expect(modeChangeRecord!.args[0].input.Item?.previous_mode).toBe('demo');
    expect(modeChangeRecord!.args[0].input.Item?.new_mode).toBe('transit');
  });
});

describe('handler - error handling', () => {
  it('returns 200 (ignored) for permanently-malformed JSON body (H9)', async () => {
    // Malformed JSON can never succeed on retry, so acknowledge with 200 so
    // Notehub stops redelivering it.
    const event = makeEvent('invalid json{{{');
    event.body = 'invalid json{{{';

    const result = await handler(event);
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).status).toBe('ignored');
  });
});

function deviceTableUpdates() {
  return ddbMock.commandCalls(UpdateCommand).filter(
    (call) => call.args[0].input.TableName === process.env.DEVICES_TABLE
  );
}

/**
 * DynamoDB rejects an UpdateExpression whose placeholders and attribute maps
 * disagree, including unused names or values. Check every device update the
 * handler actually sends.
 */
function assertValidDeviceUpdate(input: {
  UpdateExpression?: string;
  ConditionExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
}) {
  const update = input.UpdateExpression ?? '';
  expect(update.startsWith('SET ') || update.startsWith('REMOVE ')).toBe(true);
  expect(update).not.toMatch(/,\s*$/);
  expect(update).not.toContain(',,');
  expect(update.trim()).not.toBe('SET');
  expect(update.trim()).not.toBe('REMOVE');

  if (update.startsWith('SET ')) {
    const assignments = splitTopLevel(update.slice(4));
    expect(assignments.length).toBeGreaterThan(0);
    for (const assignment of assignments) {
      expect(assignment).toMatch(
        /^#\w+ = (?::\w+|if_not_exists\(#\w+, :\w+\))$/
      );
    }
  }

  const text = `${update} ${input.ConditionExpression ?? ''}`;
  const usedNames = new Set(text.match(/#\w+/g) ?? []);
  const usedValues = new Set(text.match(/:\w+/g) ?? []);
  expect(new Set(Object.keys(input.ExpressionAttributeNames ?? {}))).toEqual(usedNames);
  expect(new Set(Object.keys(input.ExpressionAttributeValues ?? {}))).toEqual(usedValues);
}

function splitTopLevel(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(expr.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = expr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

describe('handler - latest snapshot ordering', () => {
  const devices = new Map<string, Record<string, any>>();
  let lastSeenWrites = 0;

  function resolveAttr(item: Record<string, any> | undefined, token: string, names?: Record<string, string>) {
    let cur: any = item;
    for (const part of token.split('.')) {
      const key = names?.[part] ?? part;
      if (cur == null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, key)) {
        return undefined;
      }
      cur = cur[key];
    }
    return cur;
  }

  function conditionPasses(item: Record<string, any> | undefined, input: any): boolean {
    if (!input.ConditionExpression) return true;
    const names = input.ExpressionAttributeNames;
    const values = input.ExpressionAttributeValues ?? {};
    return input.ConditionExpression.split(/\s+OR\s+/).some((clause: string) => {
      const missing = clause.match(/^attribute_not_exists\((.+)\)$/);
      if (missing) return resolveAttr(item, missing[1], names) === undefined;
      const older = clause.match(/^(.+?)\s*<\s*(:\w+)$/);
      if (older) {
        const left = resolveAttr(item, older[1], names);
        const right = values[older[2]];
        return typeof left === 'number' && typeof right === 'number' && left < right;
      }
      const equal = clause.match(/^(\w+)\s*=\s*(:\w+)$/);
      if (equal) return item?.[equal[1]] === values[equal[2]];
      throw new Error(`Unhandled condition clause: ${clause}`);
    });
  }

  function applyUpdate(item: Record<string, any>, input: any) {
    const update: string = input.UpdateExpression;
    if (update.startsWith('REMOVE ')) {
      for (const attr of update.slice('REMOVE '.length).split(',')) {
        delete item[attr.trim()];
      }
      return;
    }
    const names = input.ExpressionAttributeNames ?? {};
    const values = input.ExpressionAttributeValues ?? {};
    for (const assignment of splitTopLevel(update.slice(4))) {
      const created = assignment.match(/^(#\w+) = if_not_exists\((#\w+), (:\w+)\)$/);
      if (created) {
        const attr = names[created[1]];
        if (item[attr] === undefined) item[attr] = values[created[3]];
        continue;
      }
      const set = assignment.match(/^(#\w+) = (:\w+)$/);
      if (!set) throw new Error(`Unhandled assignment: ${assignment}`);
      const attr = names[set[1]];
      item[attr] = values[set[2]];
      if (attr === 'last_seen') lastSeenWrites++;
    }
  }

  beforeEach(() => {
    devices.clear();
    lastSeenWrites = 0;
    ddbMock.on(UpdateCommand).callsFake((input: any) => {
      if (input.TableName !== process.env.DEVICES_TABLE) {
        return Promise.resolve({});
      }
      assertValidDeviceUpdate(input);
      const key = input.Key.device_uid as string;
      const item = devices.get(key) ?? { device_uid: key };
      if (!conditionPasses(item, input)) {
        return Promise.reject(conditionalCheckFailed());
      }
      applyUpdate(item, input);
      devices.set(key, item);
      return Promise.resolve({});
    });
  });

  function track(id: string, when: number, temp: number, locationWhen?: number) {
    return makeNotehubEvent({
      event: id,
      when,
      best_location_when: locationWhen ?? when,
      body: { temp, humidity: 40, pressure: 1000, mode: 'demo', motion: false },
    });
  }

  it('lets a newer track.qo replace last_telemetry and last_location', async () => {
    const older = await handler(makeEvent(track('track-old', 1_700_000_000, 10, 1_700_000_000)));
    const newer = await handler(makeEvent(track('track-new', 1_700_000_100, 22, 1_700_000_100)));

    expect(older.statusCode).toBe(200);
    expect(newer.statusCode).toBe(200);
    const device = devices.get('dev:1234');
    expect(device?.last_telemetry).toMatchObject({ temp: 22, timestamp: 1_700_000_100 });
    expect(device?.last_location).toMatchObject({ lat: 37.7749, time: 1_700_000_100 });
  });

  it('keeps the newer reading when an older track.qo arrives later, and still updates last_seen', async () => {
    expect((await handler(makeEvent(track('track-first', 1_700_000_100, 22, 1_700_000_100)))).statusCode).toBe(200);
    const seenAfterNewer = lastSeenWrites;
    const deviceAfterNewer = devices.get('dev:1234');
    // The mock mutates the stored item in place. Copy the snapshots now or
    // the later comparison is the object against itself after the stale write.
    const telemetryAfterNewer = structuredClone(deviceAfterNewer?.last_telemetry);
    const locationAfterNewer = structuredClone(deviceAfterNewer?.last_location);
    const lastSeenAfterNewer = deviceAfterNewer?.last_seen;

    const stale = await handler(makeEvent(track('track-stale', 1_700_000_000, 10, 1_700_000_000)));

    expect(stale.statusCode).toBe(200);
    expect(lastSeenWrites).toBe(seenAfterNewer + 1);
    const device = devices.get('dev:1234');
    expect(device?.last_telemetry).toEqual(telemetryAfterNewer);
    expect(device?.last_location).toEqual(locationAfterNewer);
    expect(device?.last_telemetry).toMatchObject({ temp: 22, timestamp: 1_700_000_100 });
    expect(device?.last_location.time).toBe(1_700_000_100);
    expect(device?.last_seen).toBeGreaterThanOrEqual(lastSeenAfterNewer);
    expect(device?.status).toBe('online');
  });

  it('does not replace a reading with one that has the same timestamp', async () => {
    await handler(makeEvent(track('track-eq-a', 1_700_000_050, 22)));
    await handler(makeEvent(track('track-eq-b', 1_700_000_050, 11)));

    expect(devices.get('dev:1234')?.last_telemetry.temp).toBe(22);
  });

  it('updates telemetry and location independently when only one of them is newer', async () => {
    await handler(makeEvent(track('track-split-a', 2_000, 20, 2_500)));
    const mixed = await handler(makeEvent(track('track-split-b', 3_000, 99, 1_000)));

    expect(mixed.statusCode).toBe(200);
    const device = devices.get('dev:1234');
    expect(device?.last_telemetry).toMatchObject({ temp: 99, timestamp: 3_000 });
    expect(device?.last_location.time).toBe(2_500);
  });

  it('fills a snapshot that has no stored timestamp', async () => {
    devices.set('dev:1234', {
      device_uid: 'dev:1234',
      last_telemetry: { temp: 1, humidity: 1, pressure: 1 },
      last_location: { lat: 1, lon: 2, source: 'gps' },
    });

    const result = await handler(makeEvent(track('track-missing-ts', 1_700_000_010, 18, 1_700_000_010)));

    expect(result.statusCode).toBe(200);
    expect(devices.get('dev:1234')?.last_telemetry).toMatchObject({ temp: 18, timestamp: 1_700_000_010 });
    expect(devices.get('dev:1234')?.last_location.time).toBe(1_700_000_010);
  });

  it('lets a newer voltage replace the stored one and ignores an older voltage from either source', async () => {
    const log = makeNotehubEvent({
      event: 'log-new',
      file: '_log.qo',
      when: 5_000,
      body: { voltage: 4.0, milliamp_hours: 12, temperature: 30 },
      best_lat: undefined,
      best_lon: undefined,
    });
    const olderHealth = makeNotehubEvent({
      event: 'health-old',
      file: '_health.qo',
      when: 4_000,
      body: { voltage: 3.1, text: 'steady' },
      best_lat: undefined,
      best_lon: undefined,
    });
    const newerHealth = makeNotehubEvent({
      event: 'health-new',
      file: '_health.qo',
      when: 6_000,
      body: { voltage: 3.9, text: 'steady' },
      best_lat: undefined,
      best_lon: undefined,
    });
    const olderLog = makeNotehubEvent({
      event: 'log-old',
      file: '_log.qo',
      when: 5_500,
      body: { voltage: 4.2, milliamp_hours: 20, temperature: 31 },
      best_lat: undefined,
      best_lon: undefined,
    });

    expect((await handler(makeEvent(log))).statusCode).toBe(200);
    expect(devices.get('dev:1234')).toMatchObject({
      voltage: 4.0,
      voltage_at: 5_000,
      last_power: { voltage: 4.0, timestamp: 5_000 },
    });
    const seenAfterLog = lastSeenWrites;

    expect((await handler(makeEvent(olderHealth))).statusCode).toBe(200);
    expect(devices.get('dev:1234')?.voltage).toBe(4.0);
    expect(devices.get('dev:1234')?.voltage_at).toBe(5_000);
    expect(lastSeenWrites).toBe(seenAfterLog + 1);

    expect((await handler(makeEvent(newerHealth))).statusCode).toBe(200);
    expect(devices.get('dev:1234')).toMatchObject({ voltage: 3.9, voltage_at: 6_000 });

    expect((await handler(makeEvent(olderLog))).statusCode).toBe(200);
    expect(devices.get('dev:1234')?.voltage).toBe(3.9);
    expect(devices.get('dev:1234')?.voltage_at).toBe(6_000);
    // 5500 is newer than the power sample at 5000, so last_power moves even
    // though device.voltage is already newer from the health note.
    expect(devices.get('dev:1234')?.last_power).toMatchObject({ voltage: 4.2, timestamp: 5_500 });
  });

  it('keeps the base update expression valid for every event shape, with snapshot guards separate', async () => {
    const shapes = [
      makeNotehubEvent({ event: 'shape-track' }),
      makeNotehubEvent({
        event: 'shape-track-noloc',
        best_lat: undefined,
        best_lon: undefined,
        best_location_when: undefined,
      }),
      makeNotehubEvent({
        event: 'shape-geo',
        file: '_geolocate.qo',
        body: {},
        best_lat: undefined,
        best_lon: undefined,
        tri_lat: 37.7,
        tri_lon: -122.4,
        tri_when: 1_700_000_222,
      }),
      makeNotehubEvent({
        event: 'shape-log',
        file: '_log.qo',
        body: { voltage: 3.7, milliamp_hours: 10, temperature: 30 },
        best_lat: undefined,
        best_lon: undefined,
      }),
      makeNotehubEvent({
        event: 'shape-health',
        file: '_health.qo',
        body: { voltage: 3.6, voltage_mode: 'lipo' },
        best_lat: undefined,
        best_lon: undefined,
      }),
      makeNotehubEvent({
        event: 'shape-session',
        file: '_session.qo',
        body: {},
        best_lat: undefined,
        best_lon: undefined,
        sku: 'NOTE-WBGLW',
        firmware_host: '1.2.3',
      }),
      makeNotehubEvent({
        event: 'shape-alert',
        file: 'alert.qo',
        body: { type: 'temp_high', value: 40, threshold: 30 },
        best_lat: undefined,
        best_lon: undefined,
      }),
      makeNotehubEvent({
        event: 'shape-gps',
        file: '_track.qo',
        body: { journey: 1_700_000_000, jcount: 2, velocity: 1 },
        status: 'gps',
      }),
    ];

    for (const shape of shapes) {
      ddbMock.resetHistory();
      const result = await handler(makeEvent(shape));
      expect(result.statusCode, shape.event).toBe(200);

      const updates = deviceTableUpdates();
      expect(updates.length, shape.event).toBeGreaterThan(0);
      for (const update of updates) {
        assertValidDeviceUpdate(update.args[0].input);
      }

      const base = updates.find((update) =>
        update.args[0].input.UpdateExpression?.includes('#last_seen')
      );
      expect(base, shape.event).toBeDefined();
      expect(base!.args[0].input.ConditionExpression, shape.event).toBeUndefined();
      expect(base!.args[0].input.UpdateExpression).not.toContain('#telemetry');
      expect(base!.args[0].input.UpdateExpression).not.toContain('#loc');
      expect(base!.args[0].input.UpdateExpression).not.toContain('#power');
      expect(base!.args[0].input.UpdateExpression).not.toContain('#voltage');
      expect(base!.args[0].input.ExpressionAttributeValues?.[':last_seen']).toEqual(expect.any(Number));

      const telemetry = updates.find((update) =>
        Object.values(update.args[0].input.ExpressionAttributeNames ?? {}).includes('last_telemetry')
      );
      if (shape.file === 'track.qo') {
        expect(telemetry, shape.event).toBeDefined();
        expect(telemetry!.args[0].input.ConditionExpression).toContain('#telemetry.#ts < :telemetry_ts');
        expect(telemetry!.args[0].input.ConditionExpression).toContain('attribute_not_exists(#telemetry)');
      } else {
        expect(telemetry, shape.event).toBeUndefined();
      }
    }
  });

  it('handles ConditionalCheckFailedException on a stale snapshot without failing ingest', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      ddbMock.on(UpdateCommand).callsFake((input: any) => {
        if (
          input.TableName === process.env.DEVICES_TABLE &&
          Object.values(input.ExpressionAttributeNames ?? {}).includes('last_telemetry')
        ) {
          return Promise.reject(conditionalCheckFailed());
        }
        return Promise.resolve({});
      });

      const result = await handler(makeEvent(makeNotehubEvent({ event: 'track-conflict' })));

      expect(result.statusCode).toBe(200);
      expect(JSON.parse(result.body).status).toBe('ok');
      const base = deviceTableUpdates().find((update) =>
        update.args[0].input.UpdateExpression?.includes('#last_seen')
      );
      expect(base).toBeDefined();
      expect(base!.args[0].input.ConditionExpression).toBeUndefined();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('still fails the ingest when a snapshot update fails for another reason', async () => {
    ddbMock.on(UpdateCommand).callsFake((input: any) => {
      if (
        input.TableName === process.env.DEVICES_TABLE &&
        Object.values(input.ExpressionAttributeNames ?? {}).includes('last_telemetry')
      ) {
        const error: any = new Error('throughput');
        error.name = 'ProvisionedThroughputExceededException';
        return Promise.reject(error);
      }
      return Promise.resolve({});
    });

    const result = await handler(makeEvent(makeNotehubEvent({ event: 'track-throttle' })));
    expect(result.statusCode).toBe(500);
  });
});
