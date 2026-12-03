import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { Layout } from '@/components/layout/Layout';
import { AppRoutes, DashboardRoutes } from '@/routes';

vi.mock('aws-amplify/auth', () => ({
  fetchAuthSession: vi.fn(async () => ({ tokens: undefined })),
  fetchUserAttributes: vi.fn(async () => ({})),
}));

vi.mock('mapbox-gl', () => ({ default: {} }));
vi.mock('react-map-gl', () => ({
  default: () => null,
  Marker: () => null,
  Popup: () => null,
  Source: () => null,
  Layer: () => null,
  NavigationControl: () => null,
}));

vi.mock('@/hooks/useFeatureFlags', () => ({
  useFeatureFlags: () => ({ analytics: false }),
}));

vi.mock('@/hooks/useMyDevice', () => ({
  useMyDevice: () => ({ serialNumber: null, isLoading: false }),
}));

vi.mock('@/hooks/useUserProfile', () => ({
  useUserProfile: () => ({ data: null, isLoading: false }),
  useUpdateDisplayName: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdatePreferences: () => ({ mutate: vi.fn(), isPending: false }),
}));

function renderDashboard(path: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes
          mapboxToken="pk.test"
          shell={
            <DashboardRoutes
              mapboxToken="pk.test"
              notehubProjectUID="app:test"
              selectedFleet="all"
              layout={<Layout />}
            />
          }
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('unknown routes', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ devices: [], count: 0, alerts: [], fleets: [] }),
    })));
  });

  it('renders the 404 page inside the app layout', () => {
    renderDashboard('/bogus');

    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to dashboard' })).toHaveAttribute('href', '/');
    expect(screen.getAllByRole('link', { name: 'Devices' }).length).toBeGreaterThan(0);
    expect(screen.getByText('Songbird')).toBeInTheDocument();
  });

  it('still renders a known route', async () => {
    renderDashboard('/devices');

    expect(await screen.findByRole('heading', { name: 'Devices' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Page not found' })).not.toBeInTheDocument();
  });

  it('renders a public 404 for unknown /public paths', () => {
    render(
      <MemoryRouter initialEntries={['/public/not-a-page']}>
        <AppRoutes
          mapboxToken="pk.test"
          shell={<div>Authenticated shell</div>}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to dashboard' })).toHaveAttribute('href', '/');
    expect(screen.queryByText('Authenticated shell')).not.toBeInTheDocument();
  });

  it('renders a public 404 for /public with no page after it', () => {
    render(
      <MemoryRouter initialEntries={['/public']}>
        <AppRoutes
          mapboxToken="pk.test"
          shell={<div>Authenticated shell</div>}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.queryByText('Authenticated shell')).not.toBeInTheDocument();
  });
});
