import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { Alert } from '@/types';
import { DeviceDetail } from './DeviceDetail';

// Radix AlertDialog touches these browser APIs, which jsdom does not implement.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
HTMLElement.prototype.hasPointerCapture ??= () => false;
HTMLElement.prototype.setPointerCapture ??= () => {};
HTMLElement.prototype.releasePointerCapture ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

const { mockToast, mockAckMutate, mockBulkMutate, mockUseDeviceAlerts } = vi.hoisted(() => ({
  mockToast: vi.fn(),
  mockAckMutate: vi.fn(),
  mockBulkMutate: vi.fn(),
  mockUseDeviceAlerts: vi.fn(),
}));

const idle = { data: undefined, isLoading: false, isPending: false };

vi.mock('@/hooks/useDevices', () => ({
  useDevice: () => ({
    data: {
      serial_number: 'sb-01',
      device_uid: 'dev:1',
      status: 'online',
      mode: 'demo',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
    isLoading: false,
  }),
}));

vi.mock('@/hooks/useTelemetry', () => ({
  useTelemetry: () => ({ data: { telemetry: [] }, isLoading: false }),
  useLocationHistory: () => ({ data: { locations: [] }, isLoading: false }),
  usePowerHistory: () => ({ data: { power: [] }, isLoading: false }),
  useHealthHistory: () => ({ data: { health: [] }, isLoading: false }),
}));

vi.mock('@/hooks/useJourneys', () => ({
  useJourneys: () => ({ data: { journeys: [] }, isLoading: false }),
  useJourneyDetail: () => idle,
  useLocationHistoryFull: () => ({ data: { locations: [] }, isLoading: false }),
  useLatestJourney: () => ({ data: undefined }),
  useMapMatch: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteJourney: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('@/hooks/useVisitedCities', () => ({
  useVisitedCities: () => ({ data: { cities: [] }, isLoading: false }),
}));

vi.mock('@/hooks/useCommands', () => ({
  useCommands: () => ({ data: { commands: [] } }),
}));

vi.mock('@/hooks/useAlerts', () => ({
  useDeviceAlerts: (...args: unknown[]) => mockUseDeviceAlerts(...args),
  useAcknowledgeAlert: () => ({ mutate: mockAckMutate, isPending: false }),
  useBulkAcknowledgeAlerts: () => ({ mutate: mockBulkMutate, isPending: false }),
}));

vi.mock('@/hooks/useAuth', () => ({
  useIsAdmin: () => ({ isAdmin: false, isLoading: false }),
  useCanSendCommands: () => ({ canSend: true, isLoading: false }),
  useIsViewerOnly: () => ({ isViewerOnly: false, isLoading: false }),
}));

vi.mock('aws-amplify/auth', () => ({
  fetchAuthSession: vi.fn(() => Promise.resolve({})),
}));

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

// Keep the page render off Mapbox and the command panel. The alerts section is what these tests exercise.
vi.mock('@/components/maps/LocationTrail', () => ({ LocationTrail: () => null }));
vi.mock('@/components/maps/VisitedCitiesMap', () => ({ VisitedCitiesMap: () => null }));
vi.mock('@/components/journeys', () => ({
  JourneyMap: () => null,
  JourneySelector: () => null,
  LocationHistoryTable: () => null,
}));
vi.mock('@/components/commands/CommandPanel', () => ({ CommandPanel: () => null }));

function makeAlert(id: string): Alert {
  return {
    alert_id: id,
    device_uid: 'dev:1',
    serial_number: 'sb-01',
    type: 'temp_high',
    message: 'Temperature exceeded the threshold',
    created_at: Date.now(),
    acknowledged: false,
  };
}

function renderDetail(alerts: Alert[]) {
  mockUseDeviceAlerts.mockReturnValue({
    data: { alerts, count: alerts.length, active_count: alerts.length },
    isLoading: false,
  });
  return render(
    <MemoryRouter initialEntries={['/devices/sb-01']}>
      <Routes>
        <Route path="/devices/:serialNumber" element={<DeviceDetail mapboxToken="pk.test" />} />
      </Routes>
    </MemoryRouter>
  );
}

/** Invoke the onError callback the page passes to mutate. */
function failMutation(mock: ReturnType<typeof vi.fn>, message: string) {
  mock.mockImplementation((_vars: unknown, opts?: { onError?: (error: unknown) => void }) => {
    opts?.onError?.(new Error(message));
  });
}

beforeEach(() => {
  mockToast.mockReset();
  mockAckMutate.mockReset();
  mockBulkMutate.mockReset();
  mockUseDeviceAlerts.mockReset();
});

describe('DeviceDetail alert text', () => {
  it('keeps the firmware low-battery charge instruction and shows volts', () => {
    renderDetail([
      {
        ...makeAlert('alert-battery'),
        type: 'low_battery',
        value: 3.2,
        threshold: 3.4,
        message: 'Battery voltage low. Charge now.',
      },
    ]);

    expect(
      screen.getByText('Battery voltage 3.20V below 3.40V threshold. Charge now.'),
    ).toBeInTheDocument();
  });
});

describe('DeviceDetail acknowledge errors', () => {
  it('shows a destructive toast when acknowledging an alert fails', () => {
    failMutation(mockAckMutate, 'network down');
    renderDetail([makeAlert('alert-1')]);

    fireEvent.click(screen.getByRole('button', { name: 'Ack' }));

    expect(mockAckMutate).toHaveBeenCalledWith(
      { alertId: 'alert-1' },
      expect.objectContaining({ onError: expect.any(Function) })
    );
    expect(mockToast).toHaveBeenCalledWith({
      variant: 'destructive',
      title: 'Failed to acknowledge alert',
      description: 'network down',
    });
  });

  it('shows a destructive toast when bulk-acknowledging alerts fails', () => {
    failMutation(mockBulkMutate, 'bulk failed');
    renderDetail([makeAlert('alert-1'), makeAlert('alert-2')]);

    fireEvent.click(screen.getByRole('button', { name: 'Ack All' }));
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge All' }));

    expect(mockBulkMutate).toHaveBeenCalledWith(
      { alertIds: ['alert-1', 'alert-2'] },
      expect.objectContaining({ onError: expect.any(Function) })
    );
    // Both paths share ackErrorToast, so the bulk failure uses the singular title.
    expect(mockToast).toHaveBeenCalledWith({
      variant: 'destructive',
      title: 'Failed to acknowledge alert',
      description: 'bulk failed',
    });
  });
});
