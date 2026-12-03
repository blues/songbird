/**
 * API fixtures shaped like the dashboard client in src/api and src/types.
 * Playwright fulfills these for https://songbird-e2e.invalid so the browser
 * never reaches API Gateway, Cognito, or Mapbox.
 */

import type { ActivityResponse } from '@/api/activity';
import type { AlertsResponse } from '@/api/alerts';
import type { AllCommandsResponse, CommandsResponse } from '@/api/commands';
import type { PublicDeviceResponse } from '@/api/devices';
import type { NotehubFleetsResponse } from '@/api/notehub';
import type { AllFleetDefaultsResponse } from '@/api/settings';
import type { GroupsResponse, UnassignedDevicesResponse, UsersResponse } from '@/api/users';
import type {
  ActivityItem,
  Alert,
  Command,
  ConfigResponse,
  Device,
  DevicesResponse,
  HealthResponse,
  JourneysResponse,
  LocationHistoryResponse,
  LocationPoint,
  LocationResponse,
  NotehubFleet,
  NotehubStatus,
  PowerPoint,
  PowerResponse,
  TelemetryPoint,
  TelemetryResponse,
  UserInfo,
  VisitedCitiesResponse,
} from '@/types';
import type { ChatHistoryResponse, SessionListResponse } from '@/types/analytics';

export const API_ORIGIN = 'https://songbird-e2e.invalid';

export const E2E_CONFIG = {
  apiUrl: API_ORIGIN,
  region: 'us-east-1',
  userPoolId: 'us-east-1_e2eE2Epool',
  userPoolClientId: 'e2eclientid00000000000000',
  mapboxToken: '',
  notehubProjectUID: 'app:e2e-notehub-project',
};

const NOW = '2026-12-01T15:04:00.000Z';

export const device: Device = {
  serial_number: 'songbird01-bds',
  device_uid: 'dev:864475040000001',
  name: 'Field Kit Alpha',
  fleet_uid: 'fleet-demo',
  fleet_name: 'Demo Fleet',
  assigned_to: 'e2e-admin@songbird.test',
  assigned_to_name: 'E2E Admin',
  status: 'online',
  last_seen: NOW,
  mode: 'demo',
  temperature: 21.5,
  humidity: 48,
  pressure: 1013,
  voltage: 4.1,
  latitude: 42.3601,
  longitude: -71.0589,
  location_time: NOW,
  location_source: 'gps',
  location_name: 'Boston, MA',
  audio_enabled: true,
  created_at: NOW,
  updated_at: NOW,
};

export const alert: Alert = {
  alert_id: 'alert-temp-1',
  device_uid: device.device_uid,
  serial_number: device.serial_number,
  fleet: device.fleet_uid,
  type: 'temp_high',
  value: 42,
  threshold: 35,
  message: 'Temperature exceeded 35°C',
  created_at: Date.parse(NOW),
  acknowledged: 'false',
};

export const command: Command = {
  command_id: 'cmd-ping-1',
  device_uid: device.device_uid,
  serial_number: device.serial_number,
  cmd: 'ping',
  status: 'ok',
  created_at: NOW,
  ack_status: 'ok',
  ack_message: 'pong',
};

export const activity: ActivityItem = {
  id: 'act-1',
  type: 'alert',
  device_uid: device.device_uid,
  device_name: device.name,
  message: 'Temperature exceeded 35°C',
  timestamp: NOW,
  data: {
    alert_type: 'temp_high',
    value: 42,
    threshold: 35,
  },
};

export const user: UserInfo = {
  username: 'e2e-admin',
  email: 'e2e-admin@songbird.test',
  name: 'E2E Admin',
  status: 'CONFIRMED',
  created_at: NOW,
  groups: ['Admin'],
  assigned_devices: [device.device_uid],
};

export const fleet: NotehubFleet = {
  uid: 'fleet-demo',
  name: 'Demo Fleet',
  created: NOW,
};

export const warehouseFleet: NotehubFleet = {
  uid: 'fleet-warehouse',
  name: 'Warehouse',
  created: NOW,
};

/** Second device so a header fleet selection can hide one of the two. */
export const warehouseDevice: Device = {
  ...device,
  serial_number: 'songbird02-bds',
  device_uid: 'dev:864475040000002',
  name: 'Field Kit Beta',
  fleet_uid: warehouseFleet.uid,
  fleet_name: warehouseFleet.name,
};

const e2eDevices: Device[] = [device, warehouseDevice];

const telemetryPoint = {
  time: NOW,
  temperature: 21.5,
  humidity: 48,
  pressure: 1013,
} satisfies TelemetryPoint;

const locationPoint = {
  time: NOW,
  lat: 42.3601,
  lon: -71.0589,
  source: 'gps',
} satisfies LocationPoint;

function deviceResource(serial: string, sub: string | undefined) {
  if (decodeURIComponent(serial) !== device.serial_number) {
    return undefined;
  }
  if (!sub) {
    return device;
  }
  switch (sub) {
    case 'telemetry':
      return {
        device_uid: device.device_uid,
        hours: 24,
        count: 1,
        telemetry: [telemetryPoint],
      } satisfies TelemetryResponse;
    case 'location':
      return {
        device_uid: device.device_uid,
        hours: 24,
        count: 1,
        locations: [locationPoint],
      } satisfies LocationResponse;
    case 'locations':
      return {
        device_uid: device.device_uid,
        hours: 24,
        count: 1,
        locations: [{ ...locationPoint, location_name: 'Boston, MA' }],
      } satisfies LocationHistoryResponse;
    case 'power':
      return {
        device_uid: device.device_uid,
        hours: 24,
        count: 1,
        power: [{ time: NOW, voltage: 4.1 } satisfies PowerPoint],
      } satisfies PowerResponse;
    case 'health':
      return {
        device_uid: device.device_uid,
        hours: 168,
        count: 0,
        health: [],
      } satisfies HealthResponse;
    case 'commands':
      return { device_uid: device.device_uid, commands: [command] } satisfies CommandsResponse;
    case 'journeys':
      return { device_uid: device.device_uid, journeys: [], count: 0 } satisfies JourneysResponse;
    case 'visited-cities':
      return {
        serial_number: device.serial_number,
        cities: [],
        totalLocations: 0,
        dateRange: { from: null, to: null },
      } satisfies VisitedCitiesResponse;
    case 'config':
      return {
        device_uid: device.device_uid,
        config: { mode: 'demo' },
        schema: {},
      } satisfies ConfigResponse;
    default:
      return undefined;
  }
}

/** Return a JSON body for a known read, or undefined when the call is unmocked. */
export function fixtureFor(method: string, url: URL): unknown | undefined {
  if (method !== 'GET') {
    return undefined;
  }
  const path = url.pathname;

  if (path === '/v1/devices') {
    // The devices Lambda filters on `fleet` (Notehub fleet UID), not `fleet_uid`.
    const fleetParam = url.searchParams.get('fleet');
    const devices = fleetParam
      ? e2eDevices.filter((item) => item.fleet_uid === fleetParam)
      : e2eDevices;
    return { devices, total: devices.length } satisfies DevicesResponse;
  }
  if (path === '/v1/devices/unassigned') {
    return { devices: [] } satisfies UnassignedDevicesResponse;
  }
  if (path === '/v1/users') {
    return { users: [user] } satisfies UsersResponse;
  }
  if (path === '/v1/users/groups') {
    return {
      groups: [
        { name: 'Admin', description: 'Full access' },
        { name: 'Sales', description: 'Manage own devices' },
        { name: 'FieldEngineering', description: 'View all devices' },
        { name: 'Viewer', description: 'Read only' },
      ],
    } satisfies GroupsResponse;
  }
  if (path === '/v1/alerts') {
    const acknowledged = url.searchParams.get('acknowledged');
    const serial = url.searchParams.get('serial_number');
    const include =
      acknowledged !== 'true' && (serial === null || serial === device.serial_number);
    const alerts = include ? [alert] : [];
    return { alerts, count: alerts.length, active_count: alerts.length } satisfies AlertsResponse;
  }
  if (path === '/v1/activity') {
    return {
      hours: Number(url.searchParams.get('hours') ?? 24),
      count: 1,
      activities: [activity],
    } satisfies ActivityResponse;
  }
  if (path === '/v1/commands') {
    return { commands: [command], total: 1 } satisfies AllCommandsResponse;
  }
  if (path === '/v1/notehub/fleets') {
    return { fleets: [fleet, warehouseFleet] } satisfies NotehubFleetsResponse;
  }
  if (path === '/v1/notehub/status') {
    return {
      project: { uid: 'app:e2e', name: 'Songbird E2E' },
      routes: [],
      fleets: [fleet],
      device_count: 1,
      health: 'healthy',
      last_checked: NOW,
    } satisfies NotehubStatus;
  }
  if (path === '/v1/settings/fleet-defaults') {
    return { fleet_defaults: [] } satisfies AllFleetDefaultsResponse;
  }
  if (path === '/analytics/history') {
    return { history: [], total: 0 } satisfies ChatHistoryResponse;
  }
  if (path === '/analytics/sessions') {
    return { sessions: [], total: 0 } satisfies SessionListResponse;
  }

  const deviceMatch = path.match(/^\/v1\/devices\/([^/]+)(?:\/([^/]+))?$/);
  if (deviceMatch) {
    return deviceResource(deviceMatch[1], deviceMatch[2]);
  }

  const publicMatch = path.match(/^\/v1\/public\/devices\/([^/]+)$/);
  if (publicMatch && decodeURIComponent(publicMatch[1]) === device.serial_number) {
    return {
      ...device,
      recent_telemetry: [
        {
          timestamp: NOW,
          temperature: 21.5,
          humidity: 48,
          pressure: 1013,
          voltage: 4.1,
        },
      ],
    } satisfies PublicDeviceResponse;
  }

  return undefined;
}
