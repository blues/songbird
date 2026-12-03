/**
 * Chat RAG retrieval runs in the chat_reader transaction, not as a bare
 * chat_session statement and not with the cluster master secret.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import {
  RDSDataClient,
  BeginTransactionCommand,
  ExecuteStatementCommand,
  RollbackTransactionCommand,
} from '@aws-sdk/client-rds-data';
import { GUARDED_SETUP_SQL } from './chat-reader-session';
import { RAG_MATCH_SQL, retrieveRelevantContext } from './rag-retrieval';

const bedrockMock = mockClient(BedrockRuntimeClient);
const rdsMock = mockClient(RDSDataClient);

const target = {
  resourceArn: 'arn:aws:rds:us-east-1:123456789:cluster:test',
  secretArn: 'arn:aws:secretsmanager:us-east-1:123456789:secret:chat-session',
  database: 'songbird_analytics',
};

describe('retrieveRelevantContext', () => {
  beforeEach(() => {
    bedrockMock.reset();
    rdsMock.reset();
    bedrockMock.on(InvokeModelCommand).resolves({
      body: new TextEncoder().encode(JSON.stringify({ embedding: [0.25, 0.5] })),
    });
    rdsMock.on(BeginTransactionCommand).resolves({ transactionId: 'tx-rag' });
    rdsMock.on(RollbackTransactionCommand).resolves({});
    rdsMock.on(ExecuteStatementCommand).callsFake((input) => {
      if (input.sql === GUARDED_SETUP_SQL.scopeBound) {
        return { records: [[{ booleanValue: true }]] };
      }
      if (input.sql === RAG_MATCH_SQL) {
        return {
          records: [
            [
              { stringValue: 'Pinned rules' },
              { stringValue: 'always filter' },
              { stringValue: 'schema' },
              { doubleValue: 1 },
              { booleanValue: true },
            ],
            [
              { stringValue: 'Nearby example' },
              { stringValue: 'SELECT 1' },
              { stringValue: 'example' },
              { doubleValue: 0.8 },
              { booleanValue: false },
            ],
          ],
        };
      }
      return {};
    });
  });

  it('binds scope, sets chat_reader, and returns pinned then similar rows', async () => {
    const docs = await retrieveRelevantContext(
      'how hot is it',
      rdsMock as unknown as RDSDataClient,
      target.resourceArn,
      target.secretArn,
      target.database,
      ['allowed', "o'brien"],
      5,
    );

    expect(docs).toEqual([
      { title: 'Pinned rules', content: 'always filter', doc_type: 'schema', similarity: 1 },
      { title: 'Nearby example', content: 'SELECT 1', doc_type: 'example', similarity: 0.8 },
    ]);

    const begin = rdsMock.commandCalls(BeginTransactionCommand);
    expect(begin).toHaveLength(1);
    expect(begin[0].args[0].input).toMatchObject({
      resourceArn: target.resourceArn,
      secretArn: target.secretArn,
      database: target.database,
    });

    const statements = rdsMock.commandCalls(ExecuteStatementCommand).map((call) => call.args[0].input);
    expect(statements.map((statement) => statement.sql)).toEqual([
      GUARDED_SETUP_SQL.bindScope,
      GUARDED_SETUP_SQL.scopeBound,
      GUARDED_SETUP_SQL.readOnly,
      GUARDED_SETUP_SQL.timeout,
      GUARDED_SETUP_SQL.setRole,
      RAG_MATCH_SQL,
    ]);
    for (const statement of statements) {
      expect(statement.transactionId).toBe('tx-rag');
      expect(statement.secretArn).toBe(target.secretArn);
      expect(statement.sql).not.toContain('analytics.rag_documents');
      expect(statement.sql).not.toContain('0.25');
      expect(statement.sql).not.toContain("o'brien");
    }

    expect(statements[0].parameters).toEqual([{
      name: 'serials',
      typeHint: 'JSON',
      value: { stringValue: '["allowed","o\'brien"]' },
    }]);
    expect(statements[5].parameters).toEqual([
      { name: 'embedding', value: { stringValue: '[0.25,0.5]' } },
      { name: 'match_limit', value: { longValue: 5 } },
    ]);

    expect(rdsMock.commandCalls(RollbackTransactionCommand)).toHaveLength(1);
    expect(rdsMock.commandCalls(RollbackTransactionCommand)[0].args[0].input.transactionId).toBe('tx-rag');
  });

  it('rolls back when the match statement fails', async () => {
    rdsMock.on(ExecuteStatementCommand).callsFake((input) => {
      if (input.sql === GUARDED_SETUP_SQL.scopeBound) {
        return { records: [[{ booleanValue: true }]] };
      }
      if (input.sql === RAG_MATCH_SQL) {
        throw new Error('permission denied');
      }
      return {};
    });

    await expect(retrieveRelevantContext(
      'how hot is it',
      rdsMock as unknown as RDSDataClient,
      target.resourceArn,
      target.secretArn,
      target.database,
      ['allowed'],
      5,
    )).rejects.toThrow('permission denied');

    expect(rdsMock.commandCalls(RollbackTransactionCommand)).toHaveLength(1);
    const sql = rdsMock.commandCalls(ExecuteStatementCommand).map((call) => call.args[0].input.sql);
    expect(sql.at(-1)).toBe(RAG_MATCH_SQL);
    expect(sql[0]).toBe(GUARDED_SETUP_SQL.bindScope);
  });

  it('does not open a transaction without a device scope', async () => {
    await expect(retrieveRelevantContext(
      'how hot is it',
      rdsMock as unknown as RDSDataClient,
      target.resourceArn,
      target.secretArn,
      target.database,
      [],
      5,
    )).rejects.toThrow(/Device scope is required/);

    expect(rdsMock.commandCalls(BeginTransactionCommand)).toHaveLength(0);
    expect(rdsMock.commandCalls(ExecuteStatementCommand)).toHaveLength(0);
  });
});
