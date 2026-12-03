import { describe, it, expect, beforeEach } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { RDSDataClient, ExecuteStatementCommand } from '@aws-sdk/client-rds-data';
import { analyticsSchemaStatements, handler, splitSqlStatements } from './init-schema';

const rdsMock = mockClient(RDSDataClient);

beforeEach(() => {
  rdsMock.reset();
});

describe('init-schema handler', () => {
  it('returns 200 on successful schema initialization', async () => {
    rdsMock.on(ExecuteStatementCommand).resolves({});

    const result = await handler();

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body);
    expect(body.message).toBe('Analytics schema initialized successfully');
  });

  it('executes multiple SQL statements from SCHEMA_SQL', async () => {
    rdsMock.on(ExecuteStatementCommand).resolves({});

    await handler();

    // The schema has many statements (CREATE SCHEMA, CREATE TABLE, CREATE INDEX, etc.)
    const calls = rdsMock.commandCalls(ExecuteStatementCommand);
    expect(calls.length).toBeGreaterThan(10);
  });

  it('passes correct cluster, secret, and database ARNs', async () => {
    rdsMock.on(ExecuteStatementCommand).resolves({});

    await handler();

    const calls = rdsMock.commandCalls(ExecuteStatementCommand);
    const firstCall = calls[0].args[0].input;
    expect(firstCall.resourceArn).toBe(process.env.CLUSTER_ARN);
    expect(firstCall.secretArn).toBe(process.env.SECRET_ARN);
    expect(firstCall.database).toBe(process.env.DATABASE_NAME);
  });

  it('ignores "already exists" errors and continues', async () => {
    let callCount = 0;
    rdsMock.on(ExecuteStatementCommand).callsFake(() => {
      callCount++;
      if (callCount === 2) {
        throw new Error('relation "analytics.devices" already exists');
      }
      return {};
    });

    const result = await handler();

    expect(result.statusCode).toBe(200);
    // Should have continued past the error
    const calls = rdsMock.commandCalls(ExecuteStatementCommand);
    expect(calls.length).toBeGreaterThan(2);
  });

  it('throws on non-"already exists" errors', async () => {
    rdsMock.on(ExecuteStatementCommand).rejects(new Error('permission denied'));

    await expect(handler()).rejects.toThrow('permission denied');
  });

  it('strips comment-only lines from SQL statements', async () => {
    rdsMock.on(ExecuteStatementCommand).resolves({});

    await handler();

    const calls = rdsMock.commandCalls(ExecuteStatementCommand);
    for (const call of calls) {
      const sql = call.args[0].input.sql!;
      const lines = sql.split('\n');
      for (const line of lines) {
        expect(line.trim().startsWith('--')).toBe(false);
      }
    }
  });

  it('does not execute empty statements', async () => {
    rdsMock.on(ExecuteStatementCommand).resolves({});

    await handler();

    const calls = rdsMock.commandCalls(ExecuteStatementCommand);
    for (const call of calls) {
      const sql = call.args[0].input.sql!;
      expect(sql.trim().length).toBeGreaterThan(0);
    }
  });

  it('includes CREATE SCHEMA statement', async () => {
    rdsMock.on(ExecuteStatementCommand).resolves({});

    await handler();

    const calls = rdsMock.commandCalls(ExecuteStatementCommand);
    const sqlStatements = calls.map(c => c.args[0].input.sql!.toLowerCase());
    expect(sqlStatements.some(s => s.includes('create schema'))).toBe(true);
  });

  it('includes analytics tables (devices, telemetry, locations, alerts, journeys)', async () => {
    rdsMock.on(ExecuteStatementCommand).resolves({});

    await handler();

    const calls = rdsMock.commandCalls(ExecuteStatementCommand);
    const sqlStatements = calls.map(c => c.args[0].input.sql!.toLowerCase());

    expect(sqlStatements.some(s => s.includes('analytics.devices'))).toBe(true);
    expect(sqlStatements.some(s => s.includes('analytics.telemetry'))).toBe(true);
    expect(sqlStatements.some(s => s.includes('analytics.locations'))).toBe(true);
    expect(sqlStatements.some(s => s.includes('analytics.alerts'))).toBe(true);
    expect(sqlStatements.some(s => s.includes('analytics.journeys'))).toBe(true);
  });

  it('includes rag_documents table with vector extension', async () => {
    rdsMock.on(ExecuteStatementCommand).resolves({});

    await handler();

    const calls = rdsMock.commandCalls(ExecuteStatementCommand);
    const sqlStatements = calls.map(c => c.args[0].input.sql!.toLowerCase());

    expect(sqlStatements.some(s => s.includes('create extension') && s.includes('vector'))).toBe(true);
    expect(sqlStatements.some(s => s.includes('analytics.rag_documents'))).toBe(true);
  });

  it('creates chat_reader with SELECT only on the five chat tables and revokes PUBLIC', async () => {
    rdsMock.on(ExecuteStatementCommand).resolves({});

    await handler();

    const sqlStatements = rdsMock.commandCalls(ExecuteStatementCommand)
      .map(c => c.args[0].input.sql!.replace(/\s+/g, ' ').trim());
    const lower = sqlStatements.map(s => s.toLowerCase());

    expect(lower.some(s => s.includes('create role chat_reader nologin'))).toBe(true);
    expect(lower.some(s => s.includes('create role chat_scope_owner nologin'))).toBe(true);
    expect(lower.some(s => s.includes('grant chat_reader to current_user with inherit false, set true'))).toBe(true);
    expect(lower.some(s => s.includes("current_setting('app.device_serials'"))).toBe(false);
    expect(lower.some(s => s.includes('revoke chat_scope_owner from current_user'))).toBe(true);
    expect(lower.some(s => s.includes('grant usage on schema analytics to chat_reader'))).toBe(true);
    expect(lower.some(s => s.includes('revoke select on %s from public') && s.includes('analytics'))).toBe(true);
    expect(lower.some(s => s.includes('revoke create on schema public from public'))).toBe(true);
    expect(lower.some(s => s.includes('revoke all on schema public from chat_reader'))).toBe(true);

    const grantSelect = lower.find(s => s.startsWith('grant select on table'));
    expect(grantSelect).toBeDefined();
    for (const table of ['devices', 'telemetry', 'locations', 'alerts', 'journeys']) {
      expect(grantSelect).toContain(`analytics.${table}`);
    }
    expect(grantSelect).not.toContain('rag_documents');
    expect(grantSelect).not.toContain('device_stats');
    expect(lower.some(s => s.includes('grant select on all tables in schema analytics to public'))).toBe(false);

    const migration = lower.find((s) => s.includes('create or replace function chat_private.bind_scope'));
    expect(migration).toBeDefined();
    expect(migration).toContain('revoke chat_scope_owner from current_user');
    expect(migration).toContain('security definer');
    expect(migration).toContain('set search_path = pg_catalog, chat_private');
    expect(migration).toContain('chat_private.allowed_serials');
    expect(migration).toContain('chat_private.scope_is_bound');
    expect(migration).toContain('grant chat_scope_owner to current_user with set true, inherit false');
    expect(migration?.indexOf('revoke chat_scope_owner from current_user')).toBeGreaterThan(
      migration!.lastIndexOf('create or replace function'),
    );

    for (const table of ['devices', 'telemetry', 'locations', 'alerts', 'journeys']) {
      expect(lower.some(s => s.includes(`alter table analytics.${table} enable row level security`))).toBe(true);
      expect(lower.some(s => s.includes(`alter table analytics.${table} force row level security`))).toBe(true);
      expect(lower.some(s =>
        s.includes(`create policy chat_reader_device_scope on analytics.${table}`)
        && s.includes('as permissive for select to public')
        && s.includes('chat_private.scope_is_bound()')
        && s.includes('chat_private.allowed_serials()'),
      )).toBe(true);
      expect(lower.some(s =>
        s.includes(`create policy chat_reader_must_match_scope on analytics.${table}`)
        && s.includes('as restrictive for select to chat_reader'),
      )).toBe(true);
    }
    expect(lower.some(s => s.includes('alter table analytics.telemetry_2026_q1 force row level security'))).toBe(true);
    expect(lower.some(s => s.includes('alter table analytics.rag_documents force row level security'))).toBe(true);
    expect(lower.some(s => s.includes('alter materialized view analytics.device_stats owner to chat_scope_owner'))).toBe(true);
  });

  it('keeps the chat_private migration in one statement', () => {
    const statements = analyticsSchemaStatements().map((sql) => sql.toLowerCase());
    const migrations = statements.filter((sql) => sql.includes('chat_private.bind_scope'));
    expect(migrations).toHaveLength(1);
    expect(migrations[0].startsWith('do $migrate$')).toBe(true);
    const broken = splitSqlStatements("DO $t$ BEGIN PERFORM 'a;b'; END $t$; SELECT 1;");
    expect(broken).toHaveLength(2);
    expect(broken[0]).toContain('a;b');
    expect(broken[1]).toBe('SELECT 1');
  });

  it('retains the schema and does not call RDS on custom-resource delete', async () => {
    const result = await handler({
      RequestType: 'Delete',
      PhysicalResourceId: 'songbird-analytics-schema',
    });

    expect(result.PhysicalResourceId).toBe('songbird-analytics-schema');
    expect(JSON.parse(result.body).message).toBe('Analytics schema retained');
    expect(rdsMock.commandCalls(ExecuteStatementCommand)).toHaveLength(0);
  });
});
