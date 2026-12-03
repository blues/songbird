/**
 * Database-enforced execution of model-generated analytics SQL.
 *
 * The security boundary is the database, not this module:
 *   - chat_private.chat_scope holds the allowed serials for this transaction id.
 *     The table is owned by chat_scope_owner. chat_reader cannot read or write
 *     it, and the session user cannot SET ROLE to chat_scope_owner.
 *   - bind_scope() is SECURITY DEFINER and runs before the role switch. The
 *     model statement never gets a writable transaction.
 *   - Row level security is FORCEd. allowed_serials() reads the scope table.
 *     set_config cannot change those rows. A STABLE marker on that function
 *     does not freeze a GUC; there is no app.device_serials setting.
 *   - SET LOCAL transaction_read_only happens after the insert. PostgreSQL
 *     allows that direction and rejects turning it back off (SQLSTATE 25001).
 *   - The Data API secret for this module is the chat_session login, not the
 *     cluster master. set_config('role','none') returns to chat_session.
 *     chat_session owns nothing, is not a member of the master role, and has
 *     no table grants, so that reset is permission denied on every chat
 *     table. It also cannot read other backends in pg_stat_activity
 *     (query text is '<insufficient privilege>').
 *   - statement_timeout is set on the chat_session role and again here with
 *     SET LOCAL. set_config('statement_timeout','0',true) clears both.
 *     PostgreSQL 16 has no non-overridable statement timeout for a
 *     non-superuser (transaction_timeout arrives in PostgreSQL 17, and this
 *     cluster is Aurora PostgreSQL 16). The chat and rerun Lambda timeouts
 *     (60s) are the hard cap on the caller.
 *
 * validateChatSQL is a UX pre-check. Refusing set_config and the query_to_xml
 * family there is defense in depth, not the boundary. :deviceFilter is still
 * rewritten for the existing prompts.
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
export const STATEMENT_TIMEOUT = '15s';

/**
 * One Data API transaction, in order. The insert must precede the read-only
 * switch. PostgreSQL accepts SET LOCAL transaction_read_only = on after a
 * write in the same transaction, and txid_current() still returns that xid.
 */
export const GUARDED_SETUP_SQL = {
  bindScope:
    'SELECT chat_private.bind_scope(ARRAY(SELECT jsonb_array_elements_text(:serials::jsonb)))',
  scopeBound: 'SELECT chat_private.scope_is_bound() AS bound',
  readOnly: 'SET LOCAL transaction_read_only = on',
  timeout: `SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`,
  setRole: `SET LOCAL ROLE ${CHAT_READER_ROLE}`,
} as const;

const DENIED_FUNCTIONS = new Set([
  'set_config',
  'query_to_xml',
  'query_to_xmlschema',
  'query_to_xml_and_xmlschema',
  'cursor_to_xml',
  'cursor_to_xmlschema',
  'table_to_xml',
  'table_to_xmlschema',
  'table_to_xml_and_xmlschema',
  'schema_to_xml',
  'schema_to_xmlschema',
  'schema_to_xml_and_xmlschema',
  'database_to_xml',
  'database_to_xmlschema',
  'database_to_xml_and_xmlschema',
]);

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
  assertNoDeniedFunctions(statements[0]);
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

    await exec(GUARDED_SETUP_SQL.bindScope, [{
      name: 'serials',
      typeHint: 'JSON',
      value: { stringValue: JSON.stringify(deviceSerialNumbers) },
    }]);
    const bound = await exec(GUARDED_SETUP_SQL.scopeBound);
    if (!scopeIsBound(bound)) {
      throw new Error('Device scope is required to execute a query');
    }
    // Allowed after the insert. A later set_config('transaction_read_only','off')
    // fails with SQLSTATE 25001, including after set_config('role','none').
    await exec(GUARDED_SETUP_SQL.readOnly);
    await exec(GUARDED_SETUP_SQL.timeout);
    await exec(GUARDED_SETUP_SQL.setRole);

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
    if (serial.length === 0 || serial !== serial.trim() || serial.includes('\u0000')) {
      throw new Error('Device serial numbers must be non-empty');
    }
  }
}

function scopeIsBound(response: ExecuteStatementResponse): boolean {
  return response.records?.[0]?.[0]?.booleanValue === true;
}

function assertNoDeniedFunctions(node: unknown): void {
  if (!node || typeof node !== 'object') {
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      assertNoDeniedFunctions(item);
    }
    return;
  }
  const record = node as Record<string, unknown>;
  if (record.type === 'call' && record.function && typeof record.function === 'object') {
    const name = (record.function as { name?: string }).name;
    if (name && DENIED_FUNCTIONS.has(name.toLowerCase())) {
      throw new Error(`Function ${name} is not allowed`);
    }
  }
  for (const value of Object.values(record)) {
    assertNoDeniedFunctions(value);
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
