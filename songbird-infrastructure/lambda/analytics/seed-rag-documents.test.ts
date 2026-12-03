import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { RDSDataClient, ExecuteStatementCommand } from '@aws-sdk/client-rds-data';

vi.mock('../shared/rag-retrieval', () => ({
  embedText: vi.fn(async () => [0.25, 0.5]),
}));

import { buildRagWriteStatements, handler } from './seed-rag-documents';

const rdsMock = mockClient(RDSDataClient);

beforeEach(() => {
  rdsMock.reset();
});

describe('RAG seed statements', () => {
  it('keeps document text and the embedding out of the SQL string', () => {
    const content = "O'Reilly sensor note: victim-serial-SN-999 temperature=99 secret-rag";
    const statements = buildRagWriteStatements({
      doc_type: 'domain',
      title: "O'Reilly title",
      content,
      metadata: { category: 'devices' },
    }, [0.25, 0.5]);

    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement.sql).not.toContain("'");
      expect(statement.sql).not.toContain(content);
      expect(statement.sql).not.toContain("O'Reilly");
      expect(statement.sql).not.toContain('0.25');
      expect(statement.sql).not.toContain('victim-serial-SN-999');
    }
    expect(statements[0].sql).toBe('DELETE FROM analytics.rag_documents WHERE title = :title');
    expect(statements[0].parameters).toEqual([
      { name: 'title', value: { stringValue: "O'Reilly title" } },
    ]);
    expect(statements[1].sql).toContain('CAST(:embedding AS vector)');
    expect(statements[1].sql).toContain('CAST(:metadata AS jsonb)');
    expect(statements[1].sql).not.toContain('::');
    expect(statements[1].parameters).toEqual([
      { name: 'doc_type', value: { stringValue: 'domain' } },
      { name: 'title', value: { stringValue: "O'Reilly title" } },
      { name: 'content', value: { stringValue: content } },
      { name: 'embedding', value: { stringValue: '[0.25,0.5]' } },
      { name: 'metadata', value: { stringValue: '{"category":"devices"}' } },
    ]);
  });

  it('sends parameterized writes for the corpus', async () => {
    rdsMock.on(ExecuteStatementCommand).resolves({});

    await handler();

    const calls = rdsMock.commandCalls(ExecuteStatementCommand);
    expect(calls.length).toBeGreaterThan(2);
    for (const call of calls) {
      const sql = call.args[0].input.sql!;
      expect(sql).not.toContain('songbird01-bds');
      expect(sql).not.toContain("'");
      expect(call.args[0].input.parameters?.length).toBeGreaterThan(0);
      expect(call.args[0].input.secretArn).toBe(process.env.SECRET_ARN);
    }
  });
});
