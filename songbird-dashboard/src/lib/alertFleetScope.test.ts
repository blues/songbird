import { describe, expect, it } from 'vitest';
import type { Alert } from '@/types';
import { scopeAlertsToDevices } from './alertFleetScope';

const ORPHAN_UID = 'dev:868531061598350';

function alert(id: string, device_uid: string): Alert {
  return {
    alert_id: id,
    device_uid,
    type: 'temp_high',
    message: 'Temperature exceeded the threshold',
    created_at: 1,
    acknowledged: false,
  };
}

/**
 * Five alert records: two on dev:1, one each on dev:2 and dev:3, and one whose
 * device_uid is not in the device list. That is 5 alerts and 3 devices.
 */
const alerts = [
  alert('a1', 'dev:1'),
  alert('a2', 'dev:1'),
  alert('a3', 'dev:2'),
  alert('a4', 'dev:3'),
  alert('a5', ORPHAN_UID),
];

const devices = [
  { device_uid: 'dev:1' },
  { device_uid: 'dev:2' },
  { device_uid: 'dev:3' },
  { device_uid: 'dev:quiet' },
];

describe('scopeAlertsToDevices', () => {
  it('counts alert records separately from distinct devices', () => {
    const scope = scopeAlertsToDevices(alerts, devices, true);

    expect(scope.activeAlertCount).toBe(5);
    expect(scope.devicesWithAlerts).toBe(3);
    expect(scope.alerts).toHaveLength(5);
  });

  it('includes an alert with no device record only for All fleets', () => {
    const allFleets = scopeAlertsToDevices(alerts, devices, true);
    const knownDevices = scopeAlertsToDevices(alerts, devices, false);

    expect(allFleets.alerts.map((item) => item.device_uid)).toContain(ORPHAN_UID);
    expect(allFleets.activeAlertCount).toBe(5);
    expect(allFleets.devicesWithAlerts).toBe(3);

    expect(knownDevices.alerts.map((item) => item.device_uid)).not.toContain(ORPHAN_UID);
    expect(knownDevices.activeAlertCount).toBe(4);
    expect(knownDevices.devicesWithAlerts).toBe(3);
  });

  it('limits alerts to the devices passed in for a selected fleet', () => {
    const fleet = scopeAlertsToDevices(alerts, [{ device_uid: 'dev:1' }, { device_uid: 'dev:2' }], false);

    expect(fleet.activeAlertCount).toBe(3);
    expect(fleet.devicesWithAlerts).toBe(2);
    expect(fleet.alerts.map((item) => item.alert_id)).toEqual(['a1', 'a2', 'a3']);
  });

  it('counts both device rows that share the serial songbird-20', () => {
    const songbird20 = [
      { device_uid: 'dev:songbird-20-a', serial_number: 'songbird-20' },
      { device_uid: 'dev:songbird-20-b', serial_number: 'songbird-20' },
    ];
    const rows = [
      alert('s1', 'dev:songbird-20-a'),
      alert('s2', 'dev:songbird-20-b'),
    ];

    const scope = scopeAlertsToDevices(rows, songbird20, false);

    expect(scope.activeAlertCount).toBe(2);
    expect(scope.devicesWithAlerts).toBe(2);
    expect(scope.alerts.map((item) => item.alert_id)).toEqual(['s1', 's2']);
  });

  it('returns 0 alerts and 0 devices for an empty fleet', () => {
    const scope = scopeAlertsToDevices(alerts, [], false);

    expect(scope.activeAlertCount).toBe(0);
    expect(scope.devicesWithAlerts).toBe(0);
    expect(scope.alerts).toEqual([]);
  });
});
