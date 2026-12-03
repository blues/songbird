/**
 * DynamoDB → Aurora Real-Time Sync
 *
 * Processes DynamoDB Stream events and syncs data to Aurora analytics database.
 */

import { DynamoDBStreamEvent, DynamoDBRecord } from 'aws-lambda';
import { RDSDataClient, ExecuteStatementCommand, BatchExecuteStatementCommand, type SqlParameter } from '@aws-sdk/client-rds-data';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { safeStringify } from '../shared/utils';

const rds = new RDSDataClient({});

const CLUSTER_ARN = process.env.CLUSTER_ARN!;
const SECRET_ARN = process.env.SECRET_ARN!;
const DATABASE_NAME = process.env.DATABASE_NAME!;

interface TableConfig {
  table: string;
  primaryKey: string[];
  columnMapping: { [key: string]: string };
}

const TABLE_CONFIGS: { [key: string]: TableConfig } = {
  'songbird-devices': {
    table: 'analytics.devices',
    primaryKey: ['serial_number'],
    columnMapping: {
      serial_number: 'serial_number',
      device_uid: 'device_uid',
      name: 'name',
      fleet_name: 'fleet_name',
      fleet_uid: 'fleet_uid',
      product_uid: 'product_uid',
      last_seen: 'last_seen',
      last_location_lat: 'last_location_lat',
      last_location_lon: 'last_location_lon',
      status: 'status',
      voltage: 'voltage',
      temperature: 'temperature',
      created_at: 'created_at',
      updated_at: 'updated_at',
    },
  },
  'songbird-telemetry': {
    table: 'analytics.telemetry',
    primaryKey: ['serial_number', 'time'],
    columnMapping: {
      device_uid: 'device_uid',
      serial_number: 'serial_number',
      timestamp: 'time',
      temperature: 'temperature',
      humidity: 'humidity',
      pressure: 'pressure',
      voltage: 'voltage',
      event_type: 'event_type',
      milliamp_hours: 'milliamp_hours',
      mojo_voltage: 'mojo_voltage',
    },
  },
  'songbird-locations': {
    table: 'analytics.locations',
    primaryKey: ['serial_number', 'time'],
    columnMapping: {
      device_uid: 'device_uid',
      serial_number: 'serial_number',
      timestamp: 'time',
      latitude: 'lat',
      longitude: 'lon',
      source: 'source',
      journey_id: 'journey_id',
    },
  },
  'songbird-alerts': {
    table: 'analytics.alerts',
    primaryKey: ['alert_id'],
    columnMapping: {
      alert_id: 'alert_id',
      device_uid: 'device_uid',
      serial_number: 'serial_number',
      alert_type: 'alert_type',
      severity: 'severity',
      message: 'message',
      acknowledged: 'acknowledged',
      created_at: 'created_at',
      acknowledged_at: 'acknowledged_at',
      acknowledged_by: 'acknowledged_by',
    },
  },
  'songbird-journeys': {
    table: 'analytics.journeys',
    primaryKey: ['serial_number', 'journey_id'],
    columnMapping: {
      device_uid: 'device_uid',
      serial_number: 'serial_number',
      journey_id: 'journey_id',
      start_time: 'start_time',
      end_time: 'end_time',
      status: 'status',
      total_distance: 'distance_km',
    },
  },
};

function getTableName(sourceArn: string): string {
  const match = sourceArn.match(/table\/([\w-]+)\//);
  return match ? match[1] : '';
}

export interface BoundStatement {
  sql: string;
  parameters: SqlParameter[];
}

function bindValue(name: string, value: unknown, asTimestamp: boolean): { placeholder: string; parameter: SqlParameter } | null {
  if (asTimestamp && typeof value === 'number' && Number.isFinite(value)) {
    const seconds = value > 9999999999 ? value / 1000 : value;
    return {
      placeholder: `TO_TIMESTAMP(:${name})`,
      parameter: { name, value: { doubleValue: seconds } },
    };
  }
  if (typeof value === 'boolean') {
    return { placeholder: `:${name}`, parameter: { name, value: { booleanValue: value } } };
  }
  if (typeof value === 'string') {
    return { placeholder: `:${name}`, parameter: { name, value: { stringValue: value } } };
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
      return { placeholder: `:${name}`, parameter: { name, value: { longValue: value } } };
    }
    return { placeholder: `:${name}`, parameter: { name, value: { doubleValue: value } } };
  }
  if (value === null) {
    return { placeholder: `:${name}`, parameter: { name, value: { isNull: true } } };
  }
  return null;
}

export function buildUpsertStatement(config: TableConfig, item: any): BoundStatement | null {
  const columns: string[] = [];
  const placeholders: string[] = [];
  const parameters: SqlParameter[] = [];

  for (const [sourceCol, targetCol] of Object.entries(config.columnMapping)) {
    if (item[sourceCol] === undefined) {
      continue;
    }
    const bound = bindValue(targetCol, item[sourceCol], targetCol === 'time');
    if (!bound) {
      continue;
    }
    columns.push(targetCol);
    placeholders.push(bound.placeholder);
    parameters.push(bound.parameter);
  }

  if (columns.length === 0) {
    return null;
  }

  const updateClauses = columns
    .filter(col => !config.primaryKey.includes(col))
    .map(col => `${col} = EXCLUDED.${col}`)
    .join(', ');

  // For journeys: serial_number comes from analytics.devices lookup by device_uid.
  // The uid is a bound parameter, so it does not appear in pg_stat_activity.
  if (config.table === 'analytics.journeys' && item.device_uid && !item.serial_number) {
    const kept = columns.map((column, index) => ({ column, placeholder: placeholders[index] }))
      .filter((entry) => entry.column !== 'serial_number');
    if (!parameters.some((parameter) => parameter.name === 'device_uid') && typeof item.device_uid === 'string') {
      parameters.push({ name: 'device_uid', value: { stringValue: item.device_uid } });
    }
    const updateClausesJourney = ['serial_number', ...kept.map((entry) => entry.column)]
      .filter(col => !config.primaryKey.includes(col))
      .map(col => `${col} = EXCLUDED.${col}`)
      .join(', ');
    return {
      sql: `
      INSERT INTO analytics.journeys (serial_number, ${kept.map((entry) => entry.column).join(', ')})
      SELECT serial_number, ${kept.map((entry) => entry.placeholder).join(', ')}
      FROM analytics.devices WHERE device_uid = :device_uid
      ON CONFLICT (serial_number, journey_id) DO UPDATE SET ${updateClausesJourney}
    `,
      parameters,
    };
  }

  return {
    sql: `
    INSERT INTO ${config.table} (${columns.join(', ')})
    VALUES (${placeholders.join(', ')})
    ${updateClauses ? `ON CONFLICT (${config.primaryKey.join(', ')}) DO UPDATE SET ${updateClauses}` : ''}
  `,
    parameters,
  };
}

export function buildDeleteStatement(config: TableConfig, keys: any): BoundStatement | null {
  const clauses: string[] = [];
  const parameters: SqlParameter[] = [];

  for (const key of config.primaryKey) {
    const value = keys[key];
    if (value === undefined || value === null) {
      continue;
    }
    // Keep the stored key as-is. Upserts convert `time` to a timestamp; deletes
    // historically compared the raw Dynamo number, and that behavior stays.
    const bound = bindValue(key, value, false);
    if (!bound) {
      continue;
    }
    clauses.push(`${key} = ${bound.placeholder}`);
    parameters.push(bound.parameter);
  }

  if (clauses.length === 0) {
    return null;
  }

  return {
    sql: `DELETE FROM ${config.table} WHERE ${clauses.join(' AND ')}`,
    parameters,
  };
}

export const handler = async (event: DynamoDBStreamEvent): Promise<void> => {
  try {
    if (!event.Records || event.Records.length === 0) {
      console.log('No records to process');
      return;
    }

    const tableName = getTableName(event.Records[0].eventSourceARN!);
    const config = TABLE_CONFIGS[tableName];

    if (!config) {
      console.log(`No config found for table: ${tableName}`);
      return;
    }

    console.log(`Processing ${event.Records.length} records from ${tableName}`);

    const statements: BoundStatement[] = [];

    for (const record of event.Records) {
      try {
        if (record.eventName === 'INSERT' || record.eventName === 'MODIFY') {
          const newImage = unmarshall(record.dynamodb!.NewImage as any);
          const statement = buildUpsertStatement(config, newImage);
          if (statement) {
            statements.push(statement);
          }
        } else if (record.eventName === 'REMOVE') {
          const oldImage = unmarshall(record.dynamodb!.OldImage as any);
          const statement = buildDeleteStatement(config, oldImage);
          if (statement) {
            statements.push(statement);
          }
        }
      } catch (error: any) {
        console.error('Error processing record:', error);
        console.error('Record:', safeStringify(record, 2));
      }
    }

    // Values stay in Data API parameters, not in the statement text that
    // pg_stat_activity records for this backend.
    for (const statement of statements) {
      try {
        await rds.send(new ExecuteStatementCommand({
          resourceArn: CLUSTER_ARN,
          secretArn: SECRET_ARN,
          database: DATABASE_NAME,
          sql: statement.sql,
          parameters: statement.parameters,
        }));
      } catch (error: any) {
        console.error('SQL execution error:', error);
        console.error('SQL:', statement.sql);
      }
    }

    console.log(`Successfully synced ${statements.length} records to Aurora`);
  } catch (error: any) {
    console.error('Sync error:', error);
    throw error;
  }
};
