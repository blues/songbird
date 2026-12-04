import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

// Must define ResizeObserver before importing the component
beforeAll(() => {
  global.ResizeObserver = class {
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
const mockUseIsAdmin = vi.fn();
const mockUseUserProfile = vi.fn();

vi.mock('@/hooks/useConfig', () => ({
  useDeviceConfig: (...args: unknown[]) => mockUseDeviceConfig(...args),
  useUpdateDeviceConfig: () => ({
    mutate: mockUpdateMutate,
    isPending: false,
  }),
  useSetDeviceWifi: vi.fn(() => ({
    mutate: vi.fn(),
    isPending: false,
    isError: false,
  })),
}));

vi.mock('@/hooks/useAuth', () => ({
  useIsAdmin: () => mockUseIsAdmin(),
}));

vi.mock('@/hooks/useUserProfile', () => ({
  useUserProfile: () => mockUseUserProfile(),
}));

vi.mock('@/contexts/usePreferences', () => ({
  usePreferences: vi.fn(() => ({
    preferences: { temp_unit: 'celsius' },
    isLoading: false,
  })),
}));

vi.mock('@/utils/formatters', () => ({
  formatMode: vi.fn((mode: string) => mode.charAt(0).toUpperCase() + mode.slice(1)),
}));

// Lazy import so mocks are established first
const { ConfigPanel } = await import('./ConfigPanel');

const defaultConfigData = {
  data: {
    config: {
      mode: 'demo',
      gps_interval_min: 5,
      sync_interval_min: 15,
      temp_alert_high_c: 35,
      temp_alert_low_c: 0,
      humidity_alert_high: 80,
      humidity_alert_low: 20,
      audio_enabled: true,
      audio_volume: 50,
      motion_sensitivity: 'medium',
    },
  },
  isLoading: false,
};

function renderPanel(props: Record<string, unknown> = {}) {
  const defaults = {
    serialNumber: 'sb01',
    ...props,
  };
  return render(<ConfigPanel {...defaults} />);
}

const storedTransitIntervals = {
  ...defaultConfigData.data.config,
  mode: 'transit',
  gps_interval_min: 5,
  sync_interval_min: 15,
};

describe('ConfigPanel', () => {
  beforeEach(() => {
    mockUpdateMutate.mockReset();
    mockUseDeviceConfig.mockReturnValue(defaultConfigData);
    mockUseIsAdmin.mockReturnValue({ isAdmin: true });
    mockUseUserProfile.mockReturnValue({ data: { email: 'admin@test.com' } });
  });

  it('does not render its own header or close button', () => {
    renderPanel({ onClose: vi.fn() });
    expect(screen.queryByRole('heading', { name: /device configuration/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^close$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '✕' })).not.toBeInTheDocument();
  });

  it('shows "Loading configuration..." when isLoading', () => {
    mockUseDeviceConfig.mockReturnValueOnce({ data: null, isLoading: true });
    renderPanel();
    expect(screen.getByText('Loading configuration...')).toBeInTheDocument();
  });

  it('shows operating mode selector', () => {
    renderPanel();
    expect(screen.getByText('Operating Mode')).toBeInTheDocument();
  });

  it('shows alert threshold section', () => {
    renderPanel();
    expect(screen.getByText('Alert Thresholds')).toBeInTheDocument();
  });

  it('shows audio settings section', () => {
    renderPanel();
    expect(screen.getByText('Audio Settings')).toBeInTheDocument();
  });

  it('shows Apply button when user is admin', () => {
    renderPanel();
    expect(screen.getByRole('button', { name: /apply changes/i })).toBeInTheDocument();
  });

  it('shows read-only notice when user is not admin and not device owner', () => {
    mockUseIsAdmin.mockReturnValue({ isAdmin: false });
    mockUseUserProfile.mockReturnValue({ data: { email: 'other@test.com' } });
    renderPanel({ assignedTo: 'owner@test.com' });
    expect(
      screen.getByText(/you can view this configuration but only the device owner or an admin can make changes/i)
    ).toBeInTheDocument();
  });

  it.each([
    ['demo', 'Off', 'Immediate'],
    ['transit', '60 sec', '15 min'],
    ['storage', 'Off', '60 min'],
    ['sleep', 'Off', 'On motion'],
  ] as const)(
    'shows the %s firmware interval preset instead of stored custom intervals',
    (mode, gps, sync) => {
      mockUseDeviceConfig.mockReturnValue({
        data: {
          config: {
            ...storedTransitIntervals,
            mode,
          },
        },
        isLoading: false,
      });
      renderPanel({ currentMode: mode });

      const gpsGroup = screen.getByRole('group', { name: 'GPS Interval' });
      const syncGroup = screen.getByRole('group', { name: 'Sync Interval' });
      expect(gpsGroup).toHaveTextContent(gps);
      expect(syncGroup).toHaveTextContent(sync);
      expect(gpsGroup).toHaveAttribute('aria-disabled', 'true');
      expect(syncGroup).toHaveAttribute('aria-disabled', 'true');
      expect(gpsGroup).not.toHaveTextContent('5 min');
      expect(within(gpsGroup).queryByRole('slider')).not.toBeInTheDocument();
      expect(within(syncGroup).queryByRole('slider')).not.toBeInTheDocument();
    },
  );

  it('shows the pending mode preset while stored intervals still have the previous mode values', () => {
    mockUseDeviceConfig.mockReturnValue({
      data: { config: storedTransitIntervals },
      isLoading: false,
    });
    renderPanel({ pendingMode: 'storage', currentMode: 'transit' });

    expect(screen.getByText(/mode change to "Storage" is pending/i)).toBeInTheDocument();
    expect(screen.getAllByRole('combobox')[0]).toHaveTextContent(/Storage/);

    const gpsGroup = screen.getByRole('group', { name: 'GPS Interval' });
    const syncGroup = screen.getByRole('group', { name: 'Sync Interval' });
    expect(gpsGroup).toHaveTextContent('Off');
    expect(gpsGroup).not.toHaveTextContent('5 min');
    expect(syncGroup).toHaveTextContent('60 min');
    expect(syncGroup).not.toHaveTextContent('15 min');
  });

  it('shows the storage preset when the saved mode is storage but intervals are still 5 and 15', () => {
    mockUseDeviceConfig.mockReturnValue({
      data: {
        config: {
          ...storedTransitIntervals,
          mode: 'storage',
        },
      },
      isLoading: false,
    });
    renderPanel({ currentMode: 'transit' });

    expect(screen.getAllByRole('combobox')[0]).toHaveTextContent(/Storage/);
    const syncGroup = screen.getByRole('group', { name: 'Sync Interval' });
    expect(screen.getByRole('group', { name: 'GPS Interval' })).toHaveTextContent('Off');
    expect(syncGroup).toHaveTextContent('60 min');
    expect(syncGroup).not.toHaveTextContent('15 min');
  });

  it('updates interval presets when the user selects a different mode', () => {
    renderPanel({ currentMode: 'demo' });
    expect(screen.getByRole('group', { name: 'Sync Interval' })).toHaveTextContent('Immediate');

    fireEvent.click(screen.getAllByRole('combobox')[0]);
    fireEvent.click(screen.getByRole('option', { name: /Storage/ }));

    expect(screen.getByRole('group', { name: 'GPS Interval' })).toHaveTextContent('Off');
    const syncGroup = screen.getByRole('group', { name: 'Sync Interval' });
    expect(syncGroup).toHaveTextContent('60 min');
    expect(syncGroup).not.toHaveTextContent('Immediate');
  });

  it('calls onClose after Apply Changes succeeds', () => {
    const onClose = vi.fn();
    mockUpdateMutate.mockImplementation((_vars, options: { onSuccess?: () => void }) => {
      options.onSuccess?.();
    });
    renderPanel({ onClose });

    fireEvent.click(screen.getAllByRole('combobox')[1]);
    fireEvent.click(screen.getByRole('option', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: /apply changes/i }));

    expect(mockUpdateMutate).toHaveBeenCalledTimes(1);
    const sent = mockUpdateMutate.mock.calls[0][0].config;
    expect(sent).toMatchObject({
      mode: 'demo',
      motion_sensitivity: 'high',
      temp_alert_high_c: 35,
      temp_alert_low_c: 0,
      humidity_alert_high: 80,
      audio_enabled: true,
      audio_volume: 50,
    });
    expect(sent).not.toHaveProperty('gps_interval_min');
    expect(sent).not.toHaveProperty('sync_interval_min');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the form open and shows the error when Apply Changes fails', () => {
    const onClose = vi.fn();
    mockUpdateMutate.mockImplementation((_vars, options: { onError?: (error: Error) => void }) => {
      options.onError?.(new Error('Notehub rejected the update'));
    });
    renderPanel({ onClose });

    fireEvent.click(screen.getAllByRole('combobox')[1]);
    fireEvent.click(screen.getByRole('option', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: /apply changes/i }));

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Notehub rejected the update');
    expect(screen.getByRole('button', { name: /apply changes/i })).toBeInTheDocument();
    expect(screen.getByText('Operating Mode')).toBeInTheDocument();
  });

  it('sends the selected mode and the other settings without stored intervals', () => {
    renderPanel({ currentMode: 'demo' });

    fireEvent.click(screen.getAllByRole('combobox')[0]);
    fireEvent.click(screen.getByRole('option', { name: /Storage/ }));
    fireEvent.click(screen.getByRole('button', { name: /apply changes/i }));

    const sent = mockUpdateMutate.mock.calls[0][0].config;
    expect(sent.mode).toBe('storage');
    expect(sent.temp_alert_high_c).toBe(35);
    expect(sent.audio_enabled).toBe(true);
    expect(sent.audio_volume).toBe(50);
    expect(sent.motion_sensitivity).toBe('medium');
    expect(sent).not.toHaveProperty('gps_interval_min');
    expect(sent).not.toHaveProperty('sync_interval_min');
  });

  it('follows a newly pending mode when there are no unsaved edits', () => {
    mockUseDeviceConfig.mockReturnValue({
      data: { config: storedTransitIntervals },
      isLoading: false,
    });
    const { rerender } = render(
      <ConfigPanel serialNumber="sb01" currentMode="transit" />
    );
    expect(screen.getByRole('group', { name: 'GPS Interval' })).toHaveTextContent('60 sec');

    rerender(<ConfigPanel serialNumber="sb01" pendingMode="sleep" currentMode="transit" />);

    expect(screen.getByText(/mode change to "Sleep" is pending/i)).toBeInTheDocument();
    expect(screen.getAllByRole('combobox')[0]).toHaveTextContent(/Sleep/);
    expect(screen.getByRole('group', { name: 'GPS Interval' })).toHaveTextContent('Off');
    expect(screen.getByRole('group', { name: 'Sync Interval' })).toHaveTextContent('On motion');
    expect(screen.getByRole('button', { name: /apply changes/i })).toBeDisabled();
  });

  it('keeps unsaved edits and the apply error when the device catches up', () => {
    const onClose = vi.fn();
    mockUseDeviceConfig.mockReturnValue({
      data: { config: storedTransitIntervals },
      isLoading: false,
    });
    mockUpdateMutate.mockImplementation((_vars, options: { onError?: (error: Error) => void }) => {
      options.onError?.(new Error('Notehub rejected the update'));
    });
    const { rerender } = render(
      <ConfigPanel
        serialNumber="sb01"
        pendingMode="storage"
        currentMode="transit"
        onClose={onClose}
      />
    );

    fireEvent.click(screen.getAllByRole('combobox')[1]);
    fireEvent.click(screen.getByRole('option', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: /apply changes/i }));
    expect(screen.getByRole('alert')).toHaveTextContent('Notehub rejected the update');

    rerender(
      <ConfigPanel
        serialNumber="sb01"
        pendingMode={null}
        currentMode="storage"
        onClose={onClose}
      />
    );

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Notehub rejected the update');
    expect(screen.getAllByRole('combobox')[1]).toHaveTextContent(/High/);
    expect(screen.getByRole('button', { name: /apply changes/i })).toBeEnabled();
    expect(screen.getByRole('group', { name: 'Sync Interval' })).toHaveTextContent('60 min');
  });
});
