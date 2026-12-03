import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { shouldRetryQuery } from '@/lib/queryRetry';
import { DeviceDetail } from './DeviceDetail';

vi.mock('@/hooks/useAuth', () => ({
  useIsAdmin: () => ({ isAdmin: false, isLoading: false }),
  useCanSendCommands: () => ({ canSend: true, isLoading: false }),
  useIsViewerOnly: () => ({ isViewerOnly: false, isLoading: false }),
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

function renderDevice(serial: string, retry: typeof shouldRetryQuery | false = shouldRetryQuery) {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry,
        retryDelay: 0,
        refetchOnWindowFocus: false,
      },
    },
  });

  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/devices/${serial}`]}>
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

const liveDevice = {
  serial_number: 'sb-live',
  device_uid: 'dev:live',
  name: 'Live Kit',
  status: 'online',
  mode: 'demo',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

function deviceUrl(url: unknown): boolean {
  const path = String(url);
  return path.includes('/v1/devices/sb-live') && !path.includes('/v1/devices/sb-live/');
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
    renderDevice('nonexistent-99');

    expect(await screen.findByRole('heading', { name: 'Device not found' })).toBeInTheDocument();
    expect(screen.getByText(/nonexistent-99/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to devices' })).toHaveAttribute('href', '/devices');
    expect(screen.queryByText('Loading device...')).not.toBeInTheDocument();

    // One request for the device itself. Dependent queries stay disabled, and
    // the 404 is not retried (a retry loop would be 4 calls).
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/v1/devices/nonexistent-99');
  });

  it('keeps a loaded device on screen and polls again after a network blip', async () => {
    vi.useFakeTimers();
    try {
      let deviceCalls = 0;
      fetchMock.mockImplementation(async (url: unknown) => {
        if (!deviceUrl(url)) {
          return { ok: true, status: 200, json: async () => ({}) };
        }
        deviceCalls += 1;
        if (deviceCalls === 2) {
          throw new TypeError('Failed to fetch');
        }
        return { ok: true, status: 200, json: async () => liveDevice };
      });

      // retry: false settles the blip immediately so the assertion is about the
      // interval, not the shared retry budget.
      renderDevice('sb-live', false);

      const advance = async (ms: number) => {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
      };

      await advance(0);
      expect(screen.getByText('Live Kit')).toBeInTheDocument();

      await advance(30_000);

      expect(deviceCalls).toBeGreaterThanOrEqual(2);
      expect(screen.getByText('Live Kit')).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: "Couldn't load device" })).not.toBeInTheDocument();

      await advance(30_000);

      expect(deviceCalls).toBeGreaterThanOrEqual(3);
      expect(screen.getByText('Live Kit')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
