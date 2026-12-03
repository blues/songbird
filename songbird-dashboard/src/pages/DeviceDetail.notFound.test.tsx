import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { shouldRetryQuery } from '@/lib/queryRetry';
import { DeviceDetail } from './DeviceDetail';

vi.mock('@/hooks/useAuth', () => ({
  useIsAdmin: () => ({ isAdmin: false, isLoading: false }),
  useCanSendCommands: () => ({ canSend: true, isLoading: false }),
}));

vi.mock('aws-amplify/auth', () => ({
  fetchAuthSession: vi.fn(async () => ({ tokens: undefined })),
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
vi.mock('@/components/charts/TelemetryChart', () => ({ TelemetryChart: () => null }));
vi.mock('@/components/charts/PowerChart', () => ({ PowerChart: () => null }));
vi.mock('@/components/charts/GaugeCard', () => ({ GaugeCard: () => null }));
vi.mock('@/components/commands/CommandPanel', () => ({ CommandPanel: () => null }));
vi.mock('@/components/config/ConfigPanel', () => ({ ConfigPanel: () => null }));

function renderMissingDevice() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: shouldRetryQuery,
        retryDelay: 0,
        refetchOnWindowFocus: false,
      },
    },
  });

  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/devices/nonexistent-99']}>
        <Routes>
          <Route path="/devices" element={<div>Devices list</div>} />
          <Route
            path="/devices/:serialNumber"
            element={<DeviceDetail mapboxToken="pk.test" notehubProjectUID="app:test" />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('DeviceDetail missing device', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      ok: false,
      status: 404,
      json: () => Promise.resolve({ error: 'Device not found' }),
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  it('renders not-found and does not retry a 404', async () => {
    renderMissingDevice();

    expect(await screen.findByRole('heading', { name: 'Device not found' })).toBeInTheDocument();
    expect(screen.getByText(/nonexistent-99/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to devices' })).toHaveAttribute('href', '/devices');
    expect(screen.queryByText('Loading device...')).not.toBeInTheDocument();

    // One request for the device itself. Dependent queries stay disabled, and
    // the 404 is not retried (a retry loop would be 4 calls).
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/v1/devices/nonexistent-99');
  });
});
