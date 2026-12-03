import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Device } from '@/types';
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

const { viewerState } = vi.hoisted(() => ({
  viewerState: { isViewerOnly: false, isLoading: false },
}));

vi.mock('@/hooks/useDevices', () => ({
  useDevices: () => ({
    data: {
      devices: [
        {
          device_uid: 'dev:alpha',
          serial_number: 'sb-alpha',
          name: 'Alpha',
          status: 'online',
          mode: 'demo',
          assigned_to: 'pat@example.com',
          assigned_to_name: 'Pat Owner',
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
        {
          device_uid: 'dev:beta',
          serial_number: 'sb-beta',
          name: 'Beta',
          status: 'online',
          mode: 'storage',
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ] satisfies Device[],
      total: 2,
    },
    isLoading: false,
  }),
  useMergeDevices: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('@/hooks/useAlerts', () => ({
  useActiveAlerts: () => ({
    data: { alerts: [], count: 0, active_count: 0 },
    isLoading: false,
  }),
}));

vi.mock('@/hooks/useSettings', () => ({
  useNotehubFleets: () => ({ data: [], isLoading: false }),
}));

vi.mock('@/hooks/useAuth', () => ({
  useIsAdmin: () => ({ isAdmin: !viewerState.isViewerOnly, isLoading: false }),
  useIsViewerOnly: () => viewerState,
}));

vi.mock('@/components/devices/MergeDevicesDialog', () => ({
  MergeDevicesDialog: () => null,
}));

function renderDevices() {
  return render(
    <MemoryRouter>
      <Devices />
    </MemoryRouter>
  );
}

describe('Devices owner visibility', () => {
  beforeEach(() => {
    viewerState.isViewerOnly = false;
    viewerState.isLoading = false;
  });

  it('shows the owner column and assignee for an admin', () => {
    renderDevices();

    expect(screen.getByRole('columnheader', { name: 'Owner' })).toBeInTheDocument();
    expect(screen.getAllByText('Pat Owner').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Unassigned').length).toBeGreaterThan(0);

    fireEvent.change(screen.getByPlaceholderText('Search devices...'), {
      target: { value: 'pat@example.com' },
    });

    expect(screen.getAllByText('Alpha').length).toBeGreaterThan(0);
    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
  });

  it('hides owner identity, the owner column, and owner search for a viewer', () => {
    viewerState.isViewerOnly = true;
    renderDevices();

    expect(screen.queryByRole('columnheader', { name: 'Owner' })).not.toBeInTheDocument();
    expect(screen.queryByText('Pat Owner')).not.toBeInTheDocument();
    expect(screen.queryByText('pat@example.com')).not.toBeInTheDocument();
    expect(screen.queryByText('Unassigned')).not.toBeInTheDocument();
    expect(screen.queryByText('Assigned:')).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('Search devices...'), {
      target: { value: 'Pat Owner' },
    });

    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
    expect(screen.getAllByText('No devices match your filters').length).toBeGreaterThan(0);
  });
});
