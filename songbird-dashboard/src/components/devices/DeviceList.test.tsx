import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { DeviceList } from './DeviceList';
import type { Device } from '@/types';

const { viewerState } = vi.hoisted(() => ({
  viewerState: { isViewerOnly: false, isLoading: false },
}));

vi.mock('@/hooks/useAuth', () => ({
  useIsViewerOnly: () => viewerState,
}));

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
HTMLElement.prototype.hasPointerCapture ??= () => false;
HTMLElement.prototype.setPointerCapture ??= () => {};
HTMLElement.prototype.releasePointerCapture ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

vi.mock('./DeviceCard', () => ({
  DeviceCard: ({ device, alertCount }: any) => (
    <div data-testid={`device-${device.device_uid}`}>
      {device.name || device.serial_number} alerts:{alertCount}
    </div>
  ),
}));

function makeDevice(overrides: Partial<Device> = {}): Device {
  return {
    device_uid: 'dev:001',
    serial_number: 'songbird01',
    status: 'online',
    mode: 'demo',
    ...overrides,
  } as Device;
}

describe('DeviceList', () => {
  beforeEach(() => {
    viewerState.isViewerOnly = false;
    viewerState.isLoading = false;
  });

  it('renders loading skeletons when loading=true', () => {
    const { container } = render(
      <DeviceList devices={[]} loading={true} />
    );
    const skeletons = container.querySelectorAll('.animate-pulse');
    expect(skeletons.length).toBe(6);
  });

  it('shows "No devices found" when devices array is empty', () => {
    render(<DeviceList devices={[]} />);
    expect(screen.getByText('No devices found')).toBeInTheDocument();
  });

  it('renders DeviceCard for each device', () => {
    const devices = [
      makeDevice({ device_uid: 'dev:001', name: 'Alpha' }),
      makeDevice({ device_uid: 'dev:002', name: 'Beta' }),
      makeDevice({ device_uid: 'dev:003', name: 'Gamma' }),
    ];

    render(<DeviceList devices={devices} />);

    expect(screen.getByTestId('device-dev:001')).toBeInTheDocument();
    expect(screen.getByTestId('device-dev:002')).toBeInTheDocument();
    expect(screen.getByTestId('device-dev:003')).toBeInTheDocument();
  });

  it('passes alertCount to DeviceCard from alertsByDevice map', () => {
    const devices = [
      makeDevice({ device_uid: 'dev:001', name: 'Alpha' }),
      makeDevice({ device_uid: 'dev:002', name: 'Beta' }),
    ];
    const alertsByDevice = { 'dev:001': 5, 'dev:002': 0 };

    render(<DeviceList devices={devices} alertsByDevice={alertsByDevice} />);

    expect(screen.getByTestId('device-dev:001')).toHaveTextContent('alerts:5');
    expect(screen.getByTestId('device-dev:002')).toHaveTextContent('alerts:0');
  });

  it('default sort is by last_seen descending', () => {
    const devices = [
      makeDevice({ device_uid: 'dev:001', name: 'Oldest', last_seen: '2024-01-01T00:00:00Z' }),
      makeDevice({ device_uid: 'dev:002', name: 'Newest', last_seen: '2024-06-01T00:00:00Z' }),
      makeDevice({ device_uid: 'dev:003', name: 'Middle', last_seen: '2024-03-01T00:00:00Z' }),
    ];

    render(<DeviceList devices={devices} />);

    const cards = screen.getAllByTestId(/^device-/);
    expect(cards[0]).toHaveTextContent('Newest');
    expect(cards[1]).toHaveTextContent('Middle');
    expect(cards[2]).toHaveTextContent('Oldest');
  });

  it('sorts an unparseable last_seen with the oldest activity', () => {
    const devices = [
      makeDevice({ device_uid: 'dev:invalid', name: 'Invalid', last_seen: 'not-a-date' }),
      makeDevice({ device_uid: 'dev:older', name: 'Older', last_seen: '2024-01-01T00:00:00Z' }),
      makeDevice({ device_uid: 'dev:newer', name: 'Newer', last_seen: '2024-06-01T00:00:00Z' }),
    ];

    render(<DeviceList devices={devices} />);

    const names = () => screen.getAllByTestId(/^device-/).map((card) => card.textContent);
    expect(names()).toEqual([
      expect.stringContaining('Newer'),
      expect.stringContaining('Older'),
      expect.stringContaining('Invalid'),
    ]);

    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: 'Last Activity (oldest)' }));

    expect(names()).toEqual([
      expect.stringContaining('Invalid'),
      expect.stringContaining('Older'),
      expect.stringContaining('Newer'),
    ]);
  });

  it('offers owner sort for an admin and hides it for a viewer', () => {
    render(<DeviceList devices={[makeDevice()]} />);
    fireEvent.click(screen.getByRole('combobox'));
    expect(screen.getByRole('option', { name: 'Owner A–Z' })).toBeInTheDocument();

    viewerState.isViewerOnly = true;
    render(<DeviceList devices={[makeDevice({ device_uid: 'dev:viewer' })]} />);
    const boxes = screen.getAllByRole('combobox');
    fireEvent.click(boxes[boxes.length - 1]);
    expect(screen.queryByRole('option', { name: 'Owner A–Z' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Owner Z–A' })).not.toBeInTheDocument();
  });
});
