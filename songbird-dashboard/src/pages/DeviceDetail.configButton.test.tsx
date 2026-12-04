import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { DeviceDetail } from './DeviceDetail';

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLElement.prototype.hasPointerCapture ??= () => false;
  HTMLElement.prototype.setPointerCapture ??= () => {};
  HTMLElement.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

const mockUseDeviceConfig = vi.fn();
const mockUpdateMutate = vi.fn();
const mockUseDevice = vi.fn();

const deviceRecord = {
  serial_number: 'sb-01',
  device_uid: 'dev:1',
  name: 'Kit One',
  status: 'online',
  mode: 'demo',
  assigned_to: 'owner@example.com',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

vi.mock('@/hooks/useDevices', () => ({
  useDevice: () => mockUseDevice(),
}));

vi.mock('@/hooks/useTelemetry', () => ({
  useTelemetry: () => ({ data: { telemetry: [] }, isLoading: false }),
  useLocationHistory: () => ({ data: { locations: [] }, isLoading: false }),
  usePowerHistory: () => ({ data: { power: [] }, isLoading: false }),
  useHealthHistory: () => ({ data: { health: [] }, isLoading: false }),
}));

vi.mock('@/hooks/useJourneys', () => ({
  useJourneys: () => ({ data: { journeys: [] }, isLoading: false }),
  useJourneyDetail: () => ({ data: undefined, isLoading: false, isPending: false }),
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
  useDeviceAlerts: () => ({ data: { alerts: [], count: 0, active_count: 0 }, isLoading: false }),
  useAcknowledgeAlert: () => ({ mutate: vi.fn(), isPending: false }),
  useBulkAcknowledgeAlerts: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock(import('@/hooks/useAuth'), async (importOriginal) => ({
  ...(await importOriginal()),
  useIsAdmin: () => ({ isAdmin: true, isLoading: false }),
  useCanSendCommands: () => ({ canSend: true, isLoading: false }),
}));

vi.mock('@/hooks/useConfig', () => ({
  useDeviceConfig: (...args: unknown[]) => mockUseDeviceConfig(...args),
  useUpdateDeviceConfig: () => ({ mutate: mockUpdateMutate, isPending: false }),
  useSetDeviceWifi: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
}));

vi.mock('@/hooks/useUserProfile', () => ({
  useUserProfile: () => ({ data: { email: 'owner@example.com' }, isLoading: false }),
}));

vi.mock('aws-amplify/auth', () => ({
  fetchAuthSession: vi.fn(() => Promise.resolve({})),
}));

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock('@/components/maps/LocationTrail', () => ({ LocationTrail: () => null }));
vi.mock('@/components/maps/VisitedCitiesMap', () => ({ VisitedCitiesMap: () => null }));
vi.mock('@/components/journeys', () => ({
  JourneyMap: () => null,
  JourneySelector: () => null,
  LocationHistoryTable: () => null,
}));
vi.mock('@/components/commands/CommandPanel', () => ({ CommandPanel: () => null }));

function renderDetail() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/devices/sb-01']}>
        <Routes>
          <Route path="/devices/:serialNumber" element={<DeviceDetail mapboxToken="pk.test" notehubProjectUID="app:test" />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe('DeviceDetail Config button', () => {
  beforeEach(() => {
    mockUpdateMutate.mockReset();
    mockUseDeviceConfig.mockReset();
    mockUseDevice.mockReset();
    mockUseDevice.mockReturnValue({
      data: deviceRecord,
      isLoading: false,
    });
    mockUseDeviceConfig.mockReturnValue({
      data: {
        config: {
          mode: 'demo',
          gps_interval_min: 5,
          sync_interval_min: 15,
          motion_sensitivity: 'medium',
        },
      },
      isLoading: false,
    });
  });

  function openConfig() {
    renderDetail();
    fireEvent.click(screen.getByRole('button', { name: 'Config' }));
    return screen.getByRole('dialog', { name: /device configuration/i });
  }

  function selectMotion(level: string) {
    fireEvent.click(screen.getAllByRole('combobox')[1]);
    fireEvent.click(screen.getByRole('option', { name: level }));
  }

  it('keeps the legacy interval preset when the device has no host firmware', () => {
    const dialog = openConfig();
    expect(within(dialog).getByText('Custom intervals need firmware 1.7.18 or newer.')).toBeInTheDocument();
    expect(within(dialog).queryByRole('slider', { name: 'GPS Interval' })).not.toBeInTheDocument();
  });

  it('shows interval sliders when the device firmware_version is 1.7.18 or newer', () => {
    mockUseDevice.mockReturnValue({
      data: { ...deviceRecord, mode: 'transit', firmware_version: '1.7.18-reva' },
      isLoading: false,
    });
    mockUseDeviceConfig.mockReturnValue({
      data: {
        config: {
          mode: 'transit',
          gps_interval_min: 5,
          sync_interval_min: 15,
          motion_sensitivity: 'medium',
        },
      },
      isLoading: false,
    });

    const dialog = openConfig();
    expect(within(dialog).queryByText('Custom intervals need firmware 1.7.18 or newer.')).not.toBeInTheDocument();
    const gps = within(dialog).getByRole('slider', { name: 'GPS Interval' });
    expect(gps).toHaveAttribute('aria-valuenow', '5');
    expect(gps).not.toHaveAttribute('data-disabled');
    expect(within(dialog).getByRole('slider', { name: 'Sync Interval' })).not.toHaveAttribute('data-disabled');
  });

  it('opens this device\'s configuration panel', () => {
    renderDetail();

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('Device Configuration')).not.toBeInTheDocument();
    expect(mockUseDeviceConfig).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Config' }));

    const dialog = screen.getByRole('dialog', { name: /device configuration/i });
    expect(dialog).toBeInTheDocument();
    expect(screen.getAllByText('Device Configuration')).toHaveLength(1);
    expect(mockUseDeviceConfig).toHaveBeenCalledWith('sb-01');
    expect(new Set(mockUseDeviceConfig.mock.calls.map((call) => call[0]))).toEqual(new Set(['sb-01']));
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('Device Configuration')).not.toBeInTheDocument();
  });

  it('renders one configuration heading and one close button', () => {
    const dialog = openConfig();

    expect(within(dialog).getAllByRole('heading', { name: /device configuration/i })).toHaveLength(1);
    expect(within(dialog).getAllByRole('button', { name: /^close$/i })).toHaveLength(1);
    expect(within(dialog).queryByRole('button', { name: '✕' })).not.toBeInTheDocument();
    expect(dialog).toHaveAccessibleDescription(/configuration for kit one/i);
  });

  it('closes the dialog when Apply Changes succeeds', () => {
    mockUpdateMutate.mockImplementation((_vars, options: { onSuccess?: () => void }) => {
      options.onSuccess?.();
    });
    openConfig();
    selectMotion('High');
    fireEvent.click(screen.getByRole('button', { name: /apply changes/i }));

    expect(mockUpdateMutate).toHaveBeenCalledTimes(1);
    const sent = mockUpdateMutate.mock.calls[0][0].config;
    expect(sent).toMatchObject({
      mode: 'demo',
      motion_sensitivity: 'high',
    });
    expect(sent).not.toHaveProperty('gps_interval_min');
    expect(sent).not.toHaveProperty('sync_interval_min');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps the dialog open and shows the error when Apply Changes fails', () => {
    mockUpdateMutate.mockImplementation((_vars, options: { onError?: (error: Error) => void }) => {
      options.onError?.(new Error('Notehub rejected the update'));
    });
    openConfig();
    selectMotion('High');
    fireEvent.click(screen.getByRole('button', { name: /apply changes/i }));

    const dialog = screen.getByRole('dialog', { name: /device configuration/i });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Notehub rejected the update');
  });
});
