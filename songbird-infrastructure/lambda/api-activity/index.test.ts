/**
 * Tests for the Activity Feed API Lambda
 *
 * Tests the unified activity feed that combines alerts, health events,
 * commands, journeys, and mode changes from multiple DynamoDB tables.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent } from 'aws-lambda';

import { handler } from './index';

const ddbMock = mockClient(DynamoDBDocumentClient);

beforeEach(() => {
  ddbMock.reset();
});

function makeEvent(overrides: Partial<APIGatewayProxyEvent> = {}): APIGatewayProxyEvent {
  return {
    body: null,
    headers: {},
    multiValueHeaders: {},
    httpMethod: 'GET',
    isBase64Encoded: false,
    path: '/activity',
    pathParameters: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    requestContext: {
      http: { method: 'GET', path: '/activity' },
    } as any,
    resource: '',
    ...overrides,
  };
}

const NOW = Date.now();

// Alerts, commands, journeys, and devices are scans. Health and mode_change
// are per-device queries on event-type-index. The telemetry scan branch is
// only here so a regression back to Scan still has data to return.
function setupDdbMock(data: {
  alerts?: any[];
  health?: any[];
  commands?: any[];
  journeys?: any[];
  modeChanges?: any[];
  devices?: any[];
}) {
  ddbMock.on(ScanCommand).callsFake((input) => {
    const table = input.TableName;

    if (table === 'test-alerts') {
      return { Items: data.alerts ?? [] };
    }
    if (table === 'test-commands') {
      return { Items: data.commands ?? [] };
    }
    if (table === 'test-journeys') {
      return { Items: data.journeys ?? [] };
    }
    if (table === 'test-devices') {
      return { Items: data.devices ?? [] };
    }
    if (table === 'test-telemetry') {
      const dataType = input.ExpressionAttributeValues?.[':data_type'];
      if (dataType === 'health') {
        return { Items: data.health ?? [] };
      }
      if (dataType === 'mode_change') {
        return { Items: data.modeChanges ?? [] };
      }
    }

    return { Items: [] };
  });

  ddbMock.on(QueryCommand).callsFake((input) => {
    if (input.TableName !== 'test-telemetry') return { Items: [] };

    const uid = input.ExpressionAttributeValues?.[':device_uid'];
    const start = String(input.ExpressionAttributeValues?.[':start'] ?? '');
    const end = String(input.ExpressionAttributeValues?.[':end'] ?? '');
    const prefix = start.startsWith('mode_change#')
      ? 'mode_change'
      : start.startsWith('health#')
        ? 'health'
        : '';
    const source = prefix === 'health'
      ? (data.health ?? [])
      : prefix === 'mode_change'
        ? (data.modeChanges ?? [])
        : [];

    const sortKey = (item: any) =>
      typeof item.event_type_timestamp === 'string'
        ? item.event_type_timestamp
        : `${prefix}#${item.timestamp}`;

    const matched = source.filter((item) => {
      if (item.device_uid !== uid) return false;
      const key = sortKey(item);
      return key >= start && key <= end;
    });
    matched.sort((a, b) => (sortKey(a) < sortKey(b) ? 1 : sortKey(a) > sortKey(b) ? -1 : 0));

    let offset = 0;
    const resumeAt = input.ExclusiveStartKey?.event_type_timestamp;
    if (typeof resumeAt === 'string') {
      const idx = matched.findIndex((item) => sortKey(item) === resumeAt);
      offset = idx >= 0 ? idx + 1 : matched.length;
    }

    const pageLimit = typeof input.Limit === 'number' ? input.Limit : matched.length;
    const page = matched.slice(offset, offset + pageLimit);
    const last = page[page.length - 1];
    const hasMore = offset + page.length < matched.length && last;
    return {
      Items: page,
      ...(hasMore
        ? { LastEvaluatedKey: { device_uid: uid, event_type_timestamp: sortKey(last) } }
        : {}),
    };
  });
}

function telemetryScans() {
  return ddbMock.commandCalls(ScanCommand).filter((call) => call.args[0].input.TableName === 'test-telemetry');
}

function telemetryQueries() {
  return ddbMock.commandCalls(QueryCommand).map((call) => call.args[0].input);
}

describe('Activity Feed API Lambda', () => {
  describe('logging', () => {
    it('does not log the Cognito bearer JWT', async () => {
      const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.super-secret-payload.sig';
      const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const event = makeEvent({
          headers: { Authorization: `Bearer ${jwt}` },
          httpMethod: 'OPTIONS',
          path: '/activity',
          requestContext: { http: { method: 'OPTIONS', path: '/activity' } } as any,
        });

        const result = await handler(event);

        expect(result.statusCode).toBe(200);
        const logged = spy.mock.calls.map((args) => args.map((a) => String(a)).join(' ')).join('\n');
        expect(logged).not.toContain(jwt);
        expect(logged).not.toContain('super-secret-payload');
        expect(logged).toContain('[REDACTED]');
        expect(logged).toContain('/activity');
        expect(logged).toContain('OPTIONS');
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('OPTIONS', () => {
    it('returns 200 for OPTIONS request', async () => {
      const event = makeEvent({
        httpMethod: 'OPTIONS',
        requestContext: { http: { method: 'OPTIONS', path: '/activity' } } as any,
      });

      const result = await handler(event);

      expect(result.statusCode).toBe(200);
      expect(result.headers?.['Access-Control-Allow-Origin']).toBe('*');
    });
  });

  describe('activity feed', () => {
    it('returns activity feed combining alerts, health, commands, journeys, and mode changes', async () => {
      setupDdbMock({
        alerts: [
          {
            alert_id: 'alert-1',
            device_uid: 'dev:1234',
            type: 'temp_high',
            value: 35.2,
            threshold: 30,
            acknowledged: false,
            created_at: NOW - 60000,
          },
        ],
        health: [
          {
            device_uid: 'dev:1234',
            timestamp: NOW - 120000,
            data_type: 'health',
            method: 'boot',
            text: 'Device booted',
            voltage: 3.8,
          },
        ],
        commands: [
          {
            command_id: 'cmd-1',
            device_uid: 'dev:1234',
            cmd: 'ping',
            status: 'sent',
            ack_status: 'ok',
            created_at: NOW - 30000,
          },
        ],
        journeys: [
          {
            device_uid: 'dev:1234',
            journey_id: '1700000000',
            start_time: NOW - 180000,
            status: 'completed',
            end_time: NOW - 90000,
            point_count: 42,
            total_distance: 5200,
          },
        ],
        modeChanges: [
          {
            device_uid: 'dev:1234',
            timestamp: NOW - 150000,
            data_type: 'mode_change',
            previous_mode: 'storage',
            new_mode: 'transit',
          },
        ],
        devices: [
          { device_uid: 'dev:1234', name: 'Songbird Alpha', serial_number: 'songbird01-bds' },
        ],
      });

      const event = makeEvent();
      const result = await handler(event);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);

      // Should have: 1 alert + 1 health + 1 command + 2 journey (start + end) + 1 mode_change = 6
      expect(body.activities).toHaveLength(6);

      const types = body.activities.map((a: any) => a.type);
      expect(types).toContain('alert');
      expect(types).toContain('health');
      expect(types).toContain('command');
      expect(types).toContain('journey');
      expect(types).toContain('mode_change');

      // Verify device name is populated
      for (const activity of body.activities) {
        expect(activity.device_name).toBe('Songbird Alpha');
      }
    });

    it('sorts activities by timestamp descending (newest first)', async () => {
      setupDdbMock({
        alerts: [
          {
            alert_id: 'alert-old',
            device_uid: 'dev:1234',
            type: 'temp_high',
            value: 30.0,
            created_at: NOW - 300000, // oldest
          },
          {
            alert_id: 'alert-new',
            device_uid: 'dev:1234',
            type: 'temp_low',
            value: 5.0,
            created_at: NOW - 10000, // newest
          },
        ],
        health: [
          {
            device_uid: 'dev:1234',
            timestamp: NOW - 150000, // middle
            data_type: 'health',
            method: 'sync',
          },
        ],
        devices: [
          { device_uid: 'dev:1234', name: 'Test', serial_number: 'test01' },
        ],
      });

      const event = makeEvent();
      const result = await handler(event);
      const body = JSON.parse(result.body);

      const timestamps = body.activities.map((a: any) => new Date(a.timestamp).getTime());
      for (let i = 1; i < timestamps.length; i++) {
        expect(timestamps[i - 1]).toBeGreaterThanOrEqual(timestamps[i]);
      }
    });

    it('respects limit parameter', async () => {
      const alerts = Array.from({ length: 10 }, (_, i) => ({
        alert_id: `alert-${i}`,
        device_uid: 'dev:1234',
        type: 'temp_high',
        value: 30 + i,
        created_at: NOW - i * 10000,
      }));

      setupDdbMock({
        alerts,
        devices: [{ device_uid: 'dev:1234', name: 'Test', serial_number: 'test01' }],
      });

      const event = makeEvent({
        queryStringParameters: { limit: '3' },
      });

      const result = await handler(event);
      const body = JSON.parse(result.body);

      expect(body.activities.length).toBeLessThanOrEqual(3);
      expect(body.count).toBeLessThanOrEqual(3);
    });

    it('handles empty results gracefully', async () => {
      setupDdbMock({
        devices: [],
      });

      const event = makeEvent();
      const result = await handler(event);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.activities).toEqual([]);
      expect(body.count).toBe(0);
    });

    it('formats journey end message with km for distances >= 1000m', async () => {
      setupDdbMock({
        journeys: [
          {
            device_uid: 'dev:1234',
            journey_id: '1700000000',
            start_time: NOW - 180000,
            status: 'completed',
            end_time: NOW - 90000,
            point_count: 25,
            total_distance: 15400, // 15.4 km
          },
        ],
        devices: [
          { device_uid: 'dev:1234', name: 'Test', serial_number: 'test01' },
        ],
      });

      const event = makeEvent();
      const result = await handler(event);
      const body = JSON.parse(result.body);

      const endEvent = body.activities.find(
        (a: any) => a.type === 'journey' && a.data?.event === 'end'
      );
      expect(endEvent).toBeDefined();
      expect(endEvent.message).toBe('Journey ended: 15.4 km, 25 points');
    });

    it('formats journey end message with meters for distances < 1000m', async () => {
      setupDdbMock({
        journeys: [
          {
            device_uid: 'dev:1234',
            journey_id: '1700000001',
            start_time: NOW - 180000,
            status: 'completed',
            end_time: NOW - 90000,
            point_count: 5,
            total_distance: 450, // 450 m
          },
        ],
        devices: [
          { device_uid: 'dev:1234', name: 'Test', serial_number: 'test01' },
        ],
      });

      const event = makeEvent();
      const result = await handler(event);
      const body = JSON.parse(result.body);

      const endEvent = body.activities.find(
        (a: any) => a.type === 'journey' && a.data?.event === 'end'
      );
      expect(endEvent).toBeDefined();
      expect(endEvent.message).toBe('Journey ended: 450 m, 5 points');
    });
  });

  describe('telemetry queries', () => {
    it('queries event-type-index once per device with unpadded health# and mode_change# bounds', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      try {
        setupDdbMock({
          devices: [
            { device_uid: 'dev:1', name: 'One', serial_number: 's1' },
            { device_uid: 'dev:2', name: 'Two', serial_number: 's2' },
          ],
          health: [
            { device_uid: 'dev:1', timestamp: NOW - 1000, method: 'boot', text: 'up', voltage: 3.7 },
            { device_uid: 'dev:2', timestamp: NOW - 2000, method: 'sync' },
          ],
          modeChanges: [
            { device_uid: 'dev:1', timestamp: NOW - 3000, previous_mode: 'storage', new_mode: 'demo' },
          ],
        });

        const hours = 6;
        const limit = 10;
        const result = await handler(makeEvent({
          queryStringParameters: { hours: String(hours), limit: String(limit) },
        }));

        expect(result.statusCode).toBe(200);
        expect(telemetryScans()).toHaveLength(0);
        expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);

        const queries = telemetryQueries();
        expect(queries).toHaveLength(4);
        const cutoff = NOW - hours * 60 * 60 * 1000;

        for (const uid of ['dev:1', 'dev:2']) {
          for (const type of ['health', 'mode_change'] as const) {
            const matches = queries.filter((query) =>
              query.ExpressionAttributeValues[':device_uid'] === uid &&
              String(query.ExpressionAttributeValues[':start']).startsWith(`${type}#`)
            );
            expect(matches).toHaveLength(1);
            const query = matches[0];
            expect(query.TableName).toBe('test-telemetry');
            expect(query.IndexName).toBe('event-type-index');
            expect(query.KeyConditionExpression).toBe(
              'device_uid = :device_uid AND event_type_timestamp BETWEEN :start AND :end'
            );
            expect(query.ExpressionAttributeValues[':start']).toBe(`${type}#${cutoff}`);
            expect(query.ExpressionAttributeValues[':end']).toBe(`${type}#~`);
            // Ingest writes unpadded ms. A padded key would not match this.
            expect(String(query.ExpressionAttributeValues[':start'])).not.toMatch(/#0\d/);
            expect(query.ScanIndexForward).toBe(false);
            expect(query.Limit).toBe(limit);
            const projected = Object.values(query.ExpressionAttributeNames ?? {});
            if (type === 'health') {
              expect(projected).toEqual(expect.arrayContaining([
                'device_uid', 'timestamp', 'method', 'text', 'voltage',
              ]));
            } else {
              expect(projected).toEqual(expect.arrayContaining([
                'device_uid', 'timestamp', 'previous_mode', 'new_mode',
              ]));
            }
          }
        }

        const body = JSON.parse(result.body);
        const health = body.activities.filter((activity: any) => activity.type === 'health');
        expect(health.map((activity: any) => activity.device_uid)).toEqual(['dev:1', 'dev:2']);
        expect(health[0].message).toBe('Device booted: up');
        expect(health[0].data.voltage).toBe(3.7);
        const mode = body.activities.find((activity: any) => activity.type === 'mode_change');
        expect(mode.message).toBe('Mode changed: Storage → Demo');
        expect(mode.device_name).toBe('One');
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns a health event stamped 5s ahead of the Lambda clock', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      try {
        const futureTs = NOW + 5000;
        setupDdbMock({
          devices: [{ device_uid: 'dev:1', name: 'One', serial_number: 's1' }],
          health: [{
            device_uid: 'dev:1',
            timestamp: futureTs,
            method: 'boot',
            text: 'ahead',
            voltage: 3.9,
          }],
        });

        const result = await handler(makeEvent());
        expect(result.statusCode).toBe(200);
        const body = JSON.parse(result.body);
        const health = body.activities.filter((activity: any) => activity.type === 'health');
        expect(health).toHaveLength(1);
        expect(health[0]).toMatchObject({
          device_uid: 'dev:1',
          device_name: 'One',
          message: 'Device booted: ahead',
          timestamp: new Date(futureTs).toISOString(),
          data: { method: 'boot', voltage: 3.9 },
        });

        const healthQuery = telemetryQueries().find((query) =>
          String(query.ExpressionAttributeValues[':start']).startsWith('health#')
        );
        expect(healthQuery?.ExpressionAttributeValues[':end']).toBe('health#~');
        expect(healthQuery?.ExpressionAttributeValues[':start']).toBe(`health#${NOW - 24 * 60 * 60 * 1000}`);
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns health for a merged-away uid under the current device name', async () => {
      let devicesStarted!: () => void;
      let aliasesStarted!: () => void;
      const devicesGate = new Promise<void>((resolve) => { devicesStarted = resolve; });
      const aliasesGate = new Promise<void>((resolve) => { aliasesStarted = resolve; });

      ddbMock.on(ScanCommand).callsFake(async (input) => {
        if (input.TableName === 'test-devices') {
          devicesStarted();
          await aliasesGate;
          return {
            Items: [{ device_uid: 'dev:new', name: 'Songbird Alpha', serial_number: 'songbird01-bds' }],
          };
        }
        if (input.TableName === 'test-device-aliases') {
          expect(input.ProjectionExpression).toBe('serial_number, device_uid, previous_device_uids');
          if (!input.ExclusiveStartKey) {
            aliasesStarted();
            await devicesGate;
            return {
              Items: [{ serial_number: 'other', device_uid: 'dev:other' }],
              LastEvaluatedKey: { serial_number: 'other' },
            };
          }
          expect(input.ExclusiveStartKey).toEqual({ serial_number: 'other' });
          return {
            Items: [{
              serial_number: 'songbird01-bds',
              device_uid: 'dev:new',
              previous_device_uids: ['dev:old'],
            }],
          };
        }
        return { Items: [] };
      });
      ddbMock.on(QueryCommand).callsFake((input) => {
        const uid = input.ExpressionAttributeValues?.[':device_uid'];
        const start = String(input.ExpressionAttributeValues?.[':start'] ?? '');
        if (uid === 'dev:old' && start.startsWith('health#')) {
          return {
            Items: [{
              device_uid: 'dev:old',
              timestamp: NOW - 1000,
              method: 'boot',
              text: 'from retired card',
            }],
          };
        }
        return { Items: [] };
      });

      const result = await handler(makeEvent());
      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      const health = body.activities.find((activity: any) => activity.type === 'health');
      expect(health).toMatchObject({
        device_uid: 'dev:old',
        device_name: 'Songbird Alpha',
        message: 'Device booted: from retired card',
      });

      const queriesFor = (uid: string) => telemetryQueries().filter((query) =>
        query.ExpressionAttributeValues[':device_uid'] === uid
      );
      expect(queriesFor('dev:old')).toHaveLength(2);
      expect(queriesFor('dev:new')).toHaveLength(2);
      expect(telemetryScans()).toHaveLength(0);

      const aliasScans = ddbMock.commandCalls(ScanCommand)
        .filter((call) => call.args[0].input.TableName === 'test-device-aliases');
      expect(aliasScans).toHaveLength(2);
      expect(aliasScans[1].args[0].input.ExclusiveStartKey).toEqual({ serial_number: 'other' });
    }, 2000);

    it('paginates the device list and queries telemetry only after every uid is known', async () => {
      const calls: string[] = [];
      ddbMock.on(ScanCommand).callsFake((input) => {
        calls.push(`scan:${input.TableName}`);
        if (input.TableName !== 'test-devices') {
          if (input.TableName === 'test-alerts') {
            return {
              Items: [
                { alert_id: 'a2', device_uid: 'dev:2', type: 'motion', created_at: NOW - 1000 },
              ],
            };
          }
          return { Items: [] };
        }

        expect(input.ProjectionExpression).toBe('device_uid, #name, serial_number');
        expect(input.ExpressionAttributeNames).toEqual({ '#name': 'name' });
        if (!input.ExclusiveStartKey) {
          return {
            Items: [{ device_uid: 'dev:1', name: 'First', serial_number: 's1' }],
            LastEvaluatedKey: { device_uid: 'dev:1' },
          };
        }
        expect(input.ExclusiveStartKey).toEqual({ device_uid: 'dev:1' });
        return {
          Items: [{ device_uid: 'dev:2', name: 'Second', serial_number: 's2' }],
        };
      });
      ddbMock.on(QueryCommand).callsFake(() => {
        calls.push('query');
        return { Items: [] };
      });

      const result = await handler(makeEvent());
      const body = JSON.parse(result.body);
      const alert = body.activities.find((activity: any) => activity.id === 'alert-a2');
      expect(alert.device_name).toBe('Second');

      const deviceScans = ddbMock.commandCalls(ScanCommand)
        .filter((call) => call.args[0].input.TableName === 'test-devices');
      expect(deviceScans).toHaveLength(2);
      expect(deviceScans[1].args[0].input.ExclusiveStartKey).toEqual({ device_uid: 'dev:1' });

      const firstQuery = calls.indexOf('query');
      expect(firstQuery).toBeGreaterThan(-1);
      expect(calls.slice(0, firstQuery).filter((call) => call === 'scan:test-devices')).toHaveLength(2);
      expect(calls.slice(firstQuery).some((call) => call.startsWith('scan:'))).toBe(false);

      const queriedUids = telemetryQueries().map((query) => query.ExpressionAttributeValues[':device_uid']);
      expect(queriedUids.filter((uid) => uid === 'dev:1')).toHaveLength(2);
      expect(queriedUids.filter((uid) => uid === 'dev:2')).toHaveLength(2);
      expect(telemetryScans()).toHaveLength(0);
    });

    it('does not query or scan telemetry when there are no devices', async () => {
      setupDdbMock({
        devices: [],
        alerts: [
          { alert_id: 'a', device_uid: 'dev:missing', type: 'motion', created_at: NOW - 1000 },
        ],
        health: [
          { device_uid: 'dev:1', timestamp: NOW - 1000, method: 'boot' },
        ],
      });

      const result = await handler(makeEvent());
      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.activities.map((activity: any) => activity.type)).toEqual(['alert']);
      expect(telemetryQueries()).toHaveLength(0);
      expect(telemetryScans()).toHaveLength(0);
    });

    it('keeps the newest health event when it arrives on a later page', async () => {
      // Main's telemetry scan stops after limit*2 rows. Those rows are not
      // time-ordered, so a newer event on the next page is dropped.
      const limit = 2;
      const newestTs = NOW - 1000;
      const olderTs = NOW - 50_000;
      const stale = Array.from({ length: limit * 2 }, (_, i) => ({
        device_uid: 'dev:1',
        timestamp: NOW - (10 + i) * 60_000,
        data_type: 'health',
        method: 'sync',
      }));

      ddbMock.on(ScanCommand).callsFake((input) => {
        if (input.TableName === 'test-devices') {
          return { Items: [{ device_uid: 'dev:1', name: 'Tracker', serial_number: 'sb-1' }] };
        }
        if (input.TableName !== 'test-telemetry') return { Items: [] };
        if (input.ExpressionAttributeValues?.[':data_type'] !== 'health') return { Items: [] };
        if (!input.ExclusiveStartKey) {
          return {
            Items: stale,
            LastEvaluatedKey: { device_uid: 'dev:1', timestamp: stale[stale.length - 1].timestamp },
          };
        }
        return {
          Items: [{
            device_uid: 'dev:1',
            timestamp: newestTs,
            data_type: 'health',
            method: 'boot',
            text: 'newest',
          }],
        };
      });

      ddbMock.on(QueryCommand).callsFake((input) => {
        const start = String(input.ExpressionAttributeValues?.[':start'] ?? '');
        if (!start.startsWith('health#')) return { Items: [] };
        if (!input.ExclusiveStartKey) {
          return {
            Items: [{
              device_uid: 'dev:1',
              timestamp: olderTs,
              method: 'sync',
              data_type: 'health',
            }],
            LastEvaluatedKey: { device_uid: 'dev:1', event_type_timestamp: `health#${olderTs}` },
          };
        }
        return {
          Items: [{
            device_uid: 'dev:1',
            timestamp: newestTs,
            method: 'boot',
            text: 'newest',
            voltage: 4.1,
            data_type: 'health',
          }],
        };
      });

      const result = await handler(makeEvent({ queryStringParameters: { limit: String(limit) } }));
      const body = JSON.parse(result.body);

      expect(body.activities[0]).toMatchObject({
        type: 'health',
        device_uid: 'dev:1',
        device_name: 'Tracker',
        message: 'Device booted: newest',
        timestamp: new Date(newestTs).toISOString(),
        data: { method: 'boot', voltage: 4.1 },
      });
      expect(body.count).toBeLessThanOrEqual(limit);

      const healthQueries = telemetryQueries().filter((query) =>
        String(query.ExpressionAttributeValues[':start']).startsWith('health#')
      );
      expect(healthQueries).toHaveLength(2);
      expect(healthQueries[0].Limit).toBe(limit);
      expect(healthQueries[1].Limit).toBe(1);
      expect(healthQueries[1].ExclusiveStartKey).toEqual({
        device_uid: 'dev:1',
        event_type_timestamp: `health#${olderTs}`,
      });
      expect(telemetryScans()).toHaveLength(0);
    });

    it('stops following a telemetry page that repeats LastEvaluatedKey', async () => {
      ddbMock.on(ScanCommand).callsFake((input) => {
        if (input.TableName === 'test-devices') {
          return { Items: [{ device_uid: 'dev:1', name: 'Tracker', serial_number: 'sb-1' }] };
        }
        return { Items: [] };
      });
      ddbMock.on(QueryCommand).callsFake((input) => {
        const start = String(input.ExpressionAttributeValues?.[':start'] ?? '');
        if (!start.startsWith('health#')) return { Items: [] };
        return {
          Items: [{ device_uid: 'dev:1', timestamp: NOW - 1000, method: 'boot', data_type: 'health' }],
          LastEvaluatedKey: { device_uid: 'dev:1', event_type_timestamp: 'health#stuck' },
        };
      });

      const result = await handler(makeEvent());
      expect(result.statusCode).toBe(200);
      const healthQueries = telemetryQueries().filter((query) =>
        String(query.ExpressionAttributeValues[':start']).startsWith('health#')
      );
      expect(healthQueries).toHaveLength(2);
    });

    it('merges sources, sorts by timestamp descending, and applies the limit', async () => {
      ddbMock.on(ScanCommand).callsFake((input) => {
        if (input.TableName === 'test-alerts') {
          return {
            Items: [
              { alert_id: 'a', device_uid: 'dev:1', type: 'motion', created_at: NOW - 5000 },
            ],
          };
        }
        if (input.TableName === 'test-commands') {
          return {
            Items: [
              {
                command_id: 'c',
                device_uid: 'dev:1',
                cmd: 'ping',
                status: 'sent',
                created_at: NOW - 3000,
              },
            ],
          };
        }
        if (input.TableName === 'test-devices') {
          return { Items: [{ device_uid: 'dev:1', name: 'N', serial_number: 's' }] };
        }
        return { Items: [] };
      });
      ddbMock.on(QueryCommand).callsFake((input) => {
        const start = String(input.ExpressionAttributeValues?.[':start'] ?? '');
        if (!start.startsWith('health#')) return { Items: [] };
        return {
          Items: [{
            device_uid: 'dev:1',
            timestamp: NOW - 1000,
            method: 'boot',
            data_type: 'health',
          }],
        };
      });

      const result = await handler(makeEvent({ queryStringParameters: { limit: '2' } }));
      const body = JSON.parse(result.body);
      expect(body.hours).toBe(24);
      expect(body.count).toBe(2);
      expect(body.activities.map((activity: any) => activity.type)).toEqual(['health', 'command']);
      expect(body.activities.map((activity: any) => activity.device_name)).toEqual(['N', 'N']);
    });
  });
});
