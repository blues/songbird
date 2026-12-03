/**
 * One chat_session transaction that binds device scope and becomes chat_reader.
 *
 * bind_scope runs first. SET LOCAL transaction_read_only follows that insert.
 * SET LOCAL ROLE chat_reader is last, so the statements inside `run` cannot
 * see rows as chat_session. The transaction is rolled back: chat reads do
 * not commit. The Data API secret for this helper is whatever the caller
 * passes. Chat passes the chat_session secret, never the cluster master.
 */

import {
  RDSDataClient,
  BeginTransactionCommand,
  ExecuteStatementCommand,
  RollbackTransactionCommand,
  type ExecuteStatementResponse,
  type SqlParameter,
} from '@aws-sdk/client-rds-data';

export const CHAT_READER_ROLE = 'chat_reader';
export const STATEMENT_TIMEOUT = '15s';

export const GUARDED_SETUP_SQL = {
  bindScope:
    'SELECT chat_private.bind_scope(ARRAY(SELECT jsonb_array_elements_text(:serials::jsonb)))',
  scopeBound: 'SELECT chat_private.scope_is_bound() AS bound',
  readOnly: 'SET LOCAL transaction_read_only = on',
  timeout: `SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`,
  setRole: `SET LOCAL ROLE ${CHAT_READER_ROLE}`,
} as const;

export interface GuardedQueryTarget {
  resourceArn: string;
  secretArn: string;
  database: string;
}

export type ChatReaderStatement = (
  statement: string,
  parameters?: SqlParameter[],
  options?: { includeResultMetadata?: boolean },
) => Promise<ExecuteStatementResponse>;

export function assertSerialScope(deviceSerialNumbers: string[]): void {
  if (deviceSerialNumbers.length === 0) {
    throw new Error('Device scope is required to execute a query');
  }
  for (const serial of deviceSerialNumbers) {
    if (serial.length === 0 || serial !== serial.trim() || serial.includes('\u0000')) {
      throw new Error('Device serial numbers must be non-empty');
    }
  }
}

export async function withBoundChatReader<T>(
  rds: RDSDataClient,
  target: GuardedQueryTarget,
  deviceSerialNumbers: string[],
  run: (exec: ChatReaderStatement) => Promise<T>,
): Promise<T> {
  assertSerialScope(deviceSerialNumbers);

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

    const exec: ChatReaderStatement = (statement, parameters, options) =>
      rds.send(new ExecuteStatementCommand({
        resourceArn: target.resourceArn,
        secretArn: target.secretArn,
        database: target.database,
        transactionId,
        sql: statement,
        parameters,
        includeResultMetadata: options?.includeResultMetadata,
      }));

    await exec(GUARDED_SETUP_SQL.bindScope, [{
      name: 'serials',
      typeHint: 'JSON',
      value: { stringValue: JSON.stringify(deviceSerialNumbers) },
    }]);
    const bound = await exec(GUARDED_SETUP_SQL.scopeBound);
    if (bound.records?.[0]?.[0]?.booleanValue !== true) {
      throw new Error('Device scope is required to execute a query');
    }
    await exec(GUARDED_SETUP_SQL.readOnly);
    await exec(GUARDED_SETUP_SQL.timeout);
    await exec(GUARDED_SETUP_SQL.setRole);
    return await run(exec);
  } finally {
    if (transactionId) {
      try {
        await rds.send(new RollbackTransactionCommand({
          resourceArn: target.resourceArn,
          secretArn: target.secretArn,
          transactionId,
        }));
      } catch (rollbackError) {
        console.error('Failed to roll back chat query transaction', rollbackError);
      }
    }
  }
}
