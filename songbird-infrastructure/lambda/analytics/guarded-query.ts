/**
 * Database-enforced execution of model-generated analytics SQL.
 *
 * The security boundary is the database, not this module:
 *   - the session SET LOCAL ROLE chat_reader (SELECT on five tables only)
 *   - row-level security on those tables, keyed by app.device_serials
 *   - the transaction is read-only and is always rolled back
 *
 * validateChatSQL is a UX pre-check (one SELECT/WITH, no SELECT INTO). It is
 * not the boundary. :deviceFilter is still rewritten for the existing prompts.
 *
 * RDS Data API runs each ExecuteStatement as a single prepared statement, so
 * the model query cannot smuggle a second command. current_setting() is
 * STABLE, so a set_config() call inside that one statement cannot widen the
 * RLS predicate for the statement itself. Do not send any further statement
 * as chat_reader before rolling back: a later statement would observe a GUC
 * changed by the model query.
 */

import {
  RDSDataClient,
  BeginTransactionCommand,
  ExecuteStatementCommand,
  RollbackTransactionCommand,
  type ExecuteStatementResponse,
  type Field,
  type SqlParameter,
} from '@aws-sdk/client-rds-data';
import { parse, type Statement } from 'pgsql-ast-parser';

export const CHAT_READER_ROLE = 'chat_reader';
export const DEVICE_SERIALS_SETTING = 'app.device_serials';
export const STATEMENT_TIMEOUT = '15s';

/** Statements issued before the model query, in order. */
export const GUARDED_SETUP_SQL = {
  readOnly: 'SET TRANSACTION READ ONLY',
  defaultReadOnly: 'SET LOCAL default_transaction_read_only = on',
  timeout: `SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`,
  setRole: `SET LOCAL ROLE ${CHAT_READER_ROLE}`,
  setSerials: `SELECT set_config('${DEVICE_SERIALS_SETTING}', :serials, true)`,
} as const;

const ANALYTICS_TABLES = ['devices', 'telemetry', 'locations', 'alerts', 'journeys'];

export interface GuardedQueryTarget {
  resourceArn: string;
  secretArn: string;
  database: string;
}

export function substituteDeviceFilter(sql: string, deviceSerialNumbers: string[]): string {
  const deviceList = deviceSerialNumbers
    .map((serial) => `'${serial.replace(/'/g, "''")}'`)
    .join(', ');
  return sql.replaceAll(':deviceFilter', deviceList);
}

export function applyAnalyticsSchema(sql: string): string {
  let rewritten = sql;
  for (const table of ANALYTICS_TABLES) {
    rewritten = rewritten.replace(
      new RegExp(`(?<!analytics\\.)\\b(${table})\\b`, 'gi'),
      'analytics.$1',
    );
  }
  return rewritten;
}

/**
 * Reject SQL that is not a single read-only SELECT/WITH, and reject SELECT INTO.
 * Parse failures are reported as user-facing errors. Authorization is not decided here.
 */
export function validateChatSQL(sql: string): void {
  const trimmed = sql.trim();
  if (!trimmed) {
    throw new Error('SQL query is empty');
  }

  const normalized = normalizeForParse(trimmed);
  if (!normalized) {
    throw new Error('SQL query is empty');
  }

  if (looksLikeSelectInto(normalized)) {
    throw new Error('SELECT INTO is not allowed');
  }

  let statements: Statement[];
  try {
    statements = parse(normalized);
  } catch (error) {
    const detail = error instanceof Error ? error.message.split('\n')[0] : 'invalid syntax';
    throw new Error(`SQL could not be parsed as a PostgreSQL statement: ${detail}`);
  }

  if (statements.length !== 1) {
    throw new Error('Only a single SQL statement is allowed');
  }

  assertReadOnlySelect(statements[0]);
}

export async function executeGuardedQuery(
  rds: RDSDataClient,
  target: GuardedQueryTarget,
  sql: string,
  deviceSerialNumbers: string[],
): Promise<Record<string, unknown>[]> {
  assertSerialScope(deviceSerialNumbers);
  validateChatSQL(sql);

  // Prefix known tables before substituting serials so a serial cannot be
  // rewritten by the table-name pass. Substitution is quote-doubled; RLS is
  // what actually limits rows.
  const finalSQL = substituteDeviceFilter(applyAnalyticsSchema(sql), deviceSerialNumbers);
  if (/\$\d+/.test(finalSQL)) {
    throw new Error(
      'Generated SQL contains unsupported positional parameters ($1, $2, ...). Please rephrase your question.',
    );
  }
  validateChatSQL(finalSQL);

  let transactionId: string | undefined;
  try {
    const begin = await rds.send(new BeginTransactionCommand({
      resourceArn: target.resourceArn,
      secretArn: target.secretArn,
      database: target.database,
    }));
    transactionId = begin.transactionId;
    if (!transactionId) {
      throw new Error('Failed to begin read-only query transaction');
    }

    const exec = (statement: string, parameters?: SqlParameter[]) =>
      rds.send(new ExecuteStatementCommand({
        resourceArn: target.resourceArn,
        secretArn: target.secretArn,
        database: target.database,
        transactionId,
        sql: statement,
        parameters,
      }));

    // SET TRANSACTION must be the first statement in the transaction or
    // PostgreSQL will not enforce read-only.
    await exec(GUARDED_SETUP_SQL.readOnly);
    await exec(GUARDED_SETUP_SQL.defaultReadOnly);
    await exec(GUARDED_SETUP_SQL.timeout);
    await exec(GUARDED_SETUP_SQL.setRole);
    await exec(GUARDED_SETUP_SQL.setSerials, [{
      name: 'serials',
      value: { stringValue: deviceSerialNumbers.join(',') },
    }]);

    console.log('Executing guarded SQL:', finalSQL);

    const response = await rds.send(new ExecuteStatementCommand({
      resourceArn: target.resourceArn,
      secretArn: target.secretArn,
      database: target.database,
      transactionId,
      sql: finalSQL,
      includeResultMetadata: true,
    }));

    return mapRecords(response);
  } finally {
    if (transactionId) {
      try {
        await rds.send(new RollbackTransactionCommand({
          resourceArn: target.resourceArn,
          secretArn: target.secretArn,
          transactionId,
        }));
      } catch (rollbackError) {
        // The model statement never commits. A failed rollback must not hide
        // the query result or the query error; the transaction times out server-side.
        console.error('Failed to roll back chat query transaction', rollbackError);
      }
    }
  }
}

function assertSerialScope(deviceSerialNumbers: string[]): void {
  if (deviceSerialNumbers.length === 0) {
    throw new Error('Device scope is required to execute a query');
  }
  for (const serial of deviceSerialNumbers) {
    if (serial.length === 0 || serial !== serial.trim()) {
      throw new Error('Device serial numbers must be non-empty');
    }
    // The RLS predicate splits this list on comma. A comma would widen scope.
    if (/[,\u0000\r\n]/.test(serial)) {
      throw new Error('Device serial numbers cannot contain commas');
    }
  }
}

function assertReadOnlySelect(statement: Statement): void {
  switch (statement.type) {
    case 'select':
      if (statement.for) {
        throw new Error('Row locking clauses are not allowed');
      }
      return;
    case 'union':
    case 'union all':
      assertReadOnlySelect(statement.left);
      assertReadOnlySelect(statement.right);
      return;
    case 'values':
      return;
    case 'with':
      for (const binding of statement.bind) {
        assertReadOnlySelect(binding.statement);
      }
      assertReadOnlySelect(statement.in);
      return;
    case 'with recursive':
      assertReadOnlySelect(statement.bind);
      assertReadOnlySelect(statement.in);
      return;
    default:
      throw new Error('Only SELECT queries are allowed');
  }
}

function normalizeForParse(sql: string): string {
  let current = sql.trim().replace(/;+\s*$/g, '').trim();
  current = current.replaceAll(':deviceFilter', 'NULL');

  for (let i = 0; i < 20; i++) {
    const withoutComments = stripLeadingComments(current).trim();
    const unwrapped = unwrapOuterParens(withoutComments).trim();
    if (unwrapped === current) {
      break;
    }
    current = unwrapped;
  }
  return current;
}

function stripLeadingComments(sql: string): string {
  let current = sql;
  while (current.length > 0) {
    if (current.startsWith('--')) {
      const newline = current.indexOf('\n');
      current = (newline === -1 ? '' : current.slice(newline + 1)).trimStart();
      continue;
    }
    if (current.startsWith('/*')) {
      const end = current.indexOf('*/');
      if (end === -1) {
        break;
      }
      current = current.slice(end + 2).trimStart();
      continue;
    }
    break;
  }
  return current;
}

function unwrapOuterParens(sql: string): string {
  if (!sql.startsWith('(')) {
    return sql;
  }
  const closeAt = matchingParen(sql);
  if (closeAt === sql.length - 1) {
    return sql.slice(1, -1);
  }
  return sql;
}

function matchingParen(sql: string): number {
  let depth = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      const newline = sql.indexOf('\n', i);
      i = newline === -1 ? sql.length : newline + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '$') {
      const marker = sql.slice(i).match(/^\$([A-Za-z0-9_]*)\$/);
      if (marker) {
        const closer = `$${marker[1]}$`;
        const end = sql.indexOf(closer, i + marker[0].length);
        i = end === -1 ? sql.length : end + closer.length;
        continue;
      }
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
    i++;
  }
  return -1;
}

function looksLikeSelectInto(sql: string): boolean {
  return /\bselect\b[\s\S]*\binto\b/i.test(maskStringsAndComments(sql));
}

function maskStringsAndComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      const newline = sql.indexOf('\n', i);
      i = newline === -1 ? sql.length : newline;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += ' ';
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      out += "''";
      continue;
    }
    if (ch === '$') {
      const marker = sql.slice(i).match(/^\$([A-Za-z0-9_]*)\$/);
      if (marker) {
        const closer = `$${marker[1]}$`;
        const end = sql.indexOf(closer, i + marker[0].length);
        i = end === -1 ? sql.length : end + closer.length;
        out += "''";
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function mapRecords(response: ExecuteStatementResponse): Record<string, unknown>[] {
  if (!response.records) {
    return [];
  }
  const columnMetadata = response.columnMetadata || [];
  return response.records.map((record) => {
    const row: Record<string, unknown> = {};
    record.forEach((field, index) => {
      const columnName = columnMetadata[index]?.name || `column_${index}`;
      row[columnName] = fieldValue(field);
    });
    return row;
  });
}

function fieldValue(field: Field): unknown {
  if (field.stringValue !== undefined) {
    return field.stringValue;
  }
  if (field.longValue !== undefined) {
    return field.longValue;
  }
  if (field.doubleValue !== undefined) {
    return field.doubleValue;
  }
  if (field.booleanValue !== undefined) {
    return field.booleanValue;
  }
  if (field.isNull) {
    return null;
  }
  return null;
}
