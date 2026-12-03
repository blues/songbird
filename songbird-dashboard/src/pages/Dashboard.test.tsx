import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Alert, Device } from '@/types';
import { Dashboard } from './Dashboard';

const { mockUseDevices, mockUseActiveAlerts, mockUseActivity } = vi.hoisted(() => ({
  mockUseDevices: vi.fn(),
  mockUseActiveAlerts: vi.fn(),
  mockUseActivity: vi.fn(),
}));

vi.mock('@/hooks/useDevices', () => ({
  useDevices: (fleetUid?: string) => mockUseDevices(fleetUid),
}));

vi.mock('@/hooks/useAlerts', () => ({
  useActiveAlerts: () => mockUseActiveAlerts(),
}));

vi.mock('@/hooks/useActivity', () => ({
  useActivity: () => mockUseActivity(),
}));

vi.mock('@/components/maps/FleetMap', () => ({
  FleetMap: () => <div data-testid="fleet-map" />,
}));

vi.mock('@/components/devices/DeviceList', () => ({
  DeviceList: () => <div data-testid="device-list" />,
}));

const ORPHAN_UID = 'dev:868531061598350';

function device(device_uid: string, fleet_uid: string): Device {
  return {
    device_uid,
    serial_number: device_uid,
    fleet_uid,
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

const fleetA = [device('dev:1', 'fleet-a'), device('dev:2', 'fleet-a')];
const fleetB = [device('dev:3', 'fleet-b')];
const allDevices = [...fleetA, ...fleetB];

/** Five records across three devices, plus one uid that is not a device. */
const alerts = [
  alert('a1', 'dev:1'),
  alert('a2', 'dev:1'),
  alert('a3', 'dev:2'),
  alert('a4', 'dev:3'),
  alert('a5', ORPHAN_UID),
];

function devicesForFleet(fleetUid?: string): Device[] {
  if (!fleetUid || fleetUid === 'all') return allDevices;
  if (fleetUid === 'fleet-a') return fleetA;
  if (fleetUid === 'fleet-b') return fleetB;
  return [];
}

function statValue(label: string): string {
  const labelNode = screen.getByText(label);
  const value = labelNode.previousElementSibling?.textContent;
  if (value == null) throw new Error(`No value rendered for ${label}`);
  return value;
}

function renderDashboard(selectedFleet: string) {
  return render(
    <MemoryRouter>
      <Dashboard mapboxToken="token" selectedFleet={selectedFleet} />
    </MemoryRouter>
  );
}

beforeEach(() => {
  mockUseDevices.mockReset();
  mockUseActiveAlerts.mockReset();
  mockUseActivity.mockReset();
  mockUseActivity.mockReturnValue({ data: { activities: [] }, isLoading: false });
  mockUseDevices.mockImplementation((fleetUid?: string) => ({
    data: { devices: devicesForFleet(fleetUid), total: devicesForFleet(fleetUid).length },
    isLoading: false,
  }));
  mockUseActiveAlerts.mockReturnValue({
    data: { alerts, count: alerts.length, active_count: alerts.length },
    isLoading: false,
  });
});

describe('Dashboard Active Alerts fleet scope', () => {
  it('counts every alert, including one with no device, for All fleets', () => {
    renderDashboard('all');

    expect(mockUseDevices).toHaveBeenCalledWith(undefined);
    expect(statValue('Total Devices')).toBe('3');
    expect(statValue('Active Alerts')).toBe('5');
  });

  it('updates Active Alerts when the fleet selection changes', () => {
    const view = renderDashboard('all');
    expect(statValue('Active Alerts')).toBe('5');

    view.rerender(
      <MemoryRouter>
        <Dashboard mapboxToken="token" selectedFleet="fleet-a" />
      </MemoryRouter>
    );

    expect(mockUseDevices).toHaveBeenCalledWith('fleet-a');
    expect(statValue('Total Devices')).toBe('2');
    // dev:1 has two alerts and dev:2 has one. The orphan and fleet-b stay out.
    expect(statValue('Active Alerts')).toBe('3');

    view.rerender(
      <MemoryRouter>
        <Dashboard mapboxToken="token" selectedFleet="fleet-b" />
      </MemoryRouter>
    );

    expect(statValue('Total Devices')).toBe('1');
    expect(statValue('Active Alerts')).toBe('1');
  });

  it('shows 0 Active Alerts for an empty fleet', () => {
    renderDashboard('fleet-empty');

    expect(mockUseDevices).toHaveBeenCalledWith('fleet-empty');
    expect(statValue('Total Devices')).toBe('0');
    expect(statValue('Active Alerts')).toBe('0');
  });

  it('counts both songbird-20 device_uids in the selected fleet', () => {
    const songbird20 = [
      device('dev:songbird-20-a', 'fleet-a'),
      device('dev:songbird-20-b', 'fleet-a'),
    ];
    songbird20[0].serial_number = 'songbird-20';
    songbird20[1].serial_number = 'songbird-20';
    mockUseDevices.mockImplementation((fleetUid?: string) => ({
      data: {
        devices: fleetUid === 'fleet-a' ? songbird20 : [],
        total: fleetUid === 'fleet-a' ? songbird20.length : 0,
      },
      isLoading: false,
    }));
    mockUseActiveAlerts.mockReturnValue({
      data: {
        alerts: [alert('s1', 'dev:songbird-20-a'), alert('s2', 'dev:songbird-20-b')],
        count: 2,
        active_count: 2,
      },
      isLoading: false,
    });

    renderDashboard('fleet-a');

    expect(statValue('Total Devices')).toBe('2');
    expect(statValue('Active Alerts')).toBe('2');
  });

  it('does not flash 0 Active Alerts while alerts are still loading', () => {
    mockUseActiveAlerts.mockReturnValue({
      data: undefined,
      isLoading: true,
      isPending: true,
    });

    renderDashboard('all');

    const value = screen.getByText('Active Alerts').previousElementSibling;
    expect(value).toHaveAttribute('data-pending', 'true');
    expect(value).not.toHaveTextContent('0');
  });

  it('does not flash 0 Active Alerts while the selected fleet devices are loading', () => {
    mockUseDevices.mockImplementation(() => ({
      data: undefined,
      isLoading: true,
      isPending: true,
    }));

    renderDashboard('fleet-a');

    const value = screen.getByText('Active Alerts').previousElementSibling;
    expect(value).toHaveAttribute('data-pending', 'true');
    expect(value).not.toHaveTextContent('0');
  });

  it('renders recent activity through ActivityFeedItem', () => {
    mockUseActivity.mockReturnValue({
      isLoading: false,
      data: {
        activities: [
          {
            id: 'health-1',
            type: 'health',
            device_uid: 'dev:1',
            device_name: 'Songbird 01',
            message:
              "Firmware update: {'org':'Blues Inc.', 'product':'Songbird', 'version':'1.2.3', 'built':'Jan 1 2026'}",
            timestamp: '2026-12-01T15:00:00.000Z',
          },
        ],
      },
    });

    const { container } = renderDashboard('all');

    expect(screen.getByText('Firmware 1.2.3')).toBeInTheDocument();
    expect(container.textContent).not.toContain('{');
    expect(screen.getByText('Songbird 01')).toBeInTheDocument();
  });

  it('shows All fleets Active Alerts without waiting for the device list', () => {
    mockUseDevices.mockImplementation(() => ({
      data: undefined,
      isLoading: true,
      isPending: true,
    }));

    renderDashboard('all');

    expect(statValue('Active Alerts')).toBe('5');
  });
});
