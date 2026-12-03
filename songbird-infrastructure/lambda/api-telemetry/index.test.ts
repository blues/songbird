/**
 * Tests for the Telemetry API Lambda
 *
 * Tests telemetry, location, power, and health endpoints including
 * serial number resolution, multi-device-uid merging, and response
 * transformation.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent } from 'aws-lambda';

// Mock device-lookup module before importing handler
vi.mock('../shared/device-lookup', () => ({
  resolveDevice: vi.fn(),
}));

import { handler } from './index';
import { resolveDevice } from '../shared/device-lookup';

const ddbMock = mockClient(DynamoDBDocumentClient);

beforeEach(() => {
  ddbMock.reset();
  vi.mocked(resolveDevice).mockReset();
});

function makeEvent(overrides: Partial<APIGatewayProxyEvent> = {}): APIGatewayProxyEvent {
  return {
    body: null,
    headers: {},
    multiValueHeaders: {},
    httpMethod: 'GET',
    isBase64Encoded: false,
    path: '/devices/songbird01-bds/telemetry',
    pathParameters: { serial_number: 'songbird01-bds' },
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    requestContext: {
      http: { method: 'GET', path: '/devices/songbird01-bds/telemetry' },
    } as any,
    resource: '',
    ...overrides,
  };
}

const NOW = Date.now();

function makeTelemetryItem(deviceUid: string, timestamp: number, overrides: Record<string, any> = {}) {
  return {
    device_uid: deviceUid,
    event_type_timestamp: `telemetry#${timestamp}`,
    timestamp,
    temperature: 22.5,
    humidity: 45,
    pressure: 1013.25,
    motion: false,
    ...overrides,
  };
}

function makePowerItem(deviceUid: string, timestamp: number, overrides: Record<string, any> = {}) {
  return {
    device_uid: deviceUid,
    event_type_timestamp: `power#${timestamp}`,
    timestamp,
    mojo_voltage: 3.8,
    milliamp_hours: 150,
    ...overrides,
  };
}

function makeHealthItem(deviceUid: string, timestamp: number, overrides: Record<string, any> = {}) {
  return {
    device_uid: deviceUid,
    event_type_timestamp: `health#${timestamp}`,
    timestamp,
    method: 'boot',
    text: 'Device booted',
    voltage: 3.8,
    voltage_mode: 'lipo',
    milliamp_hours: 150,
    ...overrides,
  };
}

describe('Telemetry API Lambda', () => {
  describe('OPTIONS', () => {
    it('returns 200 for OPTIONS request', async () => {
      const event = makeEvent({
        httpMethod: 'OPTIONS',
        requestContext: { http: { method: 'OPTIONS', path: '/devices/songbird01-bds/telemetry' } } as any,
      });

      const result = await handler(event);

      expect(result.statusCode).toBe(200);
      expect(result.headers?.['Access-Control-Allow-Origin']).toBe('*');
    });
  });

  describe('parameter validation', () => {
    it('returns 400 when serial_number is missing', async () => {
      const event = makeEvent({
        pathParameters: null,
      });

      const result = await handler(event);

      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body).error).toBe('serial_number required');
    });

    it('returns 404 when device is not found', async () => {
      vi.mocked(resolveDevice).mockResolvedValue(null);

      const event = makeEvent();

      const result = await handler(event);

      expect(result.statusCode).toBe(404);
      expect(JSON.parse(result.body).error).toBe('Device not found');
    });
  });

  describe('GET /devices/{serial_number}/telemetry', () => {
    it('returns temperature, humidity, pressure, and motion', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:1234',
        all_device_uids: ['dev:1234'],
      });

      const ts = NOW - 60000;
      ddbMock.on(QueryCommand).resolves({
        Items: [
          makeTelemetryItem('dev:1234', ts, {
            temperature: 23.1,
            humidity: 50,
            pressure: 1015.0,
            motion: true,
          }),
        ],
      });

      const event = makeEvent();

      const result = await handler(event);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.serial_number).toBe('songbird01-bds');
      expect(body.telemetry).toHaveLength(1);
      expect(body.telemetry[0]).toEqual({
        time: new Date(ts).toISOString(),
        temperature: 23.1,
        humidity: 50,
        pressure: 1015.0,
        motion: true,
      });
      expect(body.count).toBe(1);
    });
  });

  describe('GET /devices/{serial_number}/location', () => {
    it('filters to items with lat/lon', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:1234',
        all_device_uids: ['dev:1234'],
      });

      const ts1 = NOW - 120000;
      const ts2 = NOW - 60000;
      ddbMock.on(QueryCommand).resolves({
        Items: [
          makeTelemetryItem('dev:1234', ts1, {
            latitude: 37.77,
            longitude: -122.42,
            location_source: 'gps',
          }),
          makeTelemetryItem('dev:1234', ts2), // no lat/lon
        ],
      });

      const event = makeEvent({
        path: '/devices/songbird01-bds/location',
        requestContext: { http: { method: 'GET', path: '/devices/songbird01-bds/location' } } as any,
      });

      const result = await handler(event);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.locations).toHaveLength(1);
      expect(body.locations[0]).toEqual({
        time: new Date(ts1).toISOString(),
        lat: 37.77,
        lon: -122.42,
        source: 'gps',
      });
      expect(body.count).toBe(1);
    });
  });

  describe('GET /devices/{serial_number}/power', () => {
    it('returns voltage and milliamp_hours', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:1234',
        all_device_uids: ['dev:1234'],
      });

      const ts = NOW - 60000;
      ddbMock.on(QueryCommand).resolves({
        Items: [makePowerItem('dev:1234', ts, { mojo_voltage: 4.1, milliamp_hours: 200 })],
      });

      const event = makeEvent({
        path: '/devices/songbird01-bds/power',
        requestContext: { http: { method: 'GET', path: '/devices/songbird01-bds/power' } } as any,
      });

      const result = await handler(event);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.power).toHaveLength(1);
      expect(body.power[0]).toEqual({
        time: new Date(ts).toISOString(),
        voltage: 4.1,
        milliamp_hours: 200,
      });
    });
  });

  describe('GET /devices/{serial_number}/health', () => {
    it('returns method, text, voltage, voltage_mode, and milliamp_hours', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:1234',
        all_device_uids: ['dev:1234'],
      });

      const ts = NOW - 60000;
      ddbMock.on(QueryCommand).resolves({
        Items: [
          makeHealthItem('dev:1234', ts, {
            method: 'sync',
            text: 'Sync completed',
            voltage: 3.9,
            voltage_mode: 'lipo',
            milliamp_hours: 180,
          }),
        ],
      });

      const event = makeEvent({
        path: '/devices/songbird01-bds/health',
        requestContext: { http: { method: 'GET', path: '/devices/songbird01-bds/health' } } as any,
      });

      const result = await handler(event);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.health).toHaveLength(1);
      expect(body.health[0]).toEqual({
        time: new Date(ts).toISOString(),
        method: 'sync',
        text: 'Sync completed',
        voltage: 3.9,
        voltage_mode: 'lipo',
        milliamp_hours: 180,
      });
    });
  });

  describe('multi-device-uid merging', () => {
    it('merges data from multiple device_uids and sorts newest first', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:5678',
        all_device_uids: ['dev:5678', 'dev:1234'],
      });

      const ts1 = NOW - 300000; // older, from old notecard
      const ts2 = NOW - 60000;  // newer, from new notecard

      // The handler queries each device_uid in parallel. The mock will
      // return items for each call in order.
      ddbMock
        .on(QueryCommand)
        .callsFake((input) => {
          const deviceUid = input.ExpressionAttributeValues?.[':device_uid'];
          if (deviceUid === 'dev:5678') {
            return {
              Items: [makeTelemetryItem('dev:5678', ts2, { temperature: 25.0, humidity: 55, pressure: 1010.0, motion: false })],
            };
          }
          if (deviceUid === 'dev:1234') {
            return {
              Items: [makeTelemetryItem('dev:1234', ts1, { temperature: 20.0, humidity: 40, pressure: 1020.0, motion: true })],
            };
          }
          return { Items: [] };
        });

      const event = makeEvent();

      const result = await handler(event);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.telemetry).toHaveLength(2);
      // Newest first (the handler reverses after sorting ascending)
      expect(body.telemetry[0].temperature).toBe(25.0);
      expect(body.telemetry[1].temperature).toBe(20.0);
    });
  });

  describe('newest-first when the range exceeds the limit', () => {
    // Index 0 stays the latest sample. TelemetryChart and PowerChart reverse
    // the array to draw oldest→newest, DeviceDetail reads slice(0, 20) as the
    // sparkline, and LocationTrail uses locations[0] as the current fix.
    const endpoints = [
      {
        name: 'telemetry',
        path: '/devices/songbird01-bds/telemetry',
        bodyKey: 'telemetry',
        make: (uid: string, ts: number, marker: number) =>
          makeTelemetryItem(uid, ts, { temperature: marker }),
        marker: (row: { temperature: number }) => row.temperature,
      },
      {
        name: 'location',
        path: '/devices/songbird01-bds/location',
        bodyKey: 'locations',
        make: (uid: string, ts: number, marker: number) =>
          makeTelemetryItem(uid, ts, {
            latitude: marker,
            longitude: -122.42,
            location_source: 'gps',
          }),
        marker: (row: { lat: number }) => row.lat,
      },
      {
        name: 'power',
        path: '/devices/songbird01-bds/power',
        bodyKey: 'power',
        make: (uid: string, ts: number, marker: number) =>
          makePowerItem(uid, ts, { mojo_voltage: marker }),
        marker: (row: { voltage: number }) => row.voltage,
      },
      {
        name: 'health',
        path: '/devices/songbird01-bds/health',
        bodyKey: 'health',
        make: (uid: string, ts: number, marker: number) =>
          makeHealthItem(uid, ts, { voltage: marker }),
        marker: (row: { voltage: number }) => row.voltage,
      },
    ] as const;

    function eventFor(path: string, limit: number, hours = 168) {
      return makeEvent({
        path,
        queryStringParameters: { limit: String(limit), hours: String(hours) },
        requestContext: { http: { method: 'GET', path } } as any,
      });
    }

    /**
     * Answers Query like the event-type-index: key condition, scan direction,
     * Limit, and ExclusiveStartKey. `pageSize` truncates a page the way the
     * 1MB cap does, so the handler has to follow LastEvaluatedKey.
     */
    function installQuery(items: Record<string, any>[], pageSize?: number) {
      ddbMock.on(QueryCommand).callsFake((input: Record<string, any>) => {
        const values = input.ExpressionAttributeValues as Record<string, string>;
        const uid = values[':device_uid'];
        const start = values[':start'];
        const end = values[':end'];
        const forward = input.ScanIndexForward !== false;

        let matched = items.filter((item) =>
          item.device_uid === uid &&
          item.event_type_timestamp >= start &&
          item.event_type_timestamp <= end
        );
        matched.sort((a, b) =>
          a.event_type_timestamp < b.event_type_timestamp ? -1 :
          a.event_type_timestamp > b.event_type_timestamp ? 1 : 0
        );
        if (!forward) matched.reverse();

        const resumeAt = input.ExclusiveStartKey?.event_type_timestamp as string | undefined;
        if (resumeAt) {
          const idx = matched.findIndex((item) => item.event_type_timestamp === resumeAt);
          matched = idx >= 0 ? matched.slice(idx + 1) : [];
        }

        const requested = typeof input.Limit === 'number' ? input.Limit : matched.length;
        const cap = pageSize !== undefined ? Math.min(requested, pageSize) : requested;
        const page = matched.slice(0, Math.max(cap, 0));
        const hasMore = matched.length > page.length && page.length > 0;

        return {
          Items: page,
          ...(hasMore
            ? {
                LastEvaluatedKey: {
                  device_uid: uid,
                  event_type_timestamp: page[page.length - 1].event_type_timestamp,
                },
              }
            : {}),
        };
      });
    }

    function series(
      uid: string,
      agesMs: number[],
      make: (uid: string, ts: number, marker: number) => Record<string, any>
    ) {
      return agesMs.map((age) => make(uid, NOW - age, age));
    }

    // Location and health stay the newest `limit` rows. Telemetry and power
    // stride across the window; that contract is covered below.
    const discreteEndpoints = endpoints.filter(
      (endpoint) => endpoint.name === 'location' || endpoint.name === 'health'
    );

    it.each(discreteEndpoints)(
      '$name returns the newest rows, index 0 first',
      async (endpoint) => {
        vi.mocked(resolveDevice).mockResolvedValue({
          serial_number: 'songbird01-bds',
          device_uid: 'dev:1234',
          all_device_uids: ['dev:1234'],
        });

        const limit = 5;
        const ages = Array.from({ length: 12 }, (_, i) => i * 60_000);
        // Outside the 168h window; must not come back even though a
        // newest-first bug that dropped the key condition might keep it.
        ages.push(200 * 60 * 60 * 1000);
        installQuery(series('dev:1234', ages, endpoint.make));

        const result = await handler(eventFor(endpoint.path, limit));

        expect(result.statusCode).toBe(200);
        const rows = JSON.parse(result.body)[endpoint.bodyKey];
        expect(rows.map((row: any) => endpoint.marker(row))).toEqual([
          0, 60_000, 120_000, 180_000, 240_000,
        ]);

        const times = rows.map((row: { time: string }) => Date.parse(row.time));
        expect(times).toEqual([...times].sort((a, b) => b - a));
        expect(times[0]).toBe(NOW);

        const calls = ddbMock.commandCalls(QueryCommand);
        expect(calls.length).toBeGreaterThan(0);
        for (const call of calls) {
          expect(call.args[0].input.ScanIndexForward).toBe(false);
          expect(call.args[0].input.KeyConditionExpression).toBe(
            'device_uid = :device_uid AND event_type_timestamp BETWEEN :start AND :end'
          );
        }
      }
    );

    const seriesEndpoints = endpoints.filter(
      (endpoint) => endpoint.name === 'telemetry' || endpoint.name === 'power'
    );

    it.each(seriesEndpoints)(
      '$name strides real rows across the whole window, newest at index 0',
      async (endpoint) => {
        vi.mocked(resolveDevice).mockResolvedValue({
          serial_number: 'songbird01-bds',
          device_uid: 'dev:1234',
          all_device_uids: ['dev:1234'],
        });

        const limit = 5;
        const ages = Array.from({ length: 12 }, (_, i) => i * 60_000);
        ages.push(200 * 60 * 60 * 1000);
        installQuery(series('dev:1234', ages, endpoint.make));

        const result = await handler(eventFor(endpoint.path, limit));
        const rows = JSON.parse(result.body)[endpoint.bodyKey];

        // 12 in-window rows, indexes 0, 3, 6, 8, 11 from the newest.
        // 0 and 660000 are the newest and oldest real rows, not averages.
        expect(rows.map((row: any) => endpoint.marker(row))).toEqual([
          0, 180_000, 360_000, 480_000, 660_000,
        ]);
        const times = rows.map((row: { time: string }) => Date.parse(row.time));
        expect(times).toEqual([...times].sort((a, b) => b - a));
        expect(times[0]).toBe(NOW);
        expect(times[times.length - 1]).toBe(NOW - 660_000);
        expect(new Set(times).size).toBe(times.length);
      }
    );

    it.each(seriesEndpoints)(
      '$name returns every row newest-first when the window fits in the limit',
      async (endpoint) => {
        vi.mocked(resolveDevice).mockResolvedValue({
          serial_number: 'songbird01-bds',
          device_uid: 'dev:1234',
          all_device_uids: ['dev:1234'],
        });

        const ages = [0, 60_000, 120_000];
        installQuery(series('dev:1234', ages, endpoint.make));

        const result = await handler(eventFor(endpoint.path, 5));
        const rows = JSON.parse(result.body)[endpoint.bodyKey];
        expect(rows.map((row: any) => endpoint.marker(row))).toEqual([0, 60_000, 120_000]);
      }
    );

    it('merges device_uids by timestamp and keeps the newest limit', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:new',
        all_device_uids: ['dev:old', 'dev:new'],
      });

      // The new notecard owns the live end. Taking `limit` from each uid
      // and then cutting per uid (or keeping the old card's oldest page)
      // would leak dev:old into the result.
      const oldAges = [50, 51, 52, 53, 54, 55].map((m) => m * 60_000);
      const newAges = [1, 2, 3, 4, 5, 6].map((m) => m * 60_000);
      const locate = (uid: string, ts: number, age: number) =>
        makeTelemetryItem(uid, ts, {
          latitude: age / 60_000,
          longitude: -122.42,
          location_source: 'gps',
        });
      installQuery([
        ...series('dev:old', oldAges, locate),
        ...series('dev:new', newAges, locate),
      ]);

      const result = await handler(eventFor('/devices/songbird01-bds/location', 3));
      const body = JSON.parse(result.body);

      expect(body.locations.map((row: { lat: number }) => row.lat)).toEqual([1, 2, 3]);
      const times = body.locations.map((row: { time: string }) => Date.parse(row.time));
      expect(times).toEqual([...times].sort((a, b) => b - a));
    });

    it('interleaves uids and still returns newest-first', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:b',
        all_device_uids: ['dev:a', 'dev:b'],
      });

      // A: 20,22,24,26,28,30 minutes ago. B: 19,21,23,25,27,29.
      const aAges = [20, 22, 24, 26, 28, 30].map((m) => m * 60_000);
      const bAges = [19, 21, 23, 25, 27, 29].map((m) => m * 60_000);
      const make = (uid: string, ts: number, age: number) =>
        makeTelemetryItem(uid, ts, {
          latitude: age / 60_000,
          longitude: -122.42,
          location_source: 'gps',
        });
      installQuery([...series('dev:a', aAges, make), ...series('dev:b', bAges, make)]);

      const result = await handler(eventFor('/devices/songbird01-bds/location', 4));
      const body = JSON.parse(result.body);

      expect(body.locations.map((row: { lat: number }) => row.lat)).toEqual([
        19, 20, 21, 22,
      ]);
    });

    it('pages until the limit, then stops, including above the old 1000-item branch', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:1234',
        all_device_uids: ['dev:1234'],
      });

      // limit > 1000 used to skip Limit and walk oldest-first.
      const limit = 1001;
      const total = 2500;
      const ages = Array.from({ length: total }, (_, i) => i * 1000);
      const pageSize = 400;
      installQuery(
        series('dev:1234', ages, (uid, ts, age) =>
          makeTelemetryItem(uid, ts, {
            latitude: age,
            longitude: -122.42,
            location_source: 'gps',
          })),
        pageSize
      );

      const result = await handler(eventFor('/devices/songbird01-bds/location', limit));
      const body = JSON.parse(result.body);

      expect(body.count).toBe(limit);
      expect(body.locations[0].lat).toBe(0);
      expect(body.locations[limit - 1].lat).toBe((limit - 1) * 1000);
      expect(Date.parse(body.locations[0].time)).toBe(NOW);

      const calls = ddbMock.commandCalls(QueryCommand);
      // 400 + 400 + 201, then stop even though more rows remain.
      expect(calls.map((call) => call.args[0].input.Limit)).toEqual([1001, 601, 201]);
      for (const call of calls) {
        expect(call.args[0].input.ScanIndexForward).toBe(false);
      }
      expect(calls[1].args[0].input.ExclusiveStartKey).toEqual({
        device_uid: 'dev:1234',
        event_type_timestamp: `telemetry#${NOW - 399 * 1000}`,
      });
      expect(calls[2].args[0].input.ExclusiveStartKey).toEqual({
        device_uid: 'dev:1234',
        event_type_timestamp: `telemetry#${NOW - 799 * 1000}`,
      });
    });

    it('pages every device_uid up to the limit and merges the newest', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:a',
        all_device_uids: ['dev:a', 'dev:b'],
      });

      const limit = 5;
      const pageSize = 2;
      // A's first pages hold the live samples. B is entirely older.
      // Both partitions are longer than `limit`, so a query that does not
      // stop will issue more than three pages per uid.
      const aAges = [0, 1, 2, 3, 4, 100, 101, 102].map((s) => s * 1000);
      const bAges = [200, 201, 202, 203, 204, 205, 206, 207].map((s) => s * 1000);
      const make = (uid: string, ts: number, age: number) =>
        makeTelemetryItem(uid, ts, {
          latitude: age / 1000,
          longitude: -122.42,
          location_source: 'gps',
        });
      installQuery(
        [...series('dev:a', aAges, make), ...series('dev:b', bAges, make)],
        pageSize
      );

      const result = await handler(eventFor('/devices/songbird01-bds/location', limit));
      const body = JSON.parse(result.body);

      expect(body.locations.map((row: { lat: number }) => row.lat)).toEqual([
        0, 1, 2, 3, 4,
      ]);

      const calls = ddbMock.commandCalls(QueryCommand);
      const limitsByUid = new Map<string, number[]>();
      for (const call of calls) {
        const input = call.args[0].input;
        expect(input.ScanIndexForward).toBe(false);
        const uid = input.ExpressionAttributeValues![':device_uid'] as string;
        const limits = limitsByUid.get(uid) ?? [];
        limits.push(input.Limit as number);
        limitsByUid.set(uid, limits);
      }

      // 2 + 2 + 1 per uid, then stop. Eight items at page size 2 would be four pages.
      expect(limitsByUid.get('dev:a')).toEqual([5, 3, 1]);
      expect(limitsByUid.get('dev:b')).toEqual([5, 3, 1]);
      expect(calls).toHaveLength(6);
    });

    it('stops when a page is empty even if LastEvaluatedKey is set', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:1234',
        all_device_uids: ['dev:1234'],
      });

      ddbMock.on(QueryCommand).resolves({
        Items: [],
        LastEvaluatedKey: { device_uid: 'dev:1234', event_type_timestamp: 'telemetry#1' },
      });

      const result = await handler(eventFor('/devices/songbird01-bds/telemetry', 10));

      expect(JSON.parse(result.body).telemetry).toEqual([]);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(1);
    });

    it('reads every page in the window before striding telemetry', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:1234',
        all_device_uids: ['dev:1234'],
      });

      const limit = 1001;
      const total = 2500;
      const ages = Array.from({ length: total }, (_, i) => i * 1000);
      installQuery(
        series('dev:1234', ages, (uid, ts, age) =>
          makeTelemetryItem(uid, ts, { temperature: age })),
        400
      );

      const result = await handler(eventFor('/devices/songbird01-bds/telemetry', limit));
      const body = JSON.parse(result.body);

      expect(body.count).toBe(limit);
      expect(body.telemetry[0].temperature).toBe(0);
      // round(500 * 2499 / 1000) = 1250, still a stored row.
      expect(body.telemetry[500].temperature).toBe(1_250_000);
      expect(body.telemetry[limit - 1].temperature).toBe((total - 1) * 1000);
      expect(Date.parse(body.telemetry[0].time)).toBe(NOW);
      expect(Date.parse(body.telemetry[limit - 1].time)).toBe(NOW - (total - 1) * 1000);

      const calls = ddbMock.commandCalls(QueryCommand);
      // 400 * 6 + 100. Stopping at `limit` would be three pages, not seven.
      expect(calls).toHaveLength(7);
      for (const call of calls) {
        expect(call.args[0].input.Limit).toBeUndefined();
        expect(call.args[0].input.ScanIndexForward).toBe(false);
      }
    });

    it('strides the merged window across notecards, including the oldest row', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:new',
        all_device_uids: ['dev:old', 'dev:new'],
      });

      // The new card has the live samples. The old card holds the rest of
      // the week. Reading only `limit` rows from each card drops age 119.
      const newAges = [0, 1, 2].map((s) => s * 1000);
      const oldAges = Array.from({ length: 20 }, (_, i) => (100 + i) * 1000);
      const make = (uid: string, ts: number, age: number) =>
        makeTelemetryItem(uid, ts, { temperature: age / 1000 });
      installQuery(
        [...series('dev:new', newAges, make), ...series('dev:old', oldAges, make)],
        2
      );

      const result = await handler(eventFor('/devices/songbird01-bds/telemetry', 4));
      const body = JSON.parse(result.body);

      expect(body.telemetry.map((row: { temperature: number }) => row.temperature)).toEqual([
        0, 104, 112, 119,
      ]);

      const calls = ddbMock.commandCalls(QueryCommand);
      expect(calls).toHaveLength(12);
      for (const call of calls) {
        expect(call.args[0].input.Limit).toBeUndefined();
      }
    });

    it('projects only the attributes each route returns', async () => {
      const expected: Record<string, string[]> = {
        telemetry: ['timestamp', 'temperature', 'humidity', 'pressure', 'motion'],
        location: ['timestamp', 'latitude', 'longitude', 'location_source'],
        power: ['timestamp', 'mojo_voltage', 'milliamp_hours'],
        health: ['timestamp', 'method', 'text', 'voltage', 'voltage_mode', 'milliamp_hours'],
      };

      for (const endpoint of endpoints) {
        ddbMock.reset();
        vi.mocked(resolveDevice).mockResolvedValue({
          serial_number: 'songbird01-bds',
          device_uid: 'dev:1234',
          all_device_uids: ['dev:1234'],
        });
        installQuery(series('dev:1234', [0], endpoint.make));

        await handler(eventFor(endpoint.path, 10));

        const input = ddbMock.commandCalls(QueryCommand)[0].args[0].input;
        const names = input.ExpressionAttributeNames as Record<string, string>;
        const projected = (input.ProjectionExpression as string)
          .split(', ')
          .map((token) => names[token]);
        expect(projected).toEqual(expected[endpoint.name]);
      }
    });

    it('stops when LastEvaluatedKey repeats instead of reading forever', async () => {
      vi.mocked(resolveDevice).mockResolvedValue({
        serial_number: 'songbird01-bds',
        device_uid: 'dev:1234',
        all_device_uids: ['dev:1234'],
      });

      ddbMock.on(QueryCommand).resolves({
        Items: [makeTelemetryItem('dev:1234', NOW, { temperature: 1 })],
        LastEvaluatedKey: { device_uid: 'dev:1234', event_type_timestamp: 'telemetry#stuck' },
      });

      const result = await handler(eventFor('/devices/songbird01-bds/telemetry', 50));

      expect(JSON.parse(result.body).count).toBe(2);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(2);
    });
  });
});
