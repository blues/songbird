import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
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

function tableBodyRows() {
  return within(screen.getByRole('table')).getAllByRole('row').slice(1);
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

describe('Devices last activity sort', () => {
  it('lists the newer device first by default and the older device first when reversed', () => {
    const older = device('dev:older');
    const newer = device('dev:newer');
    older.name = 'Older Device';
    newer.name = 'Newer Device';
    older.last_seen = '2024-01-01T00:00:00Z';
    newer.last_seen = '2024-06-01T00:00:00Z';

    renderDevices([older, newer], []);

    const rows = tableBodyRows();
    expect(rows[0]).toHaveTextContent('Newer Device');
    expect(rows[1]).toHaveTextContent('Older Device');

    fireEvent.click(screen.getByRole('columnheader', { name: 'Last Seen' }));

    const reversed = tableBodyRows();
    expect(reversed[0]).toHaveTextContent('Older Device');
    expect(reversed[1]).toHaveTextContent('Newer Device');
  });

  it('treats a missing last_seen as the oldest activity', () => {
    const older = device('dev:older');
    const newer = device('dev:newer');
    const never = device('dev:never');
    older.name = 'Older Device';
    newer.name = 'Newer Device';
    never.name = 'Never Seen';
    older.last_seen = '2024-01-01T00:00:00Z';
    newer.last_seen = '2024-06-01T00:00:00Z';
    Object.assign(never, { last_seen: null });

    renderDevices([never, older, newer], []);

    expect(tableBodyRows().map((row) => row.textContent)).toEqual([
      expect.stringContaining('Newer Device'),
      expect.stringContaining('Older Device'),
      expect.stringContaining('Never Seen'),
    ]);

    fireEvent.click(screen.getByRole('columnheader', { name: 'Last Seen' }));

    expect(tableBodyRows().map((row) => row.textContent)).toEqual([
      expect.stringContaining('Never Seen'),
      expect.stringContaining('Older Device'),
      expect.stringContaining('Newer Device'),
    ]);
  });

  it('sorts an unparseable last_seen with the oldest activity', () => {
    const older = device('dev:older');
    const newer = device('dev:newer');
    const invalid = device('dev:invalid');
    older.name = 'Older';
    newer.name = 'Newer';
    invalid.name = 'Invalid';
    older.last_seen = '2024-01-01T00:00:00Z';
    newer.last_seen = '2024-06-01T00:00:00Z';
    invalid.last_seen = 'not-a-date';

    renderDevices([invalid, older, newer], []);

    const rows = tableBodyRows();
    expect(rows[0]).toHaveTextContent('Newer');
    expect(rows[1]).toHaveTextContent('Older');
    expect(rows[2]).toHaveTextContent('Invalid');

    fireEvent.click(screen.getByRole('columnheader', { name: 'Last Seen' }));

    const reversed = tableBodyRows();
    expect(reversed[0]).toHaveTextContent('Invalid');
    expect(reversed[1]).toHaveTextContent('Older');
    expect(reversed[2]).toHaveTextContent('Newer');
  });
});
