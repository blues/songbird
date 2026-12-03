/**
 * chat_reader execution and the lightweight SQL pre-check.
 *
 * The pre-check only rejects shape errors (not a single SELECT/WITH, SELECT INTO).
 * Scope is enforced by the transaction under test: bind the scope rows, confirm
 * they were written, switch to read-only, SET ROLE, and roll back on both
 * success and failure.
 */
import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeEach } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  RDSDataClient,
  BeginTransactionCommand,
  ExecuteStatementCommand,
  RollbackTransactionCommand,
} from '@aws-sdk/client-rds-data';
import {
  executeGuardedQuery,
  validateChatSQL,
  GUARDED_SETUP_SQL,
  type GuardedQueryTarget,
} from './guarded-query';

const rdsMock = mockClient(RDSDataClient);

const target: GuardedQueryTarget = {
  resourceArn: 'arn:aws:rds:us-east-1:123456789:cluster:test',
  secretArn: 'arn:aws:secretsmanager:us-east-1:123456789:secret:test',
  database: 'songbird_analytics',
};

function exampleQueries(relativePath: string): string[] {
  const text = fs
    .readFileSync(path.join(__dirname, relativePath), 'utf8')
    .replace(/\\`/g, '`');
  const queries: string[] = [];
  const re = /```sql\s*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const sql = match[1].trim();
    if (/^(select|with|\()/i.test(sql)) {
      queries.push(sql);
    }
  }
  return queries;
}

describe('validateChatSQL — repository example queries', () => {
  const ragExamples = exampleQueries('./seed-rag-documents.ts');
  const phoenixExamples = exampleQueries('../../scripts/seed-phoenix-prompts.ts');

  it('finds every fenced example in the RAG corpus and the Phoenix prompt seed', () => {
    expect(ragExamples.length).toBe(6);
    expect(phoenixExamples.length).toBe(5);
  });

  it('accepts every example, including EXTRACT(EPOCH FROM NOW())', () => {
    for (const sql of [...ragExamples, ...phoenixExamples]) {
      expect(() => validateChatSQL(sql), sql.slice(0, 80)).not.toThrow();
    }
    expect(ragExamples.some((sql) => /EXTRACT\s*\(\s*EPOCH\s+FROM\s+NOW\(\)/i.test(sql))).toBe(true);
    expect(phoenixExamples.some((sql) => /EXTRACT\s*\(\s*EPOCH\s+FROM\s+NOW\(\)/i.test(sql))).toBe(true);
  });
});

describe('validateChatSQL — previously false-rejected forms', () => {
  const accepted = [
    "SELECT EXTRACT(EPOCH FROM NOW())",
    "SELECT EXTRACT(EPOCH FROM NOW() - INTERVAL '30 days')",
    "SELECT 'set' AS keyword, ';' AS semi, '--' AS dashes, '#' AS hash",
    "SELECT metadata #>> '{a,b}' FROM analytics.devices WHERE serial_number IN (:deviceFilter)",
    "SELECT * FROM analytics.devices d, LATERAL (SELECT temperature FROM analytics.telemetry t WHERE t.serial_number = d.serial_number LIMIT 1) latest",
    "(SELECT serial_number FROM analytics.devices WHERE serial_number IN (:deviceFilter))",
    "-- heading\nSELECT 1",
    "SELECT * FROM analytics.devices WHERE serial_number IN (:deviceFilter) -- trailing note",
    "SELECT * /* block */ FROM analytics.devices",
    "SELECT * FROM analytics.devices WHERE serial_number IN (:deviceFilter);",
  ];

  it.each(accepted)('accepts %s', (sql) => {
    expect(() => validateChatSQL(sql)).not.toThrow();
  });

  it('does not treat off-allow-list tables as a pre-check failure', () => {
    expect(() => validateChatSQL('SELECT * FROM analytics.rag_documents')).not.toThrow();
    expect(() => validateChatSQL('SELECT * FROM public.users')).not.toThrow();
    expect(() => validateChatSQL('SELECT * FROM analytics.device_stats')).not.toThrow();
  });
});

describe('validateChatSQL — shape rejections', () => {
  it('rejects SELECT INTO', () => {
    expect(() => validateChatSQL('SELECT 1 INTO public.stolen')).toThrow(/SELECT INTO is not allowed/);
    expect(() =>
      validateChatSQL("SELECT serial_number INTO public.stolen FROM analytics.devices WHERE serial_number IN (:deviceFilter)")
    ).toThrow(/SELECT INTO is not allowed/);
  });

  it('does not treat INTO inside a string as SELECT INTO', () => {
    expect(() => validateChatSQL("SELECT 'into' AS word FROM analytics.devices")).not.toThrow();
  });

  it('rejects stacked statements', () => {
    expect(() =>
      validateChatSQL('SELECT * FROM analytics.devices; DROP TABLE analytics.devices')
    ).toThrow(/single SQL statement/);
    expect(() =>
      validateChatSQL('SELECT * FROM analytics.devices; SELECT 1')
    ).toThrow(/single SQL statement/);
  });

  it('rejects non-SELECT statements and writes hidden in a CTE', () => {
    expect(() => validateChatSQL('INSERT INTO analytics.devices (serial_number) VALUES (\'a\')')).toThrow(
      /Only SELECT queries are allowed/,
    );
    expect(() =>
      validateChatSQL("WITH x AS (INSERT INTO analytics.devices (serial_number) VALUES ('a') RETURNING *) SELECT * FROM x")
    ).toThrow(/Only SELECT queries are allowed/);
  });

  it('rejects an empty query', () => {
    expect(() => validateChatSQL('   ')).toThrow(/empty/);
  });

  it('rejects set_config and query_to_xml family calls before a transaction', () => {
    expect(() => validateChatSQL("SELECT set_config('role', 'none', true)")).toThrow(/set_config is not allowed/);
    expect(() => validateChatSQL("SELECT pg_catalog.set_config('app.device_serials', 'victim', true)")).toThrow(
      /set_config is not allowed/,
    );
    expect(() => validateChatSQL("SELECT query_to_xml('SELECT 1', true, false, '')")).toThrow(
      /query_to_xml is not allowed/,
    );
    expect(() => validateChatSQL("SELECT table_to_xml('analytics.telemetry', true, false, '')")).toThrow(
      /table_to_xml is not allowed/,
    );
    expect(() => validateChatSQL("SELECT cursor_to_xml('c', 1, true, false, '')")).toThrow(
      /cursor_to_xml is not allowed/,
    );
    expect(() => validateChatSQL('SELECT schema_to_xml(\'analytics\', true, false, \'\')')).toThrow(
      /schema_to_xml is not allowed/,
    );
    expect(() => validateChatSQL("SELECT database_to_xml(true, false, '')")).toThrow(/database_to_xml is not allowed/);
    expect(() => validateChatSQL("SELECT 'set_config' AS name, query_to_xml AS label")).not.toThrow();
  });
});

describe('executeGuardedQuery transaction', () => {
  beforeEach(() => {
    rdsMock.reset();
    rdsMock.on(BeginTransactionCommand).resolves({ transactionId: 'tx-1' });
    rdsMock.on(RollbackTransactionCommand).resolves({});
    rdsMock.on(ExecuteStatementCommand).callsFake((input) => {
      if (input.sql === GUARDED_SETUP_SQL.scopeBound) {
        return { records: [[{ booleanValue: true }]] };
      }
      if (typeof input.sql === 'string' && input.sql.startsWith('SELECT serial_number')) {
        return {
          records: [[{ stringValue: 'allowed' }, { doubleValue: 21 }]],
          columnMetadata: [{ name: 'serial_number' }, { name: 'temperature' }],
        };
      }
      return {};
    });
  });

  const query = 'SELECT serial_number, temperature FROM telemetry WHERE serial_number IN (:deviceFilter)';

  it('binds scope rows, forces read-only after that write, sets the role, and rolls back on success', async () => {
    const rows = await executeGuardedQuery(rdsMock as unknown as RDSDataClient, target, query, ['allowed', "o'brien", 'allowed,victim']);

    expect(rows).toEqual([{ serial_number: 'allowed', temperature: 21 }]);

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
      "SELECT serial_number, temperature FROM analytics.telemetry WHERE serial_number IN ('allowed', 'o''brien', 'allowed,victim')",
    ]);

    for (const statement of statements) {
      expect(statement.transactionId).toBe('tx-1');
    }

    const bindScope = statements[0];
    expect(bindScope.sql).toBe(GUARDED_SETUP_SQL.bindScope);
    expect(bindScope.sql).not.toContain('allowed');
    expect(bindScope.sql).not.toContain('set_config');
    expect(bindScope.parameters).toEqual([
      {
        name: 'serials',
        typeHint: 'JSON',
        value: { stringValue: '["allowed","o\'brien","allowed,victim"]' },
      },
    ]);

    const rollbacks = rdsMock.commandCalls(RollbackTransactionCommand);
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0].args[0].input.transactionId).toBe('tx-1');
    expect(rdsMock.commandCalls(ExecuteStatementCommand).length).toBe(statements.length);
  });

  it('rolls back when the model statement fails and still rejects the error', async () => {
    rdsMock.on(ExecuteStatementCommand).callsFake((input) => {
      if (input.sql === GUARDED_SETUP_SQL.scopeBound) {
        return { records: [[{ booleanValue: true }]] };
      }
      if (typeof input.sql === 'string' && input.sql.startsWith('SELECT serial_number')) {
        throw new Error('statement timeout');
      }
      return {};
    });

    await expect(
      executeGuardedQuery(rdsMock as unknown as RDSDataClient, target, query, ['allowed']),
    ).rejects.toThrow('statement timeout');

    expect(rdsMock.commandCalls(RollbackTransactionCommand)).toHaveLength(1);
    const sql = rdsMock.commandCalls(ExecuteStatementCommand).map((call) => call.args[0].input.sql);
    expect(sql).toContain(GUARDED_SETUP_SQL.setRole);
    expect(sql).toContain(GUARDED_SETUP_SQL.bindScope);
    expect(sql[0]).toBe(GUARDED_SETUP_SQL.bindScope);
    expect(sql[2]).toBe(GUARDED_SETUP_SQL.readOnly);
  });

  it('rolls back when a setup statement fails', async () => {
    rdsMock.on(ExecuteStatementCommand).rejects(new Error('cluster unavailable'));

    await expect(
      executeGuardedQuery(rdsMock as unknown as RDSDataClient, target, query, ['allowed']),
    ).rejects.toThrow('cluster unavailable');

    expect(rdsMock.commandCalls(RollbackTransactionCommand)).toHaveLength(1);
  });

  it('does not roll back when the transaction never starts', async () => {
    rdsMock.on(BeginTransactionCommand).rejects(new Error('begin failed'));

    await expect(
      executeGuardedQuery(rdsMock as unknown as RDSDataClient, target, query, ['allowed']),
    ).rejects.toThrow('begin failed');

    expect(rdsMock.commandCalls(RollbackTransactionCommand)).toHaveLength(0);
    expect(rdsMock.commandCalls(ExecuteStatementCommand)).toHaveLength(0);
  });

  it('refuses an empty scope before opening a transaction', async () => {
    await expect(
      executeGuardedQuery(rdsMock as unknown as RDSDataClient, target, query, []),
    ).rejects.toThrow(/Device scope is required/);
    expect(rdsMock.commandCalls(BeginTransactionCommand)).toHaveLength(0);
  });

  it('rolls back when the scope insert does not bind a row', async () => {
    rdsMock.on(ExecuteStatementCommand).callsFake((input) => {
      if (input.sql === GUARDED_SETUP_SQL.scopeBound) {
        return { records: [[{ booleanValue: false }]] };
      }
      return {};
    });

    await expect(
      executeGuardedQuery(rdsMock as unknown as RDSDataClient, target, query, ['allowed']),
    ).rejects.toThrow(/Device scope is required/);

    const sql = rdsMock.commandCalls(ExecuteStatementCommand).map((call) => call.args[0].input.sql);
    expect(sql).toEqual([GUARDED_SETUP_SQL.bindScope, GUARDED_SETUP_SQL.scopeBound]);
    expect(rdsMock.commandCalls(RollbackTransactionCommand)).toHaveLength(1);
  });

  it('rejects SELECT INTO before opening a transaction', async () => {
    await expect(
      executeGuardedQuery(
        rdsMock as unknown as RDSDataClient,
        target,
        'SELECT 1 INTO public.stolen',
        ['allowed'],
      ),
    ).rejects.toThrow(/SELECT INTO/);
    expect(rdsMock.commandCalls(BeginTransactionCommand)).toHaveLength(0);
  });
});

describe('chat_reader manual check script', () => {
  const script = fs.readFileSync(
    path.join(__dirname, '../../scripts/chat-reader-rls-check.sql'),
    'utf8',
  );

  it('documents each known bypass and the expected database result', () => {
    const required = [
      'OR 1=1',
      'UNION ALL',
      'literal serial',
      'rag_documents',
      'match_rag_documents',
      'global-rag',
      'allowed-rag',
      'pinned-rag',
      'public.users',
      'device_stats',
      'TABLE',
      'query_to_xml',
      'table_to_xml',
      'cursor_to_xml',
      'SELECT INTO',
      'ORDER BY set_config',
      'MATERIALIZED',
      'LATERAL',
      'prepared statement',
      'chat_scope',
      '0 rows',
      'permission denied',
      'chat_session',
      '<insufficient privilege>',
      'telemetry_2099_q1',
      'statement_timeout',
      'session_authorization',
      'songbird_writer_repro',
    ];
    for (const phrase of required) {
      expect(script).toContain(phrase);
    }
  });
});
