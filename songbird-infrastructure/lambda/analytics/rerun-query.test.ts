import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  RDSDataClient,
  BeginTransactionCommand,
  ExecuteStatementCommand,
  RollbackTransactionCommand,
} from '@aws-sdk/client-rds-data';
import { APIGatewayProxyEvent } from 'aws-lambda';
import { GUARDED_SETUP_SQL } from './guarded-query';

const scanMock = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: class {},
}));

vi.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: () => ({ send: (cmd: unknown) => scanMock(cmd) }),
  },
  ScanCommand: class {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  },
}));

import { handler } from './rerun-query';

const rdsMock = mockClient(RDSDataClient);

function makeEvent(body: Record<string, unknown>, email?: string): APIGatewayProxyEvent {
  return {
    body: JSON.stringify(body),
    headers: {},
    multiValueHeaders: {},
    httpMethod: 'POST',
    isBase64Encoded: false,
    path: '/',
    pathParameters: null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    requestContext: (email
      ? { authorizer: { jwt: { claims: { email } } } }
      : {}) as any,
    resource: '',
  };
}

beforeEach(() => {
  rdsMock.reset();
  scanMock.mockReset();
  rdsMock.on(BeginTransactionCommand).resolves({ transactionId: 'tx-rerun' });
  rdsMock.on(RollbackTransactionCommand).resolves({});
  rdsMock.on(ExecuteStatementCommand).callsFake((input) => {
    if (input.sql === GUARDED_SETUP_SQL.scopeBound) {
      return { records: [[{ booleanValue: true }]] };
    }
    return { records: undefined };
  });
});

describe('rerun-query handler', () => {
  it('returns 401 when the JWT email claim is missing', async () => {
    const result = await handler(makeEvent({
      sql: 'SELECT * FROM analytics.devices WHERE serial_number IN (:deviceFilter)',
      userEmail: 'attacker@evil.com',
    }));
    expect(result.statusCode).toBe(401);
    expect(scanMock).not.toHaveBeenCalled();
    expect(rdsMock.commandCalls(BeginTransactionCommand)).toHaveLength(0);
  });

  it('returns 400 when sql is missing', async () => {
    const result = await handler(makeEvent({ userEmail: 'user@test.com' }, 'user@test.com'));
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toContain('Missing required fields');
  });

  it('returns 400 when body is empty', async () => {
    const result = await handler(makeEvent({}, 'user@test.com'));
    expect(result.statusCode).toBe(400);
  });

  it('returns 403 when the verified user has no assigned devices', async () => {
    scanMock.mockResolvedValueOnce({ Items: [] });
    const result = await handler(makeEvent({
      sql: 'SELECT * FROM analytics.devices',
      userEmail: 'someone-else@test.com',
    }, 'user@test.com'));
    expect(result.statusCode).toBe(403);
    const scanInput = scanMock.mock.calls[0][0].input;
    expect(scanInput.ExpressionAttributeValues[':email']).toBe('user@test.com');
    expect(JSON.stringify(scanInput.ExpressionAttributeValues)).not.toContain('someone-else@test.com');
  });

  it('returns 500 when SQL is not a single SELECT', async () => {
    scanMock.mockResolvedValueOnce({ Items: [{ serial_number: 'sb01' }] });
    const result = await handler(makeEvent({
      sql: 'INSERT INTO analytics.devices (serial_number) VALUES (\'x\')',
    }, 'user@test.com'));
    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).error).toContain('Only SELECT queries are allowed');
    expect(rdsMock.commandCalls(BeginTransactionCommand)).toHaveLength(0);
  });

  it('returns 500 for stacked statements', async () => {
    scanMock.mockResolvedValueOnce({ Items: [{ serial_number: 'sb01' }] });
    const result = await handler(makeEvent({
      sql: 'SELECT * FROM analytics.devices WHERE serial_number IN (:deviceFilter); DROP TABLE analytics.devices',
    }, 'user@test.com'));
    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).error).toContain('single SQL statement');
  });

  it('returns 500 for SELECT INTO', async () => {
    scanMock.mockResolvedValueOnce({ Items: [{ serial_number: 'sb01' }] });
    const result = await handler(makeEvent({
      sql: 'SELECT 1 INTO public.stolen',
    }, 'user@test.com'));
    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).error).toContain('SELECT INTO');
  });

  it('executes through the chat_reader transaction using JWT-derived serials', async () => {
    scanMock.mockResolvedValueOnce({ Items: [{ serial_number: 'sb01' }, { serial_number: 'sb02' }] });
    rdsMock.on(ExecuteStatementCommand).callsFake((input) => {
      if (input.sql === GUARDED_SETUP_SQL.scopeBound) {
        return { records: [[{ booleanValue: true }]] };
      }
      if (typeof input.sql === 'string' && input.sql.includes('analytics.telemetry')) {
        return {
          records: [[{ stringValue: 'sb01' }, { doubleValue: 22.5 }]],
          columnMetadata: [{ name: 'serial_number' }, { name: 'temperature' }],
        };
      }
      return {};
    });

    const result = await handler(makeEvent({
      sql: 'SELECT serial_number, temperature FROM analytics.telemetry WHERE serial_number IN (:deviceFilter)',
      userEmail: 'attacker@evil.com',
    }, 'real.user@example.com'));

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body);
    expect(body.data).toEqual([{ serial_number: 'sb01', temperature: 22.5 }]);

    const scanInput = scanMock.mock.calls[0][0].input;
    expect(scanInput.ExpressionAttributeValues[':email']).toBe('real.user@example.com');

    const statements = rdsMock.commandCalls(ExecuteStatementCommand).map((call) => call.args[0].input);
    expect(statements.map((statement) => statement.sql)).toEqual([
      GUARDED_SETUP_SQL.bindScope,
      GUARDED_SETUP_SQL.scopeBound,
      GUARDED_SETUP_SQL.readOnly,
      GUARDED_SETUP_SQL.timeout,
      GUARDED_SETUP_SQL.setRole,
      "SELECT serial_number, temperature FROM analytics.telemetry WHERE serial_number IN ('sb01', 'sb02')",
    ]);
    expect(statements[0].parameters).toEqual([
      { name: 'serials', typeHint: 'JSON', value: { stringValue: '["sb01","sb02"]' } },
    ]);
    expect(statements.every((statement) => statement.transactionId === 'tx-rerun')).toBe(true);
    expect(rdsMock.commandCalls(RollbackTransactionCommand)).toHaveLength(1);
    const allSql = statements.map((statement) => statement.sql).join('\n');
    expect(allSql).not.toContain('SELECT DISTINCT serial_number');
  });

  it('allows a stored query that omits :deviceFilter because RLS scopes rows', async () => {
    scanMock.mockResolvedValueOnce({ Items: [{ serial_number: 'sb01' }] });
    rdsMock.on(ExecuteStatementCommand).callsFake((input) => {
      if (input.sql === GUARDED_SETUP_SQL.scopeBound) {
        return { records: [[{ booleanValue: true }]] };
      }
      if (typeof input.sql === 'string' && input.sql.startsWith('SELECT *')) {
        return {
          records: [[{ longValue: 5 }]],
          columnMetadata: [{ name: 'count' }],
        };
      }
      return {};
    });

    const result = await handler(makeEvent({
      sql: 'SELECT * FROM analytics.devices',
    }, 'user@test.com'));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).data).toEqual([{ count: 5 }]);
    const modelSql = rdsMock.commandCalls(ExecuteStatementCommand).at(-1)?.args[0].input.sql;
    expect(modelSql).toBe('SELECT * FROM analytics.devices');
  });

  it('returns empty data when the query returns no records', async () => {
    scanMock.mockResolvedValueOnce({ Items: [{ serial_number: 'sb01' }] });
    const result = await handler(makeEvent({
      sql: 'SELECT * FROM analytics.telemetry WHERE serial_number IN (:deviceFilter) AND temperature > 100',
    }, 'user@test.com'));
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).data).toEqual([]);
  });

  it('handles boolean and null values in the response', async () => {
    scanMock.mockResolvedValueOnce({ Items: [{ serial_number: 'sb01' }] });
    rdsMock.on(ExecuteStatementCommand).callsFake((input) => {
      if (input.sql === GUARDED_SETUP_SQL.scopeBound) {
        return { records: [[{ booleanValue: true }]] };
      }
      if (typeof input.sql === 'string' && input.sql.includes('acknowledged')) {
        return {
          records: [[{ booleanValue: true }, { isNull: true }]],
          columnMetadata: [{ name: 'acknowledged' }, { name: 'acknowledged_by' }],
        };
      }
      return {};
    });

    const result = await handler(makeEvent({
      sql: 'SELECT acknowledged, acknowledged_by FROM analytics.alerts WHERE serial_number IN (:deviceFilter)',
    }, 'user@test.com'));

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body);
    expect(body.data[0].acknowledged).toBe(true);
    expect(body.data[0].acknowledged_by).toBeNull();
  });

  it('allows queries starting with WITH', async () => {
    scanMock.mockResolvedValueOnce({ Items: [{ serial_number: 'sb01' }] });
    rdsMock.on(ExecuteStatementCommand).callsFake((input) => {
      if (input.sql === GUARDED_SETUP_SQL.scopeBound) {
        return { records: [[{ booleanValue: true }]] };
      }
      if (typeof input.sql === 'string' && input.sql.startsWith('WITH')) {
        return {
          records: [[{ longValue: 10 }]],
          columnMetadata: [{ name: 'total' }],
        };
      }
      return {};
    });

    const result = await handler(makeEvent({
      sql: 'WITH cte AS (SELECT * FROM analytics.devices WHERE serial_number IN (:deviceFilter)) SELECT count(*) as total FROM cte',
    }, 'user@test.com'));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).data[0].total).toBe(10);
  });

  it('returns 500 when RDS query fails and still asks for a rollback', async () => {
    scanMock.mockResolvedValueOnce({ Items: [{ serial_number: 'sb01' }] });
    rdsMock.on(ExecuteStatementCommand).rejects(new Error('RDS connection timeout'));

    const result = await handler(makeEvent({
      sql: 'SELECT * FROM analytics.telemetry WHERE serial_number IN (:deviceFilter)',
    }, 'user@test.com'));

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).error).toBe('RDS connection timeout');
    expect(rdsMock.commandCalls(RollbackTransactionCommand)).toHaveLength(1);
  });

  it('includes CORS headers in all responses', async () => {
    const result = await handler(makeEvent({}));
    expect(result.headers?.['Access-Control-Allow-Origin']).toBe('*');
    expect(result.headers?.['Content-Type']).toBe('application/json');
  });
});
