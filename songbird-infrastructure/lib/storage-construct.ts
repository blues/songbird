/**
 * Storage Construct
 *
 * Defines DynamoDB tables for device metadata and telemetry data.
 * (Timestream is no longer available to new AWS customers)
 */

import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';

export interface StorageConstructProps {
  dynamoTableName: string;
  telemetryTableName: string;

  /**
   * When true, tables are destroyed on stack deletion (throwaway demo
   * environments). When false (the default), tables are retained so that
   * device metadata, telemetry, alerts and audit history survive an
   * accidental stack delete. Gate DESTROY behind this flag explicitly.
   */
  demoMode?: boolean;
}

export class StorageConstruct extends Construct {
  public readonly devicesTable: dynamodb.Table;
  public readonly telemetryTable: dynamodb.Table;
  public readonly alertsTable: dynamodb.Table;
  public readonly settingsTable: dynamodb.Table;
  public readonly journeysTable: dynamodb.Table;
  public readonly locationsTable: dynamodb.Table;
  public readonly deviceAliasesTable: dynamodb.Table;
  public readonly auditTable: dynamodb.Table;
  public readonly idempotencyTable: dynamodb.Table;

  constructor(scope: Construct, id: string, props: StorageConstructProps) {
    super(scope, id);

    // Stateful tables are RETAINed by default so an accidental stack delete
    // does not destroy device, telemetry, alert or audit data. Throwaway demo
    // stacks can opt into DESTROY by passing demoMode: true.
    const removalPolicy = props.demoMode
      ? cdk.RemovalPolicy.DESTROY
      : cdk.RemovalPolicy.RETAIN;

    // ==========================================================================
    // DynamoDB Table for Device Metadata
    // ==========================================================================
    this.devicesTable = new dynamodb.Table(this, 'DevicesTable', {
      tableName: props.dynamoTableName,

      // Primary key
      partitionKey: {
        name: 'device_uid',
        type: dynamodb.AttributeType.STRING,
      },

      // Billing mode - on-demand for unpredictable demo usage
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,

      // Enable point-in-time recovery
      pointInTimeRecovery: true,

      // Retain by default; DESTROY only in demoMode (see removalPolicy above)
      removalPolicy,

      // Enable streams for future event-driven updates
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
    });

    // GSI for querying by fleet
    this.devicesTable.addGlobalSecondaryIndex({
      indexName: 'fleet-index',
      partitionKey: {
        name: 'fleet',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'last_seen',
        type: dynamodb.AttributeType.NUMBER,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // GSI for querying by status
    this.devicesTable.addGlobalSecondaryIndex({
      indexName: 'status-index',
      partitionKey: {
        name: 'status',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'last_seen',
        type: dynamodb.AttributeType.NUMBER,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // GSI for querying devices assigned to a specific user (by email).
    // Replaces a full-table Scan with FilterExpression on `assigned_to`,
    // which is run on every user listing (once per user) and on each
    // device (re)assignment.
    //
    // Hash-only on assigned_to. A last_seen sort key would make the index
    // sparse: DynamoDB omits any item that lacks a key attribute, so a
    // device with assigned_to but no last_seen would disappear from the
    // query. The caller never sorts or filters on last_seen.
    //
    // KEYS_ONLY is enough. getDevicesAssignedToUser reads only device_uid,
    // and device_uid is the table primary key, which every index projects.
    // ALL would copy every device attribute into the index for no reader.
    this.devicesTable.addGlobalSecondaryIndex({
      indexName: 'assigned-to-index',
      partitionKey: {
        name: 'assigned_to',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.KEYS_ONLY,
    });

    // ==========================================================================
    // DynamoDB Table for Telemetry Data
    // ==========================================================================
    this.telemetryTable = new dynamodb.Table(this, 'TelemetryTable', {
      tableName: props.telemetryTableName,

      // Composite primary key: device_uid + timestamp
      partitionKey: {
        name: 'device_uid',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'timestamp',
        type: dynamodb.AttributeType.NUMBER,
      },

      // Billing mode - on-demand for unpredictable demo usage
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,

      // Enable point-in-time recovery (protects stateful data)
      pointInTimeRecovery: true,

      // Retain by default; DESTROY only in demoMode (see removalPolicy above)
      removalPolicy,

      // TTL to automatically delete old telemetry (90 days)
      timeToLiveAttribute: 'ttl',

      // Enable streams for real-time sync to Aurora Analytics
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
    });

    // GSI for querying by event type
    this.telemetryTable.addGlobalSecondaryIndex({
      indexName: 'event-type-index',
      partitionKey: {
        name: 'device_uid',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'event_type_timestamp',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // ==========================================================================
    // DynamoDB Table for Alerts
    // ==========================================================================
    this.alertsTable = new dynamodb.Table(this, 'AlertsTable', {
      tableName: 'songbird-alerts',

      // Primary key: alert_id (UUID)
      partitionKey: {
        name: 'alert_id',
        type: dynamodb.AttributeType.STRING,
      },

      // Billing mode - on-demand for unpredictable demo usage
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,

      // Enable point-in-time recovery (protects stateful data)
      pointInTimeRecovery: true,

      // Retain by default; DESTROY only in demoMode (see removalPolicy above)
      removalPolicy,

      // TTL to automatically delete old alerts (90 days)
      timeToLiveAttribute: 'ttl',

      // Enable streams for real-time sync to Aurora Analytics
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
    });

    // GSI for querying alerts by device
    this.alertsTable.addGlobalSecondaryIndex({
      indexName: 'device-index',
      partitionKey: {
        name: 'device_uid',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'created_at',
        type: dynamodb.AttributeType.NUMBER,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // GSI for querying active (unacknowledged) alerts.
    //
    // NOTE: This index partitions on `acknowledged`, which only ever holds two
    // values ('true' / 'false'). Every unacknowledged alert therefore lands in
    // a single partition, creating a write/read hot partition as alert volume
    // grows. It is retained here for backward compatibility with existing
    // readers; new code should prefer the sharded `status-shard-index` below.
    this.alertsTable.addGlobalSecondaryIndex({
      indexName: 'status-index',
      partitionKey: {
        name: 'acknowledged',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'created_at',
        type: dynamodb.AttributeType.NUMBER,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Sharded GSI for querying active alerts without a hot partition.
    //
    // `ack_shard` is a composite attribute of the form "<acknowledged>#<shard>"
    // (e.g. "false#3"), spreading unacknowledged alerts across a small, fixed
    // set of partitions. Readers scatter-gather across the shards and merge by
    // `created_at`. This is an additive, non-destructive change: the attribute
    // is populated on new writes and the existing `status-index` continues to
    // serve current readers until the full migration (see PR body) completes.
    this.alertsTable.addGlobalSecondaryIndex({
      indexName: 'status-shard-index',
      partitionKey: {
        name: 'ack_shard',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'created_at',
        type: dynamodb.AttributeType.NUMBER,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // ==========================================================================
    // DynamoDB Table for Settings (Fleet Defaults)
    // ==========================================================================
    this.settingsTable = new dynamodb.Table(this, 'SettingsTable', {
      tableName: 'songbird-settings',

      // Composite primary key: setting_type + setting_id
      // e.g., setting_type="fleet_defaults", setting_id=<fleet_uid>
      partitionKey: {
        name: 'setting_type',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'setting_id',
        type: dynamodb.AttributeType.STRING,
      },

      // Billing mode - on-demand for unpredictable usage
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,

      // Enable point-in-time recovery (protects stateful data)
      pointInTimeRecovery: true,

      // Retain by default; DESTROY only in demoMode (see removalPolicy above)
      removalPolicy,
    });

    // ==========================================================================
    // DynamoDB Table for Journeys (GPS tracking journeys)
    // ==========================================================================
    this.journeysTable = new dynamodb.Table(this, 'JourneysTable', {
      tableName: 'songbird-journeys',

      // Composite primary key: device_uid + journey_id (Unix timestamp)
      partitionKey: {
        name: 'device_uid',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'journey_id',
        type: dynamodb.AttributeType.NUMBER,
      },

      // Billing mode - on-demand for unpredictable usage
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,

      // Enable point-in-time recovery (protects stateful data)
      pointInTimeRecovery: true,

      // Retain by default; DESTROY only in demoMode (see removalPolicy above)
      removalPolicy,

      // TTL to automatically delete old journeys (90 days)
      timeToLiveAttribute: 'ttl',

      // Enable streams for real-time sync to Aurora Analytics
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
    });

    // GSI for querying active journeys across all devices
    this.journeysTable.addGlobalSecondaryIndex({
      indexName: 'status-index',
      partitionKey: {
        name: 'status',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'start_time',
        type: dynamodb.AttributeType.NUMBER,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // ==========================================================================
    // DynamoDB Table for Location History (all location sources)
    // ==========================================================================
    this.locationsTable = new dynamodb.Table(this, 'LocationsTable', {
      tableName: 'songbird-locations',

      // Composite primary key: device_uid + timestamp
      partitionKey: {
        name: 'device_uid',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'timestamp',
        type: dynamodb.AttributeType.NUMBER,
      },

      // Billing mode - on-demand for unpredictable usage
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,

      // Enable point-in-time recovery (protects stateful data)
      pointInTimeRecovery: true,

      // Retain by default; DESTROY only in demoMode (see removalPolicy above)
      removalPolicy,

      // TTL to automatically delete old locations (90 days)
      timeToLiveAttribute: 'ttl',

      // Enable streams for real-time sync to Aurora Analytics
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
    });

    // GSI for querying locations by journey
    this.locationsTable.addGlobalSecondaryIndex({
      indexName: 'journey-index',
      partitionKey: {
        name: 'device_uid',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'journey_id',
        type: dynamodb.AttributeType.NUMBER,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // ==========================================================================
    // DynamoDB Table for Device Aliases (serial_number -> device_uid mapping)
    // ==========================================================================
    // This table enables Notecard swapping: when a Notecard is replaced,
    // the serial_number remains stable while device_uid changes.
    // All historical data is preserved and merged using this mapping.
    this.deviceAliasesTable = new dynamodb.Table(this, 'DeviceAliasesTable', {
      tableName: 'songbird-device-aliases',

      // Primary key: serial_number (the stable device identifier)
      partitionKey: {
        name: 'serial_number',
        type: dynamodb.AttributeType.STRING,
      },

      // Billing mode - on-demand for unpredictable usage
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,

      // Enable point-in-time recovery (protects stateful data)
      pointInTimeRecovery: true,

      // Retain by default; DESTROY only in demoMode (see removalPolicy above)
      removalPolicy,
    });

    // GSI for looking up serial_number by device_uid
    // Used when we receive an event and need to find the associated serial_number
    this.deviceAliasesTable.addGlobalSecondaryIndex({
      indexName: 'device-uid-index',
      partitionKey: {
        name: 'device_uid',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // ==========================================================================
    // DynamoDB Table for Audit Logs
    // ==========================================================================
    // Tracks public device access and other auditable events
    this.auditTable = new dynamodb.Table(this, 'AuditTable', {
      tableName: 'songbird-audit',

      // Primary key: audit_id (UUID with timestamp prefix)
      partitionKey: {
        name: 'audit_id',
        type: dynamodb.AttributeType.STRING,
      },

      // Billing mode - on-demand for unpredictable usage
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,

      // Enable point-in-time recovery (protects stateful data)
      pointInTimeRecovery: true,

      // Retain by default; DESTROY only in demoMode (see removalPolicy above)
      removalPolicy,

      // TTL to automatically delete old audit records (90 days)
      timeToLiveAttribute: 'ttl',
    });

    // GSI for querying audits by action type
    this.auditTable.addGlobalSecondaryIndex({
      indexName: 'action-index',
      partitionKey: {
        name: 'action',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'timestamp',
        type: dynamodb.AttributeType.NUMBER,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // GSI for querying audits by serial_number
    this.auditTable.addGlobalSecondaryIndex({
      indexName: 'serial-number-index',
      partitionKey: {
        name: 'serial_number',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'timestamp',
        type: dynamodb.AttributeType.NUMBER,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // ==========================================================================
    // DynamoDB Table for Ingest Idempotency
    // ==========================================================================
    // One row per Notehub event id. Ingest puts status='pending' (claimedAt,
    // epoch ms) before any data write and updates that row to status='complete'
    // only after those writes succeed. A failed invocation deletes its own
    // pending row; a pending row older than the ingest lease (Lambda timeout
    // plus margin) can be claimed again. A crash after the claim therefore
    // does not drop the event for the whole TTL window. `ttl` (epoch seconds,
    // 7 days) expires both pending and complete rows after Notehub has stopped
    // retrying.
    this.idempotencyTable = new dynamodb.Table(this, 'IdempotencyTable', {
      tableName: 'songbird-ingest-idempotency',

      // Primary key: the Notehub event id (e.g. "dev:xxxxx#track.qo#1")
      partitionKey: {
        name: 'event_id',
        type: dynamodb.AttributeType.STRING,
      },

      // Billing mode - on-demand for unpredictable ingest volume
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,

      // TTL to automatically expire idempotency keys (7 days is well beyond
      // Notehub's retry window while keeping the table small)
      timeToLiveAttribute: 'ttl',

      // Same durability posture as the other stateful tables (H10): PITR, and
      // retain unless this stack is an explicit throwaway demo.
      pointInTimeRecovery: true,
      removalPolicy,
    });
  }
}
