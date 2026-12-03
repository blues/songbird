import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Alert, Device } from '@/types';
import { Devices } from './Devices';

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
HTMLElement.prototype.hasPointerCapture ??= () => false;
HTMLElement.prototype.setPointerCapture ??= () => {};
HTMLElement.prototype.releasePointerCapture ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

const { mockUseDevices, mockUseActiveAlerts } = vi.hoisted(() => ({
  mockUseDevices: vi.fn(),
  mockUseActiveAlerts: vi.fn(),
}));

vi.mock('@/hooks/useDevices', () => ({
  useDevices: () => mockUseDevices(),
  useMergeDevices: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('@/hooks/useAlerts', () => ({
  useActiveAlerts: () => mockUseActiveAlerts(),
}));

vi.mock('@/hooks/useSettings', () => ({
  useNotehubFleets: () => ({ data: [], isLoading: false }),
}));

vi.mock('@/hooks/useAuth', () => ({
  useIsAdmin: () => ({ isAdmin: false, isLoading: false }),
  useIsViewerOnly: () => ({ isViewerOnly: false, isLoading: false }),
}));

vi.mock('@/components/devices/MergeDevicesDialog', () => ({
  MergeDevicesDialog: () => null,
}));

const ORPHAN_UID = 'dev:868531061598350';

function device(device_uid: string): Device {
  return {
    device_uid,
    serial_number: device_uid,
    name: device_uid,
    status: 'online',
    mode: 'demo',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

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

function renderDevices(devices: Device[], alerts: Alert[]) {
  mockUseDevices.mockReturnValue({
    data: { devices, total: devices.length },
    isLoading: false,
  });
  mockUseActiveAlerts.mockReturnValue({
    data: { alerts, count: alerts.length, active_count: alerts.length },
    isLoading: false,
  });
  return render(
    <MemoryRouter>
      <Devices />
    </MemoryRouter>
  );
}

beforeEach(() => {
  mockUseDevices.mockReset();
  mockUseActiveAlerts.mockReset();
});

describe('Devices alert summary', () => {
  it('labels the distinct device count, not the alert-record count', () => {
    renderDevices(
      [device('dev:1'), device('dev:2'), device('dev:3')],
      [
        alert('a1', 'dev:1'),
        alert('a2', 'dev:1'),
        alert('a3', 'dev:2'),
        alert('a4', 'dev:3'),
        alert('a5', ORPHAN_UID),
      ]
    );

    expect(screen.getByText('3 devices with alerts')).toBeInTheDocument();
    expect(screen.queryByText('5 with alerts')).not.toBeInTheDocument();
    expect(screen.queryByText('4 with alerts')).not.toBeInTheDocument();
  });

  it('uses the singular when one device has alerts', () => {
    renderDevices(
      [device('dev:1'), device('dev:2')],
      [alert('a1', 'dev:1')]
    );

    expect(screen.getByText('1 device with alerts')).toBeInTheDocument();
  });

  it('counts each listed row when two devices share the serial songbird-20', () => {
    const older = device('dev:songbird-20-a');
    const newer = device('dev:songbird-20-b');
    older.serial_number = 'songbird-20';
    newer.serial_number = 'songbird-20';

    renderDevices(
      [older, newer],
      [alert('s1', 'dev:songbird-20-a'), alert('s2', 'dev:songbird-20-b')]
    );

    expect(screen.getByText('2 devices with alerts')).toBeInTheDocument();
  });

  it('omits the phrase when no listed device has an alert', () => {
    renderDevices([device('dev:1')], [alert('a1', ORPHAN_UID)]);

    expect(screen.queryByText(/with alerts/)).not.toBeInTheDocument();
  });
});
