/**
 * Tests for analytics chat-query safety.
 *
 * M16: validateSQL / assertSafeStatement allow-list and structural guards.
 * H1: the handler derives identity from the verified JWT and never trusts a
 * client-supplied userEmail or deviceSerialNumbers.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// The chat-query module initializes Phoenix tracing and constructs AWS SDK
// clients at import time. Stub the heavy/external pieces so the module can be
// imported in a unit-test context without real credentials or network access.
const scanMock = vi.fn();
const putMock = vi.fn();

vi.mock('../shared/tracing', () => ({
  initializeTracing: vi.fn(),
  // Run the traced fn immediately so the handler pipeline executes in tests.
  traceAsyncFn: vi.fn(async (_name: string, fn: any) => fn({ setAttribute: vi.fn() })),
  flushSpans: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../shared/phoenix-prompts', () => ({
  getPromptTemplate: vi.fn(),
  renderTemplate: vi.fn(),
  toBedrockModelId: vi.fn(),
}));

vi.mock('../shared/rag-retrieval', () => ({
  retrieveRelevantContext: vi.fn(),
  formatRetrievedContext: vi.fn(),
}));

vi.mock('@opentelemetry/api', () => ({
  SpanKind: { INTERNAL: 0, SERVER: 1, CLIENT: 2 },
}));

vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: class { send = vi.fn(); },
  InvokeModelCommand: class {},
}));

vi.mock('@aws-sdk/client-rds-data', () => ({
  RDSDataClient: class { send = vi.fn(); },
  ExecuteStatementCommand: class {},
}));

vi.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: class {},
}));

vi.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: () => ({ send: (cmd: any) => cmd.__put ? putMock(cmd) : scanMock(cmd) }) },
  ScanCommand: class { constructor(public input: any) {} },
  PutCommand: class { __put = true; constructor(public input: any) {} },
}));

// Minimal env so module-level `!` assertions don't blow up.
process.env.CLUSTER_ARN = 'arn:cluster';
process.env.SECRET_ARN = 'arn:secret';
process.env.DATABASE_NAME = 'analytics';
process.env.CHAT_HISTORY_TABLE = 'songbird-chat-history';
process.env.BEDROCK_MODEL_ID = 'anthropic.claude-3-haiku-20240307-v1:0';
process.env.DEVICES_TABLE = 'songbird-devices';

// Import the guards after mocks are registered.
const { validateSQL, assertSafeStatement, ALLOWED_TABLES } = await import('./chat-query');

// A representative legitimate query the model is expected to produce.
const LEGIT_QUERY =
  "SELECT serial_number, name FROM analytics.devices WHERE serial_number IN (:deviceFilter) AND last_seen > 0 LIMIT 100";

describe('validateSQL — legitimate queries pass', () => {
  it('accepts a well-formed SELECT scoped to :deviceFilter', () => {
    expect(() => validateSQL(LEGIT_QUERY)).not.toThrow();
  });

  it('accepts an unprefixed table name (schema prefix applied at execution)', () => {
    expect(() =>
      validateSQL(
        "SELECT * FROM telemetry WHERE serial_number IN (:deviceFilter) LIMIT 10"
      )
    ).not.toThrow();
  });

  it('accepts a query scoped to a literal serial_number ("my device")', () => {
    expect(() =>
      validateSQL(
        "SELECT * FROM analytics.telemetry WHERE serial_number = 'dev-123' LIMIT 10"
      )
    ).not.toThrow();
  });

  it('accepts a WITH (CTE) query referencing allow-listed tables', () => {
    const sql =
      "WITH recent AS (SELECT * FROM analytics.telemetry WHERE serial_number IN (:deviceFilter)) " +
      "SELECT serial_number, count(*) FROM recent GROUP BY serial_number";
    expect(() => validateSQL(sql)).not.toThrow();
  });

  it('accepts a JOIN across two allow-listed tables', () => {
    const sql =
      "SELECT d.name, a.severity FROM analytics.devices d " +
      "JOIN analytics.alerts a ON a.serial_number = d.serial_number " +
      "WHERE d.serial_number IN (:deviceFilter)";
    expect(() => validateSQL(sql)).not.toThrow();
  });

  it('tolerates a single trailing semicolon', () => {
    expect(() => validateSQL(LEGIT_QUERY + ';')).not.toThrow();
  });
});

describe('validateSQL — injection attempts are rejected', () => {
  it('rejects stacked statements (semicolon-separated DROP)', () => {
    expect(() =>
      validateSQL(
        "SELECT * FROM analytics.devices WHERE serial_number IN (:deviceFilter); DROP TABLE analytics.devices"
      )
    ).toThrow(/single SQL statement/);
  });

  it('rejects a stacked statement even when the second uses no dangerous keyword', () => {
    expect(() =>
      validateSQL(
        "SELECT * FROM analytics.devices WHERE serial_number IN (:deviceFilter); SELECT 1"
      )
    ).toThrow(/single SQL statement/);
  });

  it('rejects line comments used to smuggle payloads', () => {
    expect(() =>
      validateSQL(
        "SELECT * FROM analytics.devices WHERE serial_number IN (:deviceFilter) -- DROP TABLE devices"
      )
    ).toThrow(/comments are not allowed/);
  });

  it('rejects block comments', () => {
    expect(() =>
      validateSQL(
        "SELECT * /* sneaky */ FROM analytics.devices WHERE serial_number IN (:deviceFilter)"
      )
    ).toThrow(/comments are not allowed/);
  });

  it('rejects non-SELECT leading statements', () => {
    expect(() =>
      validateSQL("SHOW tables")
    ).toThrow(/Only SELECT queries are allowed/);
  });

  it('rejects dangerous keywords appearing anywhere', () => {
    expect(() =>
      validateSQL(
        "SELECT * FROM analytics.devices WHERE serial_number IN (:deviceFilter) UNION SELECT * FROM pg_user"
      )
    ).toThrow(/system catalogs|allow-list|not allowed/);
  });

  it('rejects access to information_schema', () => {
    expect(() =>
      validateSQL(
        "SELECT table_name FROM information_schema.tables WHERE serial_number IN (:deviceFilter)"
      )
    ).toThrow(/system catalogs/);
  });

  it('rejects pg_catalog / system tables', () => {
    expect(() =>
      validateSQL(
        "SELECT * FROM pg_catalog.pg_tables WHERE serial_number IN (:deviceFilter)"
      )
    ).toThrow(/system catalogs/);
  });

  it('rejects tables outside the allow-list', () => {
    expect(() =>
      validateSQL(
        "SELECT * FROM analytics.secrets WHERE serial_number IN (:deviceFilter)"
      )
    ).toThrow(/allow-list/);
  });

  it('rejects a non-analytics schema', () => {
    expect(() =>
      validateSQL(
        "SELECT * FROM public.devices WHERE serial_number IN (:deviceFilter)"
      )
    ).toThrow(/schema 'public' is not allowed/);
  });

  it('rejects queries missing any device-scope filter', () => {
    expect(() =>
      validateSQL("SELECT * FROM analytics.devices LIMIT 10")
    ).toThrow(/device filter/);
  });
});

describe('assertSafeStatement — structural guard reused post-rewrite', () => {
  it('is exported and rejects stacked statements directly', () => {
    expect(() =>
      assertSafeStatement("SELECT 1; DROP TABLE analytics.devices")
    ).toThrow(/single SQL statement/);
  });

  it('rejects comments directly', () => {
    expect(() => assertSafeStatement("SELECT 1 -- x")).toThrow(/comments/);
  });
});

describe('ALLOWED_TABLES registry', () => {
  it('contains exactly the known analytics tables', () => {
    expect([...ALLOWED_TABLES].sort()).toEqual(
      ['alerts', 'devices', 'journeys', 'locations', 'telemetry'].sort()
    );
  });
});

function makeEvent(email: string | undefined, body: any) {
  return {
    body: JSON.stringify(body),
    requestContext: email
      ? { authorizer: { jwt: { claims: { email } } } }
      : { authorizer: { jwt: { claims: {} } } },
  } as any;
}

describe('chat-query handler — H1 identity trust', () => {
  beforeEach(() => {
    scanMock.mockReset();
    putMock.mockReset();
  });

  it('returns 401 when no verified email claim is present', async () => {
    const { handler } = await import('./chat-query');
    const res = await handler(
      makeEvent(undefined, { question: 'q', sessionId: 's', userEmail: 'attacker@evil.com' })
    );
    expect(res.statusCode).toBe(401);
    // The devices table must never be scanned on an unauthenticated request.
    expect(scanMock).not.toHaveBeenCalled();
  });

  it('ignores client-supplied userEmail and resolves serials from the JWT email', async () => {
    // No devices assigned to the verified user -> 403, but the scan must use
    // the JWT email, NOT the attacker-supplied one.
    scanMock.mockResolvedValueOnce({ Items: [] });

    const { handler } = await import('./chat-query');
    const res = await handler(
      makeEvent('real.user@example.com', {
        question: 'show my data',
        sessionId: 'sess-1',
        userEmail: 'attacker@evil.com',
        deviceSerialNumbers: ['SN-NOT-MINE-1', 'SN-NOT-MINE-2'],
      })
    );

    // Access denied because the *verified* user has no assigned devices.
    expect(res.statusCode).toBe(403);

    // The server-side scan used the JWT email, not the injected body value.
    expect(scanMock).toHaveBeenCalledTimes(1);
    const scanInput = scanMock.mock.calls[0][0].input;
    expect(scanInput.ExpressionAttributeValues[':email']).toBe('real.user@example.com');
    expect(JSON.stringify(scanInput.ExpressionAttributeValues)).not.toContain('attacker@evil.com');
  });
});
