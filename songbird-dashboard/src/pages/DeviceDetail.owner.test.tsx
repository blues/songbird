import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { DeviceDetail } from './DeviceDetail';

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
HTMLElement.prototype.hasPointerCapture ??= () => false;
HTMLElement.prototype.setPointerCapture ??= () => {};
HTMLElement.prototype.releasePointerCapture ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

const { viewerState } = vi.hoisted(() => ({
  viewerState: { isViewerOnly: false, isLoading: false },
}));

vi.mock('@/hooks/useDevices', () => ({
  useDevice: () => ({
    data: {
      serial_number: 'sb-01',
      device_uid: 'dev:1',
      name: 'Lobby Sensor',
      status: 'online',
      mode: 'demo',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      assigned_to: 'pat@example.com',
      assigned_to_name: 'Pat Owner',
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
  useJourneyDetail: () => ({ data: undefined, isLoading: false }),
  useLatestJourney: () => ({ data: undefined }),
  useLocationHistoryFull: () => ({ data: { locations: [] }, isLoading: false }),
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
  useDeviceAlerts: () => ({ data: { alerts: [] }, isLoading: false }),
  useAcknowledgeAlert: () => ({ mutate: vi.fn(), isPending: false }),
  useBulkAcknowledgeAlerts: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('@/hooks/useAuth', () => ({
  useIsAdmin: () => ({ isAdmin: !viewerState.isViewerOnly, isLoading: false }),
  useCanSendCommands: () => ({ canSend: !viewerState.isViewerOnly, isLoading: false }),
  useIsViewerOnly: () => viewerState,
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
  return render(
    <MemoryRouter initialEntries={['/devices/sb-01']}>
      <Routes>
        <Route path="/devices/:serialNumber" element={<DeviceDetail mapboxToken="pk.test" />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('DeviceDetail owner visibility', () => {
  beforeEach(() => {
    viewerState.isViewerOnly = false;
    viewerState.isLoading = false;
  });

  it('shows the assignee in the header and device info for an admin', () => {
    renderDetail();

    expect(screen.getByText('Assigned: Pat Owner')).toBeInTheDocument();
    expect(screen.getByText('(Pat Owner)')).toBeInTheDocument();
  });

  it('does not show the assignee name or email for a viewer', () => {
    viewerState.isViewerOnly = true;
    renderDetail();

    expect(screen.queryByText('Assigned: Pat Owner')).not.toBeInTheDocument();
    expect(screen.queryByText('(Pat Owner)')).not.toBeInTheDocument();
    expect(screen.queryByText('Pat Owner')).not.toBeInTheDocument();
    expect(screen.queryByText('pat@example.com')).not.toBeInTheDocument();
    expect(screen.getByText('Lobby Sensor')).toBeInTheDocument();
    expect(screen.getByText('sb-01')).toBeInTheDocument();
  });
});
