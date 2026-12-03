/**
 * Tests for analytics chat-query identity.
 *
 * SQL shape checks and the chat_reader transaction live in guarded-query.test.ts.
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
  BeginTransactionCommand: class {},
  RollbackTransactionCommand: class {},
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

  it('passes the verified device scope into RAG retrieval on the chat secret', async () => {
    scanMock.mockResolvedValueOnce({ Items: [{ serial_number: 'SN-1' }] });
    const rag = await import('../shared/rag-retrieval');
    vi.mocked(rag.retrieveRelevantContext).mockResolvedValueOnce([]);
    vi.mocked(rag.formatRetrievedContext).mockReturnValue('');

    const { handler } = await import('./chat-query');
    await handler(makeEvent('real.user@example.com', {
      question: 'temps',
      sessionId: 'sess-1',
    }));

    expect(rag.retrieveRelevantContext).toHaveBeenCalledWith(
      'temps',
      expect.anything(),
      'arn:cluster',
      'arn:secret',
      'analytics',
      ['SN-1'],
      5,
    );
  });
});
