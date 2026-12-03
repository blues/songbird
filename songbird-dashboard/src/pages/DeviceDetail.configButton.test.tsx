import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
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

vi.mock('@/hooks/useDevices', () => ({
  useDevice: () => ({
    data: {
      serial_number: 'sb-01',
      device_uid: 'dev:1',
      name: 'Kit One',
      status: 'online',
      mode: 'demo',
      assigned_to: 'owner@example.com',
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
  useUpdateDeviceConfig: () => ({ mutate: vi.fn(), isPending: false }),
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
    mockUseDeviceConfig.mockReset();
    mockUseDeviceConfig.mockReturnValue({
      data: { config: { mode: 'demo' } },
      isLoading: false,
    });
  });

  it('opens this device\'s configuration panel', () => {
    renderDetail();

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('Device Configuration')).not.toBeInTheDocument();
    expect(mockUseDeviceConfig).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Config' }));

    const dialog = screen.getByRole('dialog', { name: 'Device configuration' });
    expect(dialog).toBeInTheDocument();
    expect(screen.getAllByText('Device Configuration')).toHaveLength(1);
    expect(mockUseDeviceConfig).toHaveBeenCalledWith('sb-01');
    expect(new Set(mockUseDeviceConfig.mock.calls.map((call) => call[0]))).toEqual(new Set(['sb-01']));
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('Device Configuration')).not.toBeInTheDocument();
  });
});
