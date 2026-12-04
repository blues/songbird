import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DEFAULT_PREFERENCES } from '@/config/preferences';
import type { Alert } from '@/types';
import { Alerts } from './Alerts';

// Radix Select / AlertDialog touch these browser APIs, which jsdom does not implement.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
HTMLElement.prototype.hasPointerCapture ??= () => false;
HTMLElement.prototype.setPointerCapture ??= () => {};
HTMLElement.prototype.releasePointerCapture ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

const { mockToast, mockAckMutate, mockBulkMutate, mockUseAlerts, mockUseDevices, mockUsePreferences } = vi.hoisted(() => ({
  mockToast: vi.fn(),
  mockAckMutate: vi.fn(),
  mockBulkMutate: vi.fn(),
  mockUseAlerts: vi.fn(),
  mockUseDevices: vi.fn(),
  mockUsePreferences: vi.fn(),
}));

vi.mock('@/hooks/useAlerts', () => ({
  useAlerts: (...args: unknown[]) => mockUseAlerts(...args),
  useAcknowledgeAlert: () => ({ mutate: mockAckMutate, isPending: false }),
  useBulkAcknowledgeAlerts: () => ({ mutate: mockBulkMutate, isPending: false }),
}));

vi.mock('@/hooks/useAuth', () => ({
  useCanSendCommands: () => ({ canSend: true, isLoading: false }),
}));

vi.mock('@/hooks/useDevices', () => ({
  useDevices: () => mockUseDevices(),
}));

vi.mock('@/contexts/usePreferences', () => ({
  usePreferences: () => mockUsePreferences(),
}));

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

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

function renderAlerts(alerts: Alert[]) {
  mockUseAlerts.mockReturnValue({
    data: {
      alerts,
      count: alerts.length,
      active_count: alerts.length,
    },
    isLoading: false,
    error: null,
  });
  return render(
    <MemoryRouter>
      <Alerts />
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
  mockUseAlerts.mockReset();
  mockUseDevices.mockReset();
  mockUsePreferences.mockReset();
  mockUseDevices.mockReturnValue({ data: undefined, isLoading: true });
  mockUsePreferences.mockReturnValue({
    preferences: { ...DEFAULT_PREFERENCES },
    isLoading: false,
  });
});

describe('Alerts acknowledge errors', () => {
  it('shows a destructive toast when acknowledging an alert fails', () => {
    failMutation(mockAckMutate, 'network down');
    renderAlerts([makeAlert('alert-1')]);

    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }));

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
    renderAlerts([makeAlert('alert-1'), makeAlert('alert-2')]);

    fireEvent.click(screen.getByRole('button', { name: /acknowledge all \(2\)/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge All' }));

    expect(mockBulkMutate).toHaveBeenCalledWith(
      { alertIds: ['alert-1', 'alert-2'] },
      expect.objectContaining({ onError: expect.any(Function) })
    );
    expect(mockToast).toHaveBeenCalledWith({
      variant: 'destructive',
      title: 'Failed to acknowledge alerts',
      description: 'bulk failed',
    });
  });
});

describe('Alerts device link and units', () => {
  it('links the card to the device page and shows the device name', () => {
    mockUseDevices.mockReturnValue({
      data: {
        devices: [
          {
            device_uid: 'dev:868531061598350',
            name: 'Lobby Kit',
            serial_number: 'songbird-14',
          },
        ],
      },
      isLoading: false,
    });
    renderAlerts([
      {
        ...makeAlert('alert-named'),
        device_uid: 'dev:868531061598350',
        serial_number: 'dev:868531061598350',
        value: 22,
        threshold: 20,
        message: 'Temperature 22.0C exceeds 20.0C threshold',
      },
    ]);

    const link = screen.getByRole('link', { name: /High Temperature/ });
    expect(link).toHaveAttribute('href', '/devices/songbird-14');
    expect(link).toHaveTextContent('Lobby Kit');
    expect(link).not.toHaveTextContent('dev:868531061598350');
    expect(screen.getByText('Temperature 22.0°C exceeds 20.0°C threshold')).toBeInTheDocument();
  });

  it('shows hPa on a pressure-change reading and marks the threshold as a change', () => {
    mockUseDevices.mockReturnValue({
      data: {
        devices: [
          { device_uid: 'dev:1', name: 'Lobby Kit', serial_number: 'sb-01' },
        ],
      },
      isLoading: false,
    });
    renderAlerts([
      {
        ...makeAlert('alert-pressure'),
        type: 'pressure_change',
        value: 892.89,
        threshold: 10,
        message: 'Pressure changed significantly to 892.9 hPa',
      },
    ]);

    expect(screen.getByText('Pressure changed significantly to 892.9 hPa')).toBeInTheDocument();
    expect(screen.getByText('Value: 892.89 hPa')).toBeInTheDocument();
    expect(screen.getByText('Threshold: 10 hPa change')).toBeInTheDocument();
    expect(screen.queryByText('Value: 892.89')).not.toBeInTheDocument();
    expect(screen.queryByText('Threshold: 10')).not.toBeInTheDocument();
  });

  it('renders the alert in Fahrenheit from the structured fields', () => {
    mockUsePreferences.mockReturnValue({
      preferences: { ...DEFAULT_PREFERENCES, temp_unit: 'fahrenheit' },
      isLoading: false,
    });
    mockUseDevices.mockReturnValue({
      data: {
        devices: [
          { device_uid: 'dev:1', name: 'Lobby Kit', serial_number: 'sb-01' },
        ],
      },
      isLoading: false,
    });
    renderAlerts([
      {
        ...makeAlert('alert-f'),
        value: 22,
        threshold: 20,
        message: 'Temperature 22.0C exceeds 20.0C threshold',
      },
    ]);

    expect(screen.getByText('Temperature 71.6°F exceeds 68.0°F threshold')).toBeInTheDocument();
    expect(screen.queryByText(/22\.0C/)).not.toBeInTheDocument();
  });

  it('links a swapped notecard by serial when the device list has no uid history', () => {
    mockUseDevices.mockReturnValue({
      data: {
        devices: [
          { device_uid: 'dev:new', name: 'Swapped Kit', serial_number: 'songbird-20' },
        ],
      },
      isLoading: false,
    });
    renderAlerts([
      {
        ...makeAlert('alert-swap'),
        device_uid: 'dev:old',
        serial_number: 'songbird-20',
      },
    ]);

    const link = screen.getByRole('link', { name: /High Temperature/ });
    expect(link).toHaveAttribute('href', '/devices/songbird-20');
    expect(link).toHaveTextContent('Swapped Kit');
    expect(screen.queryByText('dev:old')).not.toBeInTheDocument();
  });

  it('does not flash a shortened uid while devices are still loading', () => {
    mockUseDevices.mockReturnValue({ data: undefined, isLoading: true });
    renderAlerts([
      {
        ...makeAlert('alert-loading'),
        device_uid: 'dev:868531061598350',
        serial_number: 'dev:868531061598350',
      },
    ]);

    expect(screen.queryByTitle('dev:868531061598350')).not.toBeInTheDocument();
    expect(screen.queryByText('...61598350')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('shows a shortened uid with a tooltip and no device link for an orphan alert', () => {
    mockUseDevices.mockReturnValue({ data: { devices: [] }, isLoading: false });
    renderAlerts([
      {
        ...makeAlert('alert-orphan'),
        device_uid: 'dev:868531061598350',
        serial_number: 'dev:868531061598350',
      },
    ]);

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    const label = screen.getByTitle('dev:868531061598350');
    expect(label).toHaveTextContent('...61598350');
    expect(screen.queryByText('dev:868531061598350')).not.toBeInTheDocument();
  });
});
