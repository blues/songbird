/**
 * Event Ingest API Lambda
 *
 * HTTP endpoint for receiving events from Notehub HTTP routes.
 * Processes incoming Songbird events and writes to DynamoDB.
 */

import { randomUUID } from 'crypto';
import { timingSafeEqual } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, UpdateCommand, QueryCommand, GetCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleDeviceAlias } from '../shared/device-lookup';
import { ACKNOWLEDGED, computeAckShard } from '../shared/constants';
import { parseFirmwareVersion } from '../shared/firmwareVersion';
import { safeStringify } from '../shared/utils';

// Initialize clients
const ddbClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(ddbClient, {
  marshallOptions: {
    removeUndefinedValues: true,
  },
});
const snsClient = new SNSClient({});
const secretsClient = new SecretsManagerClient({});

// Environment variables
const TELEMETRY_TABLE = process.env.TELEMETRY_TABLE!;
const DEVICES_TABLE = process.env.DEVICES_TABLE!;
const COMMANDS_TABLE = process.env.COMMANDS_TABLE!;
const ALERTS_TABLE = process.env.ALERTS_TABLE!;
const ALERT_TOPIC_ARN = process.env.ALERT_TOPIC_ARN!;
const JOURNEYS_TABLE = process.env.JOURNEYS_TABLE!;
const LOCATIONS_TABLE = process.env.LOCATIONS_TABLE!;
const IDEMPOTENCY_TABLE = process.env.IDEMPOTENCY_TABLE!;

// songbird-api-ingest timeout is 30s (IngestFunction in lib/api-construct.ts).
// The claim lease must outlive that timeout so a concurrent Notehub delivery
// cannot steal a pending row while the owning invocation is still running.
// The extra 30s covers the gap between the timeout firing and the invocation
// actually stopping, plus modest clock skew between Lambdas.
const INGEST_FUNCTION_TIMEOUT_MS = 30_000;
const CLAIM_LEASE_MARGIN_MS = 30_000;
const CLAIM_LEASE_MS = INGEST_FUNCTION_TIMEOUT_MS + CLAIM_LEASE_MARGIN_MS;
const IDEMPOTENCY_TTL_SECONDS = 7 * 24 * 60 * 60;

// Another delivery holds a fresh pending claim. Non-2xx so Notehub retries
// after the owner finishes (or the lease expires), instead of acking success.
const CLAIM_IN_FLIGHT_STATUS = 409;

// Shared-secret authentication for the ingest endpoint.
// Notehub HTTP routes cannot present a Cognito JWT, so we require a
// pre-shared secret sent in a custom header. The secret is stored in Secrets
// Manager (never a plaintext env var); INGEST_SECRET_ARN points at it.
// Notehub is configured to send the secret in the INGEST_SECRET_HEADER
// header on every HTTP route request (see the "Additional Headers" section
// of the Notehub route configuration).
const INGEST_SECRET_ARN = process.env.INGEST_SECRET_ARN;
const INGEST_SECRET_HEADER = (process.env.INGEST_SECRET_HEADER || 'x-songbird-ingest-secret').toLowerCase();

// Cache the expected secret to avoid a Secrets Manager call on every request.
let cachedIngestSecret: string | null = null;

async function getExpectedIngestSecret(): Promise<string | null> {
  if (cachedIngestSecret !== null) {
    return cachedIngestSecret;
  }
  if (!INGEST_SECRET_ARN) {
    // No secret configured — treat as misconfiguration and fail closed.
    return null;
  }
  const response = await secretsClient.send(
    new GetSecretValueCommand({ SecretId: INGEST_SECRET_ARN })
  );
  if (!response.SecretString) {
    return null;
  }
  // Support either a raw string secret or a JSON object with a `secret` field.
  let value = response.SecretString;
  try {
    const parsed = JSON.parse(response.SecretString);
    if (parsed && typeof parsed.secret === 'string') {
      value = parsed.secret;
    }
  } catch {
    // Not JSON — use the raw string.
  }
  cachedIngestSecret = value;
  return cachedIngestSecret;
}

/**
 * Constant-time comparison of two strings, safe against timing attacks and
 * length mismatches.
 */
function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Still compare against a same-length buffer to avoid leaking length via timing.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Look up a header case-insensitively (API Gateway header casing varies).
 */
function getHeader(event: APIGatewayProxyEvent, name: string): string | undefined {
  const target = name.toLowerCase();
  const headers = event.headers || {};
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      return headers[key] ?? undefined;
    }
  }
  return undefined;
}

/**
 * Verify the shared secret. Returns true only if the configured secret is
 * present and matches the header (constant-time). Fails closed on any
 * misconfiguration.
 */
export async function verifyIngestSecret(event: APIGatewayProxyEvent): Promise<boolean> {
  const expected = await getExpectedIngestSecret();
  if (!expected) {
    console.error('Ingest secret is not configured; rejecting request');
    return false;
  }
  const provided = getHeader(event, INGEST_SECRET_HEADER);
  if (!provided) {
    return false;
  }
  return constantTimeEquals(provided, expected);
}

// TTL: 90 days in seconds
const TTL_DAYS = 90;
const TTL_SECONDS = TTL_DAYS * 24 * 60 * 60;

// Notehub event structure (from HTTP route)
interface NotehubEvent {
  event: string;           // e.g., "dev:xxxxx#track.qo#1"
  session: string;
  best_id: string;
  device: string;          // Device UID
  sn: string;              // Serial number
  product: string;
  app: string;
  received: number;
  req: string;             // e.g., "note.add"
  when: number;            // Unix timestamp
  file: string;            // e.g., "track.qo"
  body: {
    temp?: number;
    humidity?: number;
    pressure?: number;
    // Note: voltage is no longer sent in track.qo; battery info comes from _log.qo and _health.qo
    motion?: boolean | number;
    mode?: string;
    transit_locked?: boolean;
    demo_locked?: boolean;
    gps_power_saving?: boolean;
    // Alert-specific fields
    type?: string;
    value?: number;
    threshold?: number;
    message?: string;
    // Command ack fields
    cmd?: string;
    status?: string;
    executed_at?: number;
    // Mojo power monitoring fields (_log.qo)
    milliamp_hours?: number;
    temperature?: number;
    // Health event fields (_health.qo)
    method?: string;
    text?: string;
    voltage_mode?: string;
    // App-level health.qo fields (firmware-emitted, NOT the Notecard _health.qo)
    // Firmware health note (notecardSendHealthNote)
    firmware?: string;
    uptime_sec?: number;
    boot_count?: number;
    last_gps_fix_sec?: number;
    sensor_errors?: number;
    notecard_errors?: number;
    // Shutdown note (notecardSendShutdownNote) - brownout/PVD reason + voltage
    shutdown?: string;
    // Session fields may appear in body for _session.qo
    power_usb?: boolean;
    // GPS tracking fields (_track.qo)
    velocity?: number;      // Speed in m/s
    bearing?: number;       // Direction in degrees from north
    distance?: number;      // Distance from previous point in meters
    seconds?: number;       // Seconds since previous tracking event
    dop?: number;          // Dilution of precision (GPS accuracy)
    journey?: number;      // Journey ID (Unix timestamp of journey start)
    jcount?: number;       // Point number in current journey (starts at 1)
    time?: number;         // Timestamp when GPS fix was captured
  };
  // _track.qo status field indicates GPS fix status (at top level of event)
  // "no-sat" means device cannot acquire satellite fix
  status?: string;
  best_location_type?: string;
  best_location_when?: number;
  best_lat?: number;
  best_lon?: number;
  best_location?: string;
  tower_location?: string;
  tower_lat?: number;
  tower_lon?: number;
  tower_when?: number;
  // Triangulation fields (from _geolocate.qo or enriched events)
  tri_when?: number;
  tri_lat?: number;
  tri_lon?: number;
  tri_location?: string;
  tri_country?: string;
  tri_timezone?: string;
  tri_points?: number;  // Number of reference points used for triangulation
  fleets?: string[];
  // GPS timestamp for _track.qo events
  where_when?: number;  // Unix timestamp when GPS fix was captured (more accurate than 'when' for tracking)
  // Session fields (_session.qo) - may appear at top level or in body.
  // firmware_host is the dfu.status object, usually echoed with single quotes.
  // firmware_notecard is the card's own version: a plain string, JSON, or the same dict.
  firmware_host?: unknown;
  firmware_notecard?: unknown;
  sku?: string;               // Notecard SKU (e.g., "NOTE-WBGLW")
  power_usb?: boolean;        // true if device is USB powered
}

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  console.log('Ingest request:', safeStringify(event));

  const headers = {
    'Content-Type': 'application/json',
  };

  // Set only after this invocation's conditional put wins the claim. The
  // catch path releases that row and must not delete a claim it does not own.
  let ownedClaim: { eventId: string; claimedAt: number } | null = null;

  try {
    // Authenticate the caller via the Notehub-configured shared secret BEFORE
    // any parsing or writes. Reject unsigned/forged requests with 401.
    const authorized = await verifyIngestSecret(event);
    if (!authorized) {
      console.error('Rejecting ingest request - missing or invalid shared secret');
      return {
        statusCode: 401,
        headers,
        body: JSON.stringify({ error: 'Unauthorized' }),
      };
    }

    if (!event.body) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: 'Request body required' }),
      };
    }

    let notehubEvent: NotehubEvent;
    try {
      notehubEvent = JSON.parse(event.body);
    } catch (parseError) {
      // Permanently-malformed input: acknowledge with 200 so Notehub does not
      // retry a payload that can never succeed.
      console.error('Rejecting event - body is not valid JSON', parseError);
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ status: 'ignored', reason: 'invalid JSON body' }),
      };
    }
    console.log('Processing Notehub event:', safeStringify(notehubEvent));

    // Reject events without serial number
    if (!notehubEvent.sn || notehubEvent.sn.trim() === '') {
      console.error(`Rejecting event - no serial number set for device ${notehubEvent.device}`);
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: 'Serial number (sn) is required. Configure the device serial number in Notehub.' }),
      };
    }

    // Idempotency: claim the Notehub event id before any data write. A
    // completed claim is a duplicate ack. A fresh pending claim is held by
    // another invocation — return non-2xx so Notehub retries later. A stale
    // pending claim (owner crashed or timed out) is taken over and processed.
    if (notehubEvent.event) {
      const decision = await claimEventId(notehubEvent.event);
      if (decision.outcome === 'duplicate') {
        console.log(`Duplicate event ${notehubEvent.event} - already processed, skipping`);
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ status: 'duplicate', event: notehubEvent.event }),
        };
      }
      if (decision.outcome === 'in_flight') {
        console.log(`Event ${notehubEvent.event} is claimed by an in-flight invocation; asking Notehub to retry`);
        return {
          statusCode: CLAIM_IN_FLIGHT_STATUS,
          headers,
          body: JSON.stringify({ status: 'in_flight', event: notehubEvent.event }),
        };
      }
      ownedClaim = { eventId: notehubEvent.event, claimedAt: decision.claimedAt };
    }

    // Handle device alias (create if new, detect Notecard swaps)
    const aliasResult = await handleDeviceAlias(notehubEvent.sn, notehubEvent.device);

    // If a Notecard swap was detected, write an event for the activity feed
    if (aliasResult.isSwap && aliasResult.oldDeviceUid) {
      await writeNotecardSwapEvent(
        notehubEvent.sn,
        aliasResult.oldDeviceUid,
        notehubEvent.device,
        notehubEvent.when || Math.floor(notehubEvent.received)
      );
    }

    // Transform to internal format
    // For _track.qo events, use 'where_when' which is when the GPS fix was captured
    // For other events, use 'when' if available, otherwise fall back to 'received'
    let eventTimestamp: number;
    if (notehubEvent.file === '_track.qo' && notehubEvent.where_when) {
      eventTimestamp = notehubEvent.where_when;
    } else {
      eventTimestamp = notehubEvent.when || Math.floor(notehubEvent.received);
    }

    // Extract location - prefer GPS (best_lat/best_lon), fall back to triangulation
    const location = extractLocation(notehubEvent);

    // Extract session info (firmware versions, SKU) from _session.qo events
    const sessionInfo = extractSessionInfo(notehubEvent);

    // For _track.qo events, the "status" field (e.g., "no-sat") can appear at the top level
    // or inside the body, depending on Notehub HTTP route configuration
    const gpsStatus = notehubEvent.status || notehubEvent.body?.status;

    const songbirdEvent = {
      device_uid: notehubEvent.device,
      serial_number: notehubEvent.sn,
      fleet: notehubEvent.fleets?.[0] || 'default',
      event_type: notehubEvent.file,
      timestamp: eventTimestamp,
      received: notehubEvent.received,
      body: notehubEvent.body || {},
      location,
      session: sessionInfo,
      status: gpsStatus,  // GPS status from _track.qo events (e.g., "no-sat")
    };

    // Write telemetry to DynamoDB (for track.qo events)
    if (songbirdEvent.event_type === 'track.qo') {
      await writeTelemetry(songbirdEvent, 'telemetry');
    }

    // Write Mojo power data to DynamoDB (_log.qo contains power telemetry)
    // Skip if device is USB powered (voltage_mode: "usb") - no battery to monitor
    if (songbirdEvent.event_type === '_log.qo') {
      if (songbirdEvent.body.voltage_mode === 'usb') {
        console.log(`Skipping _log.qo event for ${songbirdEvent.device_uid} - USB powered`);
      } else {
        await writePowerTelemetry(songbirdEvent);
      }
    }

    // Write health events to DynamoDB (_health.qo)
    if (songbirdEvent.event_type === '_health.qo') {
      await writeHealthEvent(songbirdEvent);
    }

    // Handle app-level health.qo (firmware-emitted, distinct from Notecard _health.qo).
    // Firmware emits two body shapes on this same file:
    //   - shutdown note:  { shutdown: <reason>, voltage?, uptime_sec }  (brownout/PVD)
    //   - firmware health: { firmware, uptime_sec, boot_count, ... }
    // Both were previously dropped because ingest only branched on '_health.qo'.
    if (songbirdEvent.event_type === 'health.qo') {
      await writeAppHealthEvent(songbirdEvent);
    }

    // Handle triangulation results (_geolocate.qo)
    // Write location to telemetry table for location history trail
    if (songbirdEvent.event_type === '_geolocate.qo' && songbirdEvent.location) {
      await writeLocationEvent(songbirdEvent);
    }

    // Handle GPS tracking events (_track.qo from Notecard)
    if (songbirdEvent.event_type === '_track.qo') {
      await writeTrackingEvent(songbirdEvent);
      await upsertJourney(songbirdEvent);
      // Check for no-sat status (GPS cannot acquire satellite fix)
      // Status can be at top level or in body depending on Notehub route config
      console.log(`_track.qo event - status: ${songbirdEvent.status}, body.status: ${songbirdEvent.body?.status}`);
      if (songbirdEvent.status === 'no-sat') {
        console.log(`Detected no-sat status for ${songbirdEvent.device_uid}`);
        await checkNoSatAlert(songbirdEvent);
      }
    }

    // Write to location history table for all events with location
    if (songbirdEvent.location) {
      await writeLocationHistory(songbirdEvent);
    }

    // Track mode changes BEFORE updating device metadata (so we can compare old vs new)
    if (songbirdEvent.body.mode) {
      await trackModeChange(songbirdEvent);
    }

    // Update device metadata in DynamoDB
    await updateDeviceMetadata(songbirdEvent);

    // Check for mode change away from transit - complete any active journeys
    if (songbirdEvent.body.mode && songbirdEvent.body.mode !== 'transit') {
      await completeActiveJourneysOnModeChange(songbirdEvent.device_uid, songbirdEvent.body.mode);
    }

    // Store and publish alert if this is an alert event
    if (songbirdEvent.event_type === 'alert.qo') {
      await storeAlert(songbirdEvent);
      await publishAlert(songbirdEvent);
    }

    // Check for GPS power save state change (track.qo only)
    if (songbirdEvent.event_type === 'track.qo' && songbirdEvent.body.gps_power_saving === true) {
      await checkGpsPowerSaveAlert(songbirdEvent);
    }

    // Process command acknowledgment
    if (songbirdEvent.event_type === 'command_ack.qo') {
      await processCommandAck(songbirdEvent);
    }

    if (ownedClaim) {
      try {
        await completeClaim(ownedClaim.eventId, ownedClaim.claimedAt);
      } catch (completeError) {
        // Writes already succeeded. Ack 200 so Notehub does not retry into
        // this still-pending claim. A later retry can reprocess only after
        // the lease expires; see completeClaim for which writes that repeats.
        console.error(
          `Event ${ownedClaim.eventId} was written but the idempotency claim was not marked complete. ` +
            `A retry after the ${CLAIM_LEASE_MS}ms lease may reprocess it ` +
            '(journey distance is double-counted; alert.qo SNS notifications are sent again).',
          completeError,
        );
      }
    }

    console.log('Event processed successfully');

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ status: 'ok', device: songbirdEvent.device_uid }),
    };
  } catch (error) {
    console.error('Error processing event:', error);
    if (ownedClaim) {
      await releaseClaim(ownedClaim.eventId, ownedClaim.claimedAt);
    }
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};

interface SessionInfo {
  firmware_version?: string;
  notecard_version?: string;
  notecard_sku?: string;
  usb_powered?: boolean;
}

type ClaimDecision =
  | { outcome: 'claimed'; claimedAt: number }
  | { outcome: 'duplicate' }
  | { outcome: 'in_flight' };

/**
 * Atomically claim a Notehub event id for processing.
 *
 * Puts status='pending' with claimedAt (epoch ms) and a 7-day ttl (epoch
 * seconds). The put succeeds when the id is new, or when an existing row is
 * still pending and older than the lease (the owner timed out or crashed
 * without releasing it). A lost conditional check is resolved with a
 * consistent read: status='complete' is a duplicate, anything else (fresh
 * pending, or the row disappearing mid-race) is in-flight so the caller
 * returns non-2xx instead of acking the event away.
 */
async function claimEventId(eventId: string): Promise<ClaimDecision> {
  const nowMs = Date.now();
  const claimedAt = nowMs;
  const ttl = Math.floor(nowMs / 1000) + IDEMPOTENCY_TTL_SECONDS;
  try {
    await docClient.send(new PutCommand({
      TableName: IDEMPOTENCY_TABLE,
      Item: {
        event_id: eventId,
        status: 'pending',
        claimedAt,
        ttl,
      },
      ConditionExpression:
        'attribute_not_exists(event_id) OR (#status = :pending AND claimedAt < :staleCutoff)',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':pending': 'pending',
        ':staleCutoff': nowMs - CLAIM_LEASE_MS,
      },
    }));
    return { outcome: 'claimed', claimedAt };
  } catch (error: any) {
    if (error?.name !== 'ConditionalCheckFailedException') {
      // Table unavailable or similar: surface it so the outer handler returns
      // 500 and Notehub retries. Nothing was claimed by this invocation.
      throw error;
    }
  }

  const existing = await docClient.send(new GetCommand({
    TableName: IDEMPOTENCY_TABLE,
    Key: { event_id: eventId },
    ConsistentRead: true,
  }));
  if (existing.Item?.status === 'complete') {
    return { outcome: 'duplicate' };
  }
  // Fresh pending, a pending row that went stale between the put and this
  // read, or no row (the owner released it). Do not ack 200 — Notehub must
  // retry. Only a won conditional put may process the event.
  return { outcome: 'in_flight' };
}

/**
 * Mark a claim complete after every data write has succeeded.
 *
 * Failure leaves the row pending. The handler still returns 200, because the
 * data is already stored and a 5xx would only make Notehub retry into a live
 * claim (409) until the lease expires. After the lease, a retry reprocesses.
 * That replay is safe for puts keyed by (device_uid, event timestamp) —
 * telemetry, power, health, tracking, location history, mode_change, and
 * notecard_swap overwrite the same item — and for last-write-wins updates
 * (device metadata other than the guarded latest snapshots, command ack).
 * last_telemetry, last_location, last_power, and voltage update only when the
 * event time is newer than the stored time, so a replay cannot roll them
 * backward. handleDeviceAlias does not append a second swap once the alias
 * already points at this device uid.
 * It is not idempotent for:
 * - upsertJourney, which adds this point's distance onto total_distance again
 * - publishAlert on alert.qo, which sends another SNS notification
 * A replay also moves device last_seen forward to the retry time. Alert-row
 * inserts (storeAlert, low battery, gps power save, no-sat) skip when an
 * unacknowledged alert of that type already exists, so those rows usually
 * do not duplicate; the unconditional alert.qo SNS publish does.
 */
async function completeClaim(eventId: string, claimedAt: number): Promise<void> {
  await docClient.send(new UpdateCommand({
    TableName: IDEMPOTENCY_TABLE,
    Key: { event_id: eventId },
    UpdateExpression: 'SET #status = :complete, completedAt = :now',
    ConditionExpression: '#status = :pending AND claimedAt = :claimedAt',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: {
      ':complete': 'complete',
      ':pending': 'pending',
      ':now': Date.now(),
      ':claimedAt': claimedAt,
    },
  }));
}

/**
 * Best-effort release of a claim this invocation owns, used when a later
 * write fails. The condition refuses to delete a row that has been completed
 * or stolen (different claimedAt). Errors are ignored so the handler can
 * still return 500; a leftover pending row becomes reclaimable after the lease.
 */
async function releaseClaim(eventId: string, claimedAt: number): Promise<void> {
  try {
    await docClient.send(new DeleteCommand({
      TableName: IDEMPOTENCY_TABLE,
      Key: { event_id: eventId },
      ConditionExpression: '#status = :pending AND claimedAt = :claimedAt',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':pending': 'pending',
        ':claimedAt': claimedAt,
      },
    }));
  } catch (error) {
    console.error(
      `Ignoring failure to release pending idempotency claim ${eventId} (claimedAt=${claimedAt})`,
      error,
    );
  }
}

/**
 * Extract session info (firmware versions, SKU, power status) from Notehub event
 * This info is available in _session.qo events
 * Note: Some fields may appear at the top level or inside the body depending on the HTTP route configuration
 */
function extractSessionInfo(event: NotehubEvent): SessionInfo | undefined {
  // Check for power_usb at top level OR in body
  const powerUsb = event.power_usb ?? event.body?.power_usb;

  if (!event.firmware_host && !event.firmware_notecard && !event.sku && powerUsb === undefined) {
    return undefined;
  }

  const sessionInfo: SessionInfo = {};

  // A null parse leaves the field unset. updateDeviceMetadata only SETs a
  // present version, so a bad payload cannot clear a version already stored.
  const firmwareVersion = parseFirmwareVersion(event.firmware_host);
  if (firmwareVersion) {
    sessionInfo.firmware_version = firmwareVersion;
  } else if (event.firmware_host) {
    console.error('Failed to parse firmware_host');
  }

  const notecardVersion = parseFirmwareVersion(event.firmware_notecard);
  if (notecardVersion) {
    sessionInfo.notecard_version = notecardVersion;
  } else if (event.firmware_notecard) {
    console.error('Failed to parse firmware_notecard');
  }

  // SKU
  if (event.sku) {
    sessionInfo.notecard_sku = event.sku;
  }

  // USB power status (check top level first, then body)
  if (powerUsb !== undefined) {
    sessionInfo.usb_powered = powerUsb;
    console.log(`Extracted usb_powered: ${powerUsb}`);
  }

  return Object.keys(sessionInfo).length > 0 ? sessionInfo : undefined;
}

/**
 * Normalize location source type from Notehub to our standard values
 */
function normalizeLocationSource(source?: string): string {
  if (!source) return 'gps';
  const normalized = source.toLowerCase();
  // Notehub uses 'triangulated' but we use 'triangulation' for consistency
  if (normalized === 'triangulated') return 'triangulation';
  return normalized;
}

/**
 * Extract location from Notehub event, preferring GPS but falling back to triangulation
 */
function extractLocation(event: NotehubEvent): { lat: number; lon: number; time?: number; source: string; name?: string } | undefined {
  // Prefer GPS location (best_lat/best_lon with type 'gps')
  if (event.best_lat !== undefined && event.best_lon !== undefined) {
    return {
      lat: event.best_lat,
      lon: event.best_lon,
      time: event.best_location_when,
      source: normalizeLocationSource(event.best_location_type),
      name: event.best_location,
    };
  }

  // Fall back to triangulation data
  if (event.tri_lat !== undefined && event.tri_lon !== undefined) {
    return {
      lat: event.tri_lat,
      lon: event.tri_lon,
      time: event.tri_when,
      source: 'triangulation',
      name: event.tower_location,
    };
  }

  // Fall back to tower location
  if (event.tower_lat !== undefined && event.tower_lon !== undefined) {
    return {
      lat: event.tower_lat,
      lon: event.tower_lon,
      time: event.tower_when,
      source: 'tower',
      name: event.tower_location,
    };
  }

  return undefined;
}

interface SongbirdEvent {
  device_uid: string;
  serial_number?: string;
  fleet?: string;
  event_type: string;
  timestamp: number;
  received: number;
  session?: SessionInfo;
  body: {
    temp?: number;
    humidity?: number;
    pressure?: number;
    // Note: voltage is no longer sent in track.qo; battery info comes from _log.qo and _health.qo
    voltage?: number;      // Still present in _log.qo (Mojo) and _health.qo events
    motion?: boolean | number;
    mode?: string;
    transit_locked?: boolean;
    demo_locked?: boolean;
    gps_power_saving?: boolean;
    type?: string;
    value?: number;
    threshold?: number;
    message?: string;
    cmd?: string;
    cmd_id?: string;
    status?: string;
    executed_at?: number;
    milliamp_hours?: number;
    temperature?: number;
    // Health event fields
    method?: string;
    text?: string;
    voltage_mode?: string;
    // App-level health.qo fields (firmware-emitted)
    firmware?: string;
    uptime_sec?: number;
    boot_count?: number;
    last_gps_fix_sec?: number;
    sensor_errors?: number;
    notecard_errors?: number;
    shutdown?: string;
    velocity?: number;
    bearing?: number;
    distance?: number;
    seconds?: number;
    dop?: number;
    journey?: number;
    jcount?: number;
    time?: number;
  };
  location?: {
    lat?: number;
    lon?: number;
    time?: number;
    source?: string;
    name?: string;
  };
  // Top-level status from _track.qo events (e.g., "no-sat")
  status?: string;
}

async function writeTelemetry(event: SongbirdEvent, dataType: string): Promise<void> {
  const timestamp = event.timestamp * 1000; // Convert to milliseconds
  const ttl = Math.floor(Date.now() / 1000) + TTL_SECONDS;

  const record: Record<string, any> = {
    device_uid: event.device_uid,
    timestamp,
    ttl,
    data_type: dataType,
    event_type: event.event_type,
    event_type_timestamp: `${dataType}#${timestamp}`,
    serial_number: event.serial_number || 'unknown',
    fleet: event.fleet || 'default',
  };

  if (event.body.temp !== undefined) {
    record.temperature = event.body.temp;
  }
  if (event.body.humidity !== undefined) {
    record.humidity = event.body.humidity;
  }
  if (event.body.pressure !== undefined) {
    record.pressure = event.body.pressure;
  }
  // Note: voltage is no longer included in track.qo telemetry
  // Battery info comes from _log.qo (Mojo) and _health.qo events
  if (event.body.motion !== undefined) {
    record.motion = event.body.motion;
  }

  if (event.location?.lat !== undefined && event.location?.lon !== undefined) {
    record.latitude = event.location.lat;
    record.longitude = event.location.lon;
    record.location_source = event.location.source || 'gps';
  }

  const command = new PutCommand({
    TableName: TELEMETRY_TABLE,
    Item: record,
  });

  await docClient.send(command);
  console.log(`Wrote telemetry record for ${event.device_uid}`);
}

async function writePowerTelemetry(event: SongbirdEvent): Promise<void> {
  const timestamp = event.timestamp * 1000;
  const ttl = Math.floor(Date.now() / 1000) + TTL_SECONDS;

  const record: Record<string, any> = {
    device_uid: event.device_uid,
    timestamp,
    ttl,
    data_type: 'power',
    event_type: event.event_type,
    event_type_timestamp: `power#${timestamp}`,
    serial_number: event.serial_number || 'unknown',
    fleet: event.fleet || 'default',
  };

  if (event.body.voltage !== undefined) {
    record.mojo_voltage = event.body.voltage;
  }
  if (event.body.milliamp_hours !== undefined) {
    record.milliamp_hours = event.body.milliamp_hours;
  }

  if (record.mojo_voltage !== undefined ||
      record.milliamp_hours !== undefined) {
    const command = new PutCommand({
      TableName: TELEMETRY_TABLE,
      Item: record,
    });

    await docClient.send(command);
    console.log(`Wrote power telemetry record for ${event.device_uid}`);
  } else {
    console.log('No power metrics in _log.qo event, skipping');
  }
}

// Low battery threshold in volts
const LOW_BATTERY_THRESHOLD = 3.0;

async function writeHealthEvent(event: SongbirdEvent): Promise<void> {
  const timestamp = event.timestamp * 1000; // Convert to milliseconds
  const ttl = Math.floor(Date.now() / 1000) + TTL_SECONDS;

  const record: Record<string, any> = {
    device_uid: event.device_uid,
    timestamp,
    ttl,
    data_type: 'health',
    event_type: event.event_type,
    event_type_timestamp: `health#${timestamp}`,
    serial_number: event.serial_number || 'unknown',
    fleet: event.fleet || 'default',
  };

  // Add health event fields
  if (event.body.method !== undefined) {
    record.method = event.body.method;
  }
  if (event.body.text !== undefined) {
    record.text = event.body.text;
  }
  if (event.body.voltage !== undefined) {
    record.voltage = event.body.voltage;
  }
  if (event.body.voltage_mode !== undefined) {
    record.voltage_mode = event.body.voltage_mode;
  }
  if (event.body.milliamp_hours !== undefined) {
    record.milliamp_hours = event.body.milliamp_hours;
  }

  // Add location if available
  if (event.location?.lat !== undefined && event.location?.lon !== undefined) {
    record.latitude = event.location.lat;
    record.longitude = event.location.lon;
    record.location_source = event.location.source || 'tower';
  }

  const command = new PutCommand({
    TableName: TELEMETRY_TABLE,
    Item: record,
  });

  await docClient.send(command);
  console.log(`Wrote health event record for ${event.device_uid}: ${event.body.method}`);

  // Check for low battery condition: voltage < 3.0V and device restarted
  if (
    typeof event.body.voltage === 'number' &&
    event.body.voltage < LOW_BATTERY_THRESHOLD &&
    typeof event.body.text === 'string' &&
    event.body.text.includes('restarted')
  ) {
    await createLowBatteryAlert(event);
  }
}

/**
 * Write an app-level health.qo event (firmware-emitted).
 *
 * Firmware writes two body shapes on the same `health.qo` file:
 *   - Shutdown note (brownout/PVD): { shutdown: <reason>, voltage?, uptime_sec }
 *   - Firmware health note:         { firmware, uptime_sec, boot_count,
 *                                     last_gps_fix_sec, sensor_errors,
 *                                     notecard_errors }
 * We distinguish them by the presence of `body.shutdown`. Both are persisted to
 * the telemetry table so battery/health/shutdown signals are no longer dropped.
 * Shutdown events raise a low-battery alert when a brownout reason is present.
 */
async function writeAppHealthEvent(event: SongbirdEvent): Promise<void> {
  const timestamp = event.timestamp * 1000; // Convert to milliseconds
  const ttl = Math.floor(Date.now() / 1000) + TTL_SECONDS;

  const isShutdown = typeof event.body.shutdown === 'string';
  const dataType = isShutdown ? 'shutdown' : 'app_health';

  const record: Record<string, any> = {
    device_uid: event.device_uid,
    timestamp,
    ttl,
    data_type: dataType,
    event_type: event.event_type,
    event_type_timestamp: `${dataType}#${timestamp}`,
    serial_number: event.serial_number || 'unknown',
    fleet: event.fleet || 'default',
  };

  // Shutdown-note fields (brownout / PVD)
  if (event.body.shutdown !== undefined) {
    record.shutdown_reason = event.body.shutdown;
  }
  if (event.body.voltage !== undefined) {
    record.voltage = event.body.voltage;
  }
  // Firmware-health fields
  if (event.body.firmware !== undefined) {
    record.firmware = event.body.firmware;
  }
  if (event.body.uptime_sec !== undefined) {
    record.uptime_sec = event.body.uptime_sec;
  }
  if (event.body.boot_count !== undefined) {
    record.boot_count = event.body.boot_count;
  }
  if (event.body.last_gps_fix_sec !== undefined) {
    record.last_gps_fix_sec = event.body.last_gps_fix_sec;
  }
  if (event.body.sensor_errors !== undefined) {
    record.sensor_errors = event.body.sensor_errors;
  }
  if (event.body.notecard_errors !== undefined) {
    record.notecard_errors = event.body.notecard_errors;
  }

  // Add location if available
  if (event.location?.lat !== undefined && event.location?.lon !== undefined) {
    record.latitude = event.location.lat;
    record.longitude = event.location.lon;
    record.location_source = event.location.source || 'tower';
  }

  await docClient.send(new PutCommand({
    TableName: TELEMETRY_TABLE,
    Item: record,
  }));
  console.log(
    `Wrote app health.qo record for ${event.device_uid} (type=${dataType})`
  );

  // A brownout/shutdown note is a strong low-battery signal - raise an alert
  // if the voltage is below threshold (or no voltage was reported but the
  // shutdown reason indicates a power event).
  if (isShutdown) {
    const voltage = event.body.voltage;
    if (typeof voltage !== 'number' || voltage < LOW_BATTERY_THRESHOLD) {
      await createLowBatteryAlert(event);
    }
  }
}

/**
 * Copy for a low-battery alert.
 *
 * `_health.qo` restarts stay worded as restarts. App `health.qo` shutdown
 * notes (brownout/PVD) are shutdowns, not restarts. A missing or non-numeric
 * voltage is labeled unknown so the text never becomes "undefinedV".
 */
function lowBatteryAlertMessage(event: SongbirdEvent): string {
  const voltage = event.body.voltage;
  const voltageLabel =
    typeof voltage === 'number' && Number.isFinite(voltage)
      ? `${voltage.toFixed(2)}V`
      : 'voltage unknown';
  if (typeof event.body.shutdown === 'string') {
    return `Device shut down due to low battery (${voltageLabel})`;
  }
  return `Device restarted due to low battery (${voltageLabel})`;
}

/**
 * Create a low battery alert when device restarts due to insufficient power
 * or shuts down on a brownout/PVD note.
 */
async function createLowBatteryAlert(event: SongbirdEvent): Promise<void> {
  // Skip if unacknowledged alert already exists
  if (await hasUnacknowledgedAlert(event.device_uid, 'low_battery')) {
    return;
  }

  const now = Date.now();
  const ttl = Math.floor(now / 1000) + TTL_SECONDS;
  const alertId = `alert_${randomUUID()}`;
  const message = lowBatteryAlertMessage(event);

  const alertRecord = {
    alert_id: alertId,
    device_uid: event.device_uid,
    serial_number: event.serial_number || 'unknown',
    fleet: event.fleet || 'default',
    type: 'low_battery',
    value: event.body.voltage,
    message,
    created_at: now,
    event_timestamp: event.timestamp * 1000,
    acknowledged: ACKNOWLEDGED.FALSE,
    ack_shard: computeAckShard(ACKNOWLEDGED.FALSE, alertId),
    ttl,
    location: event.location ? {
      lat: event.location.lat,
      lon: event.location.lon,
    } : undefined,
    metadata: {
      voltage: event.body.voltage,
      voltage_mode: event.body.voltage_mode,
      milliamp_hours: event.body.milliamp_hours,
      health_text: event.body.text,
    },
  };

  const command = new PutCommand({
    TableName: ALERTS_TABLE,
    Item: alertRecord,
  });

  await docClient.send(command);
  console.log(`Created low battery alert ${alertId} for ${event.device_uid}: ${message}`);

  // Publish to SNS for notifications
  const alertMessage = {
    device_uid: event.device_uid,
    serial_number: event.serial_number,
    fleet: event.fleet,
    alert_type: 'low_battery',
    value: event.body.voltage,
    message,
    timestamp: event.timestamp,
    location: event.location,
  };

  const publishCommand = new PublishCommand({
    TopicArn: ALERT_TOPIC_ARN,
    Subject: `Songbird Alert: Low Battery - ${event.serial_number || event.device_uid}`,
    Message: JSON.stringify(alertMessage, null, 2),
    MessageAttributes: {
      alert_type: {
        DataType: 'String',
        StringValue: 'low_battery',
      },
      device_uid: {
        DataType: 'String',
        StringValue: event.device_uid,
      },
      fleet: {
        DataType: 'String',
        StringValue: event.fleet || 'default',
      },
    },
  });

  await snsClient.send(publishCommand);
  console.log(`Published low battery alert to SNS for ${event.device_uid}`);
}

/**
 * Check if GPS power save alert should be created
 * Only creates alert if gps_power_saving state changed from false to true
 */
async function checkGpsPowerSaveAlert(event: SongbirdEvent): Promise<void> {
  try {
    // Get current device state to check if gps_power_saving was already true
    const getCommand = new GetCommand({
      TableName: DEVICES_TABLE,
      Key: { device_uid: event.device_uid },
      ProjectionExpression: 'gps_power_saving',
    });

    const result = await docClient.send(getCommand);
    const wasGpsPowerSaving = result.Item?.gps_power_saving === true;

    // Only create alert if state changed from false to true
    if (!wasGpsPowerSaving) {
      await createGpsPowerSaveAlert(event);
    }
  } catch (error) {
    // Log but don't fail the request - alert creation is not critical
    console.error(`Error checking GPS power save alert: ${error}`);
  }
}

/**
 * Create a GPS power save alert when device disables GPS due to no signal
 */
async function createGpsPowerSaveAlert(event: SongbirdEvent): Promise<void> {
  // Skip if unacknowledged alert already exists
  if (await hasUnacknowledgedAlert(event.device_uid, 'gps_power_save')) {
    return;
  }

  const now = Date.now();
  const ttl = Math.floor(now / 1000) + TTL_SECONDS;
  const alertId = `alert_${randomUUID()}`;

  const alertRecord = {
    alert_id: alertId,
    device_uid: event.device_uid,
    serial_number: event.serial_number || 'unknown',
    fleet: event.fleet || 'default',
    type: 'gps_power_save',
    message: 'GPS disabled for power saving - unable to acquire satellite signal',
    created_at: now,
    event_timestamp: event.timestamp * 1000,
    acknowledged: ACKNOWLEDGED.FALSE,
    ack_shard: computeAckShard(ACKNOWLEDGED.FALSE, alertId),
    ttl,
    location: event.location ? {
      lat: event.location.lat,
      lon: event.location.lon,
    } : undefined,
    metadata: {
      mode: event.body.mode,
      transit_locked: event.body.transit_locked,
    },
  };

  const command = new PutCommand({
    TableName: ALERTS_TABLE,
    Item: alertRecord,
  });

  await docClient.send(command);
  console.log(`Created GPS power save alert ${alertId} for ${event.device_uid}`);

  // Publish to SNS for notifications
  const alertMessage = {
    device_uid: event.device_uid,
    serial_number: event.serial_number,
    fleet: event.fleet,
    alert_type: 'gps_power_save',
    message: 'GPS disabled for power saving - unable to acquire satellite signal',
    timestamp: event.timestamp,
    location: event.location,
  };

  const publishCommand = new PublishCommand({
    TopicArn: ALERT_TOPIC_ARN,
    Subject: `Songbird Alert: GPS Power Save - ${event.serial_number || event.device_uid}`,
    Message: JSON.stringify(alertMessage, null, 2),
    MessageAttributes: {
      alert_type: {
        DataType: 'String',
        StringValue: 'gps_power_save',
      },
      device_uid: {
        DataType: 'String',
        StringValue: event.device_uid,
      },
      fleet: {
        DataType: 'String',
        StringValue: event.fleet || 'default',
      },
    },
  });

  await snsClient.send(publishCommand);
  console.log(`Published GPS power save alert to SNS for ${event.device_uid}`);
}

/**
 * Check if no-sat alert should be created
 * Only creates alert if gps_no_sat state changed from false to true
 */
async function checkNoSatAlert(event: SongbirdEvent): Promise<void> {
  try {
    // Get current device state to check if gps_no_sat was already true
    const getCommand = new GetCommand({
      TableName: DEVICES_TABLE,
      Key: { device_uid: event.device_uid },
      ProjectionExpression: 'gps_no_sat',
    });

    const result = await docClient.send(getCommand);
    const wasNoSat = result.Item?.gps_no_sat === true;

    // Only create alert if state changed from false to true
    if (!wasNoSat) {
      await createNoSatAlert(event);
    }
  } catch (error) {
    // Log but don't fail the request - alert creation is not critical
    console.error(`Error checking no-sat alert: ${error}`);
  }
}

/**
 * Create a no-sat alert when device cannot acquire satellite fix
 */
async function createNoSatAlert(event: SongbirdEvent): Promise<void> {
  // Skip if unacknowledged alert already exists
  if (await hasUnacknowledgedAlert(event.device_uid, 'gps_no_sat')) {
    return;
  }

  const now = Date.now();
  const ttl = Math.floor(now / 1000) + TTL_SECONDS;
  const alertId = `alert_${randomUUID()}`;

  const alertRecord = {
    alert_id: alertId,
    device_uid: event.device_uid,
    serial_number: event.serial_number || 'unknown',
    fleet: event.fleet || 'default',
    type: 'gps_no_sat',
    message: 'Unable to obtain GPS location',
    created_at: now,
    event_timestamp: event.timestamp * 1000,
    acknowledged: ACKNOWLEDGED.FALSE,
    ack_shard: computeAckShard(ACKNOWLEDGED.FALSE, alertId),
    ttl,
    location: event.location ? {
      lat: event.location.lat,
      lon: event.location.lon,
    } : undefined,
  };

  const command = new PutCommand({
    TableName: ALERTS_TABLE,
    Item: alertRecord,
  });

  await docClient.send(command);
  console.log(`Created no-sat alert ${alertId} for ${event.device_uid}`);

  // Publish to SNS for notifications
  const alertMessage = {
    device_uid: event.device_uid,
    serial_number: event.serial_number,
    fleet: event.fleet,
    alert_type: 'gps_no_sat',
    message: 'Unable to obtain GPS location',
    timestamp: event.timestamp,
    location: event.location,
  };

  const publishCommand = new PublishCommand({
    TopicArn: ALERT_TOPIC_ARN,
    Subject: `Songbird Alert: Unable to obtain GPS location - ${event.serial_number || event.device_uid}`,
    Message: JSON.stringify(alertMessage, null, 2),
    MessageAttributes: {
      alert_type: {
        DataType: 'String',
        StringValue: 'gps_no_sat',
      },
      device_uid: {
        DataType: 'String',
        StringValue: event.device_uid,
      },
      fleet: {
        DataType: 'String',
        StringValue: event.fleet || 'default',
      },
    },
  });

  await snsClient.send(publishCommand);
  console.log(`Published no-sat alert to SNS for ${event.device_uid}`);
}

async function writeLocationEvent(event: SongbirdEvent): Promise<void> {
  if (!event.location?.lat || !event.location?.lon) {
    console.log('No location data in event, skipping');
    return;
  }

  const timestamp = event.timestamp * 1000; // Convert to milliseconds
  const ttl = Math.floor(Date.now() / 1000) + TTL_SECONDS;

  const record: Record<string, any> = {
    device_uid: event.device_uid,
    timestamp,
    ttl,
    data_type: 'telemetry', // Use telemetry so it's picked up by location query
    event_type: event.event_type,
    event_type_timestamp: `telemetry#${timestamp}`,
    serial_number: event.serial_number || 'unknown',
    fleet: event.fleet || 'default',
    latitude: event.location.lat,
    longitude: event.location.lon,
    location_source: event.location.source || 'triangulation',
  };

  const command = new PutCommand({
    TableName: TELEMETRY_TABLE,
    Item: record,
  });

  await docClient.send(command);
  console.log(`Wrote location event for ${event.device_uid}: ${event.location.source} (${event.location.lat}, ${event.location.lon})`);
}

async function updateDeviceMetadata(event: SongbirdEvent): Promise<void> {
  const now = Date.now();

  const updateExpressions: string[] = [];
  const expressionAttributeNames: Record<string, string> = {};
  const expressionAttributeValues: Record<string, any> = {};

  updateExpressions.push('#last_seen = :last_seen');
  expressionAttributeNames['#last_seen'] = 'last_seen';
  expressionAttributeValues[':last_seen'] = now;

  updateExpressions.push('#updated_at = :updated_at');
  expressionAttributeNames['#updated_at'] = 'updated_at';
  expressionAttributeValues[':updated_at'] = now;

  updateExpressions.push('#status = :status');
  expressionAttributeNames['#status'] = 'status';
  expressionAttributeValues[':status'] = 'online';

  if (event.serial_number) {
    updateExpressions.push('#sn = :sn');
    expressionAttributeNames['#sn'] = 'serial_number';
    expressionAttributeValues[':sn'] = event.serial_number;
  }

  if (event.fleet) {
    updateExpressions.push('#fleet = :fleet');
    expressionAttributeNames['#fleet'] = 'fleet';
    expressionAttributeValues[':fleet'] = event.fleet;
  }

  if (event.body.mode) {
    updateExpressions.push('#mode = :mode');
    expressionAttributeNames['#mode'] = 'current_mode';
    expressionAttributeValues[':mode'] = event.body.mode;
  }

  // For track.qo events, update lock states and GPS power state
  // If locked/gps_power_saving is true, set it; if absent or false, clear it
  if (event.event_type === 'track.qo') {
    updateExpressions.push('#transit_locked = :transit_locked');
    expressionAttributeNames['#transit_locked'] = 'transit_locked';
    expressionAttributeValues[':transit_locked'] = event.body.transit_locked === true;

    updateExpressions.push('#demo_locked = :demo_locked');
    expressionAttributeNames['#demo_locked'] = 'demo_locked';
    expressionAttributeValues[':demo_locked'] = event.body.demo_locked === true;

    updateExpressions.push('#gps_power_saving = :gps_power_saving');
    expressionAttributeNames['#gps_power_saving'] = 'gps_power_saving';
    expressionAttributeValues[':gps_power_saving'] = event.body.gps_power_saving === true;
  }

  // For _track.qo events, track gps_no_sat status
  if (event.event_type === '_track.qo') {
    updateExpressions.push('#gps_no_sat = :gps_no_sat');
    expressionAttributeNames['#gps_no_sat'] = 'gps_no_sat';
    expressionAttributeValues[':gps_no_sat'] = event.status === 'no-sat';
  }

  // Update firmware versions from _session.qo events. Omit the attribute when
  // this session has no parsed version so a later null cannot replace a good one.
  if (typeof event.session?.firmware_version === 'string' && event.session.firmware_version.length > 0) {
    updateExpressions.push('#fw_version = :fw_version');
    expressionAttributeNames['#fw_version'] = 'firmware_version';
    expressionAttributeValues[':fw_version'] = event.session.firmware_version;
  }

  if (typeof event.session?.notecard_version === 'string' && event.session.notecard_version.length > 0) {
    updateExpressions.push('#nc_version = :nc_version');
    expressionAttributeNames['#nc_version'] = 'notecard_version';
    expressionAttributeValues[':nc_version'] = event.session.notecard_version;
  }

  if (event.session?.notecard_sku) {
    updateExpressions.push('#nc_sku = :nc_sku');
    expressionAttributeNames['#nc_sku'] = 'notecard_sku';
    expressionAttributeValues[':nc_sku'] = event.session.notecard_sku;
  }

  // Update USB power status from _session.qo events
  if (event.session?.usb_powered !== undefined) {
    updateExpressions.push('#usb_powered = :usb_powered');
    expressionAttributeNames['#usb_powered'] = 'usb_powered';
    expressionAttributeValues[':usb_powered'] = event.session.usb_powered;
  }

  // Update USB power status from _health.qo voltage_mode field
  // This is more frequently reported than _session.qo and gives real-time power status
  if (event.body.voltage_mode !== undefined) {
    updateExpressions.push('#usb_powered = :usb_powered');
    expressionAttributeNames['#usb_powered'] = 'usb_powered';
    expressionAttributeValues[':usb_powered'] = event.body.voltage_mode === 'usb';
  }

  updateExpressions.push('#created_at = if_not_exists(#created_at, :created_at)');
  expressionAttributeNames['#created_at'] = 'created_at';
  expressionAttributeValues[':created_at'] = now;

  const command = new UpdateCommand({
    TableName: DEVICES_TABLE,
    Key: { device_uid: event.device_uid },
    UpdateExpression: 'SET ' + updateExpressions.join(', '),
    ExpressionAttributeNames: expressionAttributeNames,
    ExpressionAttributeValues: expressionAttributeValues,
  });

  await docClient.send(command);
  console.log(`Updated device metadata for ${event.device_uid}`);

  // Latest readings live on their own conditional updates. A ConditionExpression
  // on the update above would reject last_seen/status when an older note arrives
  // in a late sync batch. Each snapshot compares its own stored time and ignores
  // ConditionalCheckFailedException.
  await updateLatestSnapshots(event);

  // Clear pending_mode if the device's reported mode matches it
  if (event.body.mode) {
    try {
      await docClient.send(new UpdateCommand({
        TableName: DEVICES_TABLE,
        Key: { device_uid: event.device_uid },
        UpdateExpression: 'REMOVE pending_mode',
        ConditionExpression: 'pending_mode = :reported_mode',
        ExpressionAttributeValues: { ':reported_mode': event.body.mode },
      }));
      console.log(`Cleared pending_mode for ${event.device_uid} (matched ${event.body.mode})`);
    } catch (err: any) {
      if (err.name !== 'ConditionalCheckFailedException') {
        console.error('Error clearing pending_mode:', err);
      }
    }
  }
}

/**
 * Unix seconds suitable for ordering a latest-snapshot. Zero and non-finite
 * values cannot be compared, so callers skip the snapshot write instead.
 */
function snapshotTime(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * ConditionExpression: the snapshot is missing, or its stored time is strictly
 * older than the incoming one. A missing parent or missing child both count as
 * "none stored". Covers last_telemetry.timestamp, last_location.time, and
 * last_power.timestamp.
 */
function newerThanStoredCondition(parent: string, child: string, incoming: string): string {
  return `attribute_not_exists(${parent}) OR attribute_not_exists(${parent}.${child}) OR ${parent}.${child} < ${incoming}`;
}

interface ConditionalSnapshot {
  set: string[];
  names: Record<string, string>;
  values: Record<string, any>;
  condition: string;
}

/**
 * Apply one latest-snapshot write. ConditionalCheckFailedException means the
 * stored reading is newer (or the same age) and is ignored. Any other failure
 * propagates so Notehub retries the event.
 */
async function writeConditionalSnapshot(deviceUid: string, snapshot: ConditionalSnapshot): Promise<void> {
  if (snapshot.set.length === 0) {
    return;
  }
  try {
    await docClient.send(new UpdateCommand({
      TableName: DEVICES_TABLE,
      Key: { device_uid: deviceUid },
      UpdateExpression: 'SET ' + snapshot.set.join(', '),
      ConditionExpression: snapshot.condition,
      ExpressionAttributeNames: snapshot.names,
      ExpressionAttributeValues: snapshot.values,
    }));
  } catch (err: any) {
    if (err?.name !== 'ConditionalCheckFailedException') {
      throw err;
    }
    console.log(`Skipped stale snapshot for ${deviceUid}`);
  }
}

/**
 * Latest readings that arrive out of order (Notecard sync batches) must not
 * replace a newer stored sample. Each field is its own UpdateItem so a stale
 * sample does not block last_seen, status, or the other snapshots on this event.
 * voltage has no timestamp of its own, so voltage_at (unix seconds) is stored
 * beside it and used as the guard for both _log.qo and _health.qo.
 */
async function updateLatestSnapshots(event: SongbirdEvent): Promise<void> {
  const eventTs = snapshotTime(event.timestamp);

  if (event.event_type === 'track.qo' && eventTs !== undefined) {
    await writeConditionalSnapshot(event.device_uid, {
      set: ['#telemetry = :telemetry'],
      names: { '#telemetry': 'last_telemetry', '#ts': 'timestamp' },
      values: {
        ':telemetry': {
          temp: event.body.temp,
          humidity: event.body.humidity,
          pressure: event.body.pressure,
          // voltage is not sent on track.qo; last_power / voltage come from _log.qo and _health.qo
          motion: event.body.motion,
          timestamp: eventTs,
        },
        ':telemetry_ts': eventTs,
      },
      condition: newerThanStoredCondition('#telemetry', '#ts', ':telemetry_ts'),
    });
  }

  if (event.location?.lat !== undefined && event.location?.lon !== undefined) {
    const locTime = snapshotTime(event.location.time) ?? eventTs;
    if (locTime !== undefined) {
      await writeConditionalSnapshot(event.device_uid, {
        set: ['#loc = :loc'],
        names: { '#loc': 'last_location', '#time': 'time' },
        values: {
          ':loc': {
            lat: event.location.lat,
            lon: event.location.lon,
            time: locTime,
            source: event.location.source || 'gps',
            name: event.location.name,
          },
          ':loc_time': locTime,
        },
        condition: newerThanStoredCondition('#loc', '#time', ':loc_time'),
      });
    }
  }

  if (event.event_type === '_log.qo' && eventTs !== undefined) {
    await writeConditionalSnapshot(event.device_uid, {
      set: ['#power = :power'],
      names: { '#power': 'last_power', '#ts': 'timestamp' },
      values: {
        ':power': {
          voltage: event.body.voltage,
          temperature: event.body.temperature,
          milliamp_hours: event.body.milliamp_hours,
          timestamp: eventTs,
        },
        ':power_ts': eventTs,
      },
      condition: newerThanStoredCondition('#power', '#ts', ':power_ts'),
    });

    if (event.body.voltage !== undefined) {
      await writeLatestVoltage(event.device_uid, event.body.voltage, eventTs);
    }
  }

  // _health.qo voltage is the fallback when Mojo (_log.qo) is absent. It shares
  // voltage_at with Mojo so an older health note cannot replace a newer voltage.
  if (event.event_type === '_health.qo' && event.body.voltage !== undefined && eventTs !== undefined) {
    await writeLatestVoltage(event.device_uid, event.body.voltage, eventTs);
  }
}

async function writeLatestVoltage(deviceUid: string, voltage: number, eventTs: number): Promise<void> {
  await writeConditionalSnapshot(deviceUid, {
    set: ['#voltage = :voltage', '#voltage_at = :voltage_at'],
    names: { '#voltage': 'voltage', '#voltage_at': 'voltage_at' },
    values: {
      ':voltage': voltage,
      ':voltage_at': eventTs,
    },
    condition: 'attribute_not_exists(#voltage_at) OR #voltage_at < :voltage_at',
  });
}

async function processCommandAck(event: SongbirdEvent): Promise<void> {
  const cmdId = event.body.cmd_id;
  if (!cmdId) {
    console.log('Command ack missing cmd_id, skipping');
    return;
  }

  const now = Date.now();

  const command = new UpdateCommand({
    TableName: COMMANDS_TABLE,
    Key: {
      device_uid: event.device_uid,
      command_id: cmdId,
    },
    UpdateExpression: 'SET #status = :status, #message = :message, #executed_at = :executed_at, #updated_at = :updated_at',
    ExpressionAttributeNames: {
      '#status': 'status',
      '#message': 'message',
      '#executed_at': 'executed_at',
      '#updated_at': 'updated_at',
    },
    ExpressionAttributeValues: {
      ':status': event.body.status || 'unknown',
      ':message': event.body.message || '',
      ':executed_at': event.body.executed_at ? event.body.executed_at * 1000 : now,
      ':updated_at': now,
    },
  });

  await docClient.send(command);
  console.log(`Updated command ${cmdId} with status: ${event.body.status}`);
}

async function storeAlert(event: SongbirdEvent): Promise<void> {
  const alertType = event.body.type || 'unknown';

  // Skip if unacknowledged alert already exists
  if (await hasUnacknowledgedAlert(event.device_uid, alertType)) {
    return;
  }

  const now = Date.now();
  const ttl = Math.floor(now / 1000) + TTL_SECONDS;

  // Generate a unique alert ID
  const alertId = `alert_${randomUUID()}`;

  const alertRecord = {
    alert_id: alertId,
    device_uid: event.device_uid,
    serial_number: event.serial_number || 'unknown',
    fleet: event.fleet || 'default',
    type: alertType,
    value: event.body.value,
    threshold: event.body.threshold,
    message: event.body.message || '',
    created_at: now,
    event_timestamp: event.timestamp * 1000,
    acknowledged: ACKNOWLEDGED.FALSE, // String for GSI partition key
    ack_shard: computeAckShard(ACKNOWLEDGED.FALSE, alertId),
    ttl,
    location: event.location ? {
      lat: event.location.lat,
      lon: event.location.lon,
    } : undefined,
  };

  const command = new PutCommand({
    TableName: ALERTS_TABLE,
    Item: alertRecord,
  });

  await docClient.send(command);
  console.log(`Stored alert ${alertId} for ${event.device_uid}`);
}

async function publishAlert(event: SongbirdEvent): Promise<void> {
  const alertMessage = {
    device_uid: event.device_uid,
    serial_number: event.serial_number,
    fleet: event.fleet,
    alert_type: event.body.type,
    value: event.body.value,
    threshold: event.body.threshold,
    message: event.body.message,
    timestamp: event.timestamp,
    location: event.location,
  };

  const command = new PublishCommand({
    TopicArn: ALERT_TOPIC_ARN,
    Subject: `Songbird Alert: ${event.body.type} - ${event.serial_number || event.device_uid}`,
    Message: JSON.stringify(alertMessage, null, 2),
    MessageAttributes: {
      alert_type: {
        DataType: 'String',
        StringValue: event.body.type || 'unknown',
      },
      device_uid: {
        DataType: 'String',
        StringValue: event.device_uid,
      },
      fleet: {
        DataType: 'String',
        StringValue: event.fleet || 'default',
      },
    },
  });

  await snsClient.send(command);
  console.log(`Published alert to SNS: ${event.body.type}`);
}

/**
 * Write GPS tracking event to telemetry table
 * Handles _track.qo events from Notecard's card.location.track
 */
async function writeTrackingEvent(event: SongbirdEvent): Promise<void> {
  if (!event.location?.lat || !event.location?.lon) {
    console.log('No location data in _track.qo event, skipping');
    return;
  }

  const timestamp = event.timestamp * 1000; // Convert to milliseconds
  const ttl = Math.floor(Date.now() / 1000) + TTL_SECONDS;

  const record: Record<string, any> = {
    device_uid: event.device_uid,
    timestamp,
    ttl,
    data_type: 'tracking',
    event_type: event.event_type,
    event_type_timestamp: `tracking#${timestamp}`,
    serial_number: event.serial_number || 'unknown',
    fleet: event.fleet || 'default',
    latitude: event.location.lat,
    longitude: event.location.lon,
    location_source: event.location.source || 'gps',
  };

  // Add tracking-specific fields
  if (event.body.velocity !== undefined) {
    record.velocity = event.body.velocity;
  }
  if (event.body.bearing !== undefined) {
    record.bearing = event.body.bearing;
  }
  if (event.body.distance !== undefined) {
    record.distance = event.body.distance;
  }
  if (event.body.seconds !== undefined) {
    record.seconds = event.body.seconds;
  }
  if (event.body.dop !== undefined) {
    record.dop = event.body.dop;
  }
  if (event.body.journey !== undefined) {
    record.journey_id = event.body.journey;
  }
  if (event.body.jcount !== undefined) {
    record.jcount = event.body.jcount;
  }
  if (event.body.motion !== undefined) {
    record.motion = event.body.motion;
  }

  const command = new PutCommand({
    TableName: TELEMETRY_TABLE,
    Item: record,
  });

  await docClient.send(command);
  console.log(`Wrote tracking event for ${event.device_uid} (journey: ${event.body.journey}, jcount: ${event.body.jcount})`);
}

function isConditionalCheckFailed(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: string }).name === 'ConditionalCheckFailedException'
  );
}

/**
 * Set one journey timestamp only when it moves in the allowed direction.
 *
 * Stored journey times are Unix milliseconds. `comparison` is `<` for
 * end_time (only forward) and `>` for start_time (only backward).
 * ConditionalCheckFailedException is a no-op: the point is out of order,
 * the rest of the upsert still runs, and the handler still acks the event
 * so Notehub does not retry it.
 */
async function updateJourneyTimestamp(
  deviceUid: string,
  journeyId: number,
  alias: '#end_time' | '#start_time',
  attribute: 'end_time' | 'start_time',
  timestampMs: number,
  comparison: '<' | '>'
): Promise<void> {
  try {
    await docClient.send(new UpdateCommand({
      TableName: JOURNEYS_TABLE,
      Key: {
        device_uid: deviceUid,
        journey_id: journeyId,
      },
      UpdateExpression: `SET ${alias} = :t`,
      ConditionExpression: `attribute_not_exists(${alias}) OR ${alias} ${comparison} :t`,
      ExpressionAttributeNames: {
        [alias]: attribute,
      },
      ExpressionAttributeValues: {
        ':t': timestampMs,
      },
    }));
  } catch (error) {
    if (isConditionalCheckFailed(error)) {
      return;
    }
    throw error;
  }
}

/**
 * Upsert journey record
 * - Creates new journey when jcount === 1
 * - Updates point_count and distance on every point (unconditional)
 * - Moves end_time forward only. _track.qo uses where_when, which can
 *   arrive out of order or earlier than the journey id.
 * - Moves start_time backward when a point is earlier than the journey-id
 *   seed. Later points do not move it forward.
 * - Marks previous journey as completed when a new one starts
 *
 * Times are Unix milliseconds: start is seeded from journey_id * 1000
 * (device clock when transit started) and end_time is where_when * 1000.
 * The monotonic updates run before the distance update so a retry after a
 * failed distance write does not apply the same point's timestamp twice.
 */
async function upsertJourney(event: SongbirdEvent): Promise<void> {
  const journeyId = event.body.journey;
  const jcount = event.body.jcount;

  if (!journeyId || !jcount) {
    console.log('Missing journey or jcount in _track.qo event, skipping journey upsert');
    return;
  }

  const now = Date.now();
  const ttl = Math.floor(Date.now() / 1000) + TTL_SECONDS;
  // event.timestamp is Unix seconds (where_when for _track.qo). Rows store ms.
  const timestampMs = event.timestamp * 1000;
  const startSeedMs = journeyId * 1000;

  // If this is the first point of a new journey, mark previous journey as completed
  if (jcount === 1) {
    await markPreviousJourneyCompleted(event.device_uid, journeyId);
  }

  await updateJourneyTimestamp(
    event.device_uid,
    journeyId,
    '#end_time',
    'end_time',
    timestampMs,
    '<'
  );

  // The seed is the journey id, not the GPS fix. Only an earlier fix extends
  // the window. A point at or after the seed cannot be a new minimum, because
  // start_time is never moved forward from that seed.
  if (timestampMs < startSeedMs) {
    await updateJourneyTimestamp(
      event.device_uid,
      journeyId,
      '#start_time',
      'start_time',
      timestampMs,
      '>'
    );
  }

  // Calculate cumulative distance
  const distance = event.body.distance || 0;

  // Point count and distance stay unconditional. end_time is not in this
  // update — a late point must not overwrite a later end_time.
  const command = new UpdateCommand({
    TableName: JOURNEYS_TABLE,
    Key: {
      device_uid: event.device_uid,
      journey_id: journeyId,
    },
    UpdateExpression: `
      SET #status = :status,
          #start_time = if_not_exists(#start_time, :start_time),
          #point_count = :point_count,
          #total_distance = if_not_exists(#total_distance, :zero) + :distance,
          #ttl = :ttl,
          #updated_at = :updated_at
    `,
    ExpressionAttributeNames: {
      '#status': 'status',
      '#start_time': 'start_time',
      '#point_count': 'point_count',
      '#total_distance': 'total_distance',
      '#ttl': 'ttl',
      '#updated_at': 'updated_at',
    },
    ExpressionAttributeValues: {
      ':status': 'active',
      ':start_time': startSeedMs,
      ':point_count': jcount,
      ':distance': distance,
      ':zero': 0,
      ':ttl': ttl,
      ':updated_at': now,
    },
  });

  await docClient.send(command);
  console.log(`Upserted journey ${journeyId} for ${event.device_uid} (point ${jcount})`);
}

/**
 * Mark previous journey as completed when a new journey starts
 */
async function markPreviousJourneyCompleted(deviceUid: string, currentJourneyId: number): Promise<void> {
  // Query for the most recent active journey that's not the current one
  const queryCommand = new QueryCommand({
    TableName: JOURNEYS_TABLE,
    KeyConditionExpression: 'device_uid = :device_uid AND journey_id < :current_journey',
    FilterExpression: '#status = :active',
    ExpressionAttributeNames: {
      '#status': 'status',
    },
    ExpressionAttributeValues: {
      ':device_uid': deviceUid,
      ':current_journey': currentJourneyId,
      ':active': 'active',
    },
    ScanIndexForward: false, // Most recent first
    Limit: 1,
  });

  const result = await docClient.send(queryCommand);

  if (result.Items && result.Items.length > 0) {
    const previousJourney = result.Items[0];

    const updateCommand = new UpdateCommand({
      TableName: JOURNEYS_TABLE,
      Key: {
        device_uid: deviceUid,
        journey_id: previousJourney.journey_id,
      },
      UpdateExpression: 'SET #status = :status, #updated_at = :updated_at',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#updated_at': 'updated_at',
      },
      ExpressionAttributeValues: {
        ':status': 'completed',
        ':updated_at': Date.now(),
      },
    });

    await docClient.send(updateCommand);
    console.log(`Marked journey ${previousJourney.journey_id} as completed for ${deviceUid}`);
  }
}

/**
 * Write location to the locations history table
 * Records all location events regardless of source for unified location history
 */
async function writeLocationHistory(event: SongbirdEvent): Promise<void> {
  if (!event.location?.lat || !event.location?.lon) {
    return;
  }

  const timestamp = event.timestamp * 1000; // Convert to milliseconds
  const ttl = Math.floor(Date.now() / 1000) + TTL_SECONDS;

  const record: Record<string, any> = {
    device_uid: event.device_uid,
    timestamp,
    ttl,
    latitude: event.location.lat,
    longitude: event.location.lon,
    source: event.location.source || 'unknown',
    location_name: event.location.name,
    event_type: event.event_type,
    serial_number: event.serial_number || 'unknown',
    fleet: event.fleet || 'default',
  };

  // Add journey info if this is a tracking event
  if (event.event_type === '_track.qo') {
    if (event.body.journey !== undefined) {
      record.journey_id = event.body.journey;
    }
    if (event.body.jcount !== undefined) {
      record.jcount = event.body.jcount;
    }
    if (event.body.velocity !== undefined) {
      record.velocity = event.body.velocity;
    }
    if (event.body.bearing !== undefined) {
      record.bearing = event.body.bearing;
    }
    if (event.body.distance !== undefined) {
      record.distance = event.body.distance;
    }
    if (event.body.dop !== undefined) {
      record.dop = event.body.dop;
    }
  }

  const command = new PutCommand({
    TableName: LOCATIONS_TABLE,
    Item: record,
  });

  await docClient.send(command);
  console.log(`Wrote location history for ${event.device_uid}: ${event.location.source} (${event.location.lat}, ${event.location.lon})`);
}

/**
 * Complete all active journeys when device exits transit mode
 * This ensures journeys are properly closed when mode changes to demo, storage, or sleep
 */
async function completeActiveJourneysOnModeChange(deviceUid: string, newMode: string): Promise<void> {
  // Query for all active journeys for this device
  const queryCommand = new QueryCommand({
    TableName: JOURNEYS_TABLE,
    IndexName: 'status-index',
    KeyConditionExpression: '#status = :active',
    FilterExpression: 'device_uid = :device_uid',
    ExpressionAttributeNames: {
      '#status': 'status',
    },
    ExpressionAttributeValues: {
      ':active': 'active',
      ':device_uid': deviceUid,
    },
  });

  try {
    const result = await docClient.send(queryCommand);

    if (result.Items && result.Items.length > 0) {
      console.log(`Mode changed to ${newMode} - completing ${result.Items.length} active journey(s) for ${deviceUid}`);

      // Mark each active journey as completed
      for (const journey of result.Items) {
        const updateCommand = new UpdateCommand({
          TableName: JOURNEYS_TABLE,
          Key: {
            device_uid: deviceUid,
            journey_id: journey.journey_id,
          },
          UpdateExpression: 'SET #status = :status, #updated_at = :updated_at',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#updated_at': 'updated_at',
          },
          ExpressionAttributeValues: {
            ':status': 'completed',
            ':updated_at': Date.now(),
          },
        });

        await docClient.send(updateCommand);
        console.log(`Marked journey ${journey.journey_id} as completed due to mode change to ${newMode}`);
      }
    }
  } catch (error) {
    // Log but don't fail the request - journey completion is not critical
    console.error(`Error completing active journeys on mode change: ${error}`);
  }
}

/**
 * Check if mode has changed and write a mode_change event to telemetry table
 * This allows the activity feed to show mode changes
 */
async function trackModeChange(event: SongbirdEvent): Promise<void> {
  if (!event.body.mode) {
    return; // No mode in event, nothing to track
  }

  try {
    // Get current device mode from devices table
    const getCommand = new GetCommand({
      TableName: DEVICES_TABLE,
      Key: { device_uid: event.device_uid },
      ProjectionExpression: 'current_mode',
    });

    const result = await docClient.send(getCommand);
    const previousMode = result.Item?.current_mode;

    // If mode has changed (or device is new), record the change
    if (previousMode && previousMode !== event.body.mode) {
      const timestamp = event.timestamp * 1000; // Convert to milliseconds
      const ttl = Math.floor(Date.now() / 1000) + TTL_SECONDS;

      const record: Record<string, any> = {
        device_uid: event.device_uid,
        timestamp,
        ttl,
        data_type: 'mode_change',
        event_type: event.event_type,
        event_type_timestamp: `mode_change#${timestamp}`,
        serial_number: event.serial_number || 'unknown',
        fleet: event.fleet || 'default',
        previous_mode: previousMode,
        new_mode: event.body.mode,
      };

      const putCommand = new PutCommand({
        TableName: TELEMETRY_TABLE,
        Item: record,
      });

      await docClient.send(putCommand);
      console.log(`Recorded mode change for ${event.device_uid}: ${previousMode} -> ${event.body.mode}`);
    }
  } catch (error) {
    // Log but don't fail the request - mode tracking is not critical
    console.error(`Error tracking mode change: ${error}`);
  }
}

/**
 * Write a Notecard swap event to the telemetry table for the activity feed
 */
async function writeNotecardSwapEvent(
  serialNumber: string,
  oldDeviceUid: string,
  newDeviceUid: string,
  timestamp: number
): Promise<void> {
  const timestampMs = timestamp * 1000;
  const ttl = Math.floor(Date.now() / 1000) + TTL_SECONDS;

  const record = {
    device_uid: newDeviceUid,
    serial_number: serialNumber,
    timestamp: timestampMs,
    ttl,
    data_type: 'notecard_swap',
    event_type: 'notecard_swap',
    event_type_timestamp: `notecard_swap#${timestampMs}`,
    old_device_uid: oldDeviceUid,
    new_device_uid: newDeviceUid,
  };

  const command = new PutCommand({
    TableName: TELEMETRY_TABLE,
    Item: record,
  });

  await docClient.send(command);
  console.log(`Recorded Notecard swap for ${serialNumber}: ${oldDeviceUid} -> ${newDeviceUid}`);
}

/**
 * Check if device has an unacknowledged alert of the specified type
 * Used to prevent duplicate alerts from piling up
 */
async function hasUnacknowledgedAlert(deviceUid: string, alertType: string): Promise<boolean> {
  const queryCommand = new QueryCommand({
    TableName: ALERTS_TABLE,
    IndexName: 'device-index',
    KeyConditionExpression: 'device_uid = :device_uid',
    FilterExpression: '#type = :alert_type AND acknowledged = :false',
    ExpressionAttributeNames: {
      '#type': 'type',
    },
    ExpressionAttributeValues: {
      ':device_uid': deviceUid,
      ':alert_type': alertType,
      ':false': ACKNOWLEDGED.FALSE,
    },
    ScanIndexForward: false, // Most recent first
  });

  try {
    const result = await docClient.send(queryCommand);
    const hasUnacked = (result.Items?.length || 0) > 0;

    if (hasUnacked) {
      console.log(`Skipping duplicate alert creation: device ${deviceUid} already has unacknowledged ${alertType} alert`);
    }

    return hasUnacked;
  } catch (error) {
    console.error(`Error checking for duplicate alert: ${error}`);
    // On error, allow alert creation (fail open)
    return false;
  }
}
