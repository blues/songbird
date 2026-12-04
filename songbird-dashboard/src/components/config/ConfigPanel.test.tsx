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
      const modeSelect = screen.getAllByRole('combobox')[0];
      if (mode === 'transit') expect(modeSelect).toHaveTextContent('15 min sync');
      if (mode === 'storage') expect(modeSelect).toHaveTextContent('60 min sync');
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

  it('tells the operator that custom intervals need firmware 1.7.18 when the host is missing or older', () => {
    renderPanel({ firmwareHost: '1.7.17-reva' });
    expect(screen.getByText('Custom intervals need firmware 1.7.18 or newer.')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'GPS Interval' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('slider', { name: 'GPS Interval' })).not.toBeInTheDocument();
    expect(screen.queryByRole('slider', { name: 'Sync Interval' })).not.toBeInTheDocument();
  });

  it.each(['1.7.18', '1.7.18-reva'] as const)(
    'shows editable interval sliders for host %s',
    (firmwareHost) => {
      mockUseDeviceConfig.mockReturnValue({
        data: { config: storedTransitIntervals },
        isLoading: false,
      });
      renderPanel({ firmwareHost, currentMode: 'transit' });

      expect(screen.queryByText('Custom intervals need firmware 1.7.18 or newer.')).not.toBeInTheDocument();
      expect(screen.queryByRole('group', { name: 'GPS Interval' })).not.toBeInTheDocument();

      const gps = screen.getByRole('slider', { name: 'GPS Interval' });
      const sync = screen.getByRole('slider', { name: 'Sync Interval' });
      expect(gps).toHaveAttribute('aria-valuemin', '1');
      expect(gps).toHaveAttribute('aria-valuemax', '1440');
      expect(gps).toHaveAttribute('aria-valuenow', '5');
      expect(gps).toHaveAttribute('aria-valuetext', '5 min');
      expect(gps).not.toHaveAttribute('data-disabled');
      expect(sync).toHaveAttribute('aria-valuenow', '15');
      expect(sync).not.toHaveAttribute('data-disabled');
      expect(screen.getByText('Applies in transit mode only.')).toBeInTheDocument();
      expect(screen.getByText('Applies in transit and storage.')).toBeInTheDocument();
      expect(screen.getAllByRole('combobox')[0]).not.toHaveTextContent('15 min');
      expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('GPS tracking enabled');
      expect(screen.queryByText(/Disabled in this mode/)).not.toBeInTheDocument();
    },
  );

  it('enables GPS only in transit and sync only in transit and storage', () => {
    mockUseDeviceConfig.mockReturnValue({
      data: { config: { ...storedTransitIntervals, mode: 'demo' } },
      isLoading: false,
    });
    renderPanel({ firmwareHost: '1.7.18', currentMode: 'demo' });

    expect(screen.getByRole('slider', { name: 'GPS Interval' })).toHaveAttribute('data-disabled', '');
    expect(screen.getByRole('slider', { name: 'Sync Interval' })).toHaveAttribute('data-disabled', '');
    expect(screen.getByText('Disabled in this mode. GPS interval applies in transit only.')).toBeInTheDocument();
    expect(screen.getByText('Disabled in this mode. Sync interval applies in transit and storage.')).toBeInTheDocument();
    expect(screen.queryByText('Applies in transit mode only.')).not.toBeInTheDocument();
    expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('instant sync');
    expect(screen.getAllByRole('combobox')[0]).not.toHaveTextContent('15 min');

    fireEvent.click(screen.getAllByRole('combobox')[0]);
    fireEvent.click(screen.getByRole('option', { name: /Transit/ }));
    expect(screen.getByRole('slider', { name: 'GPS Interval' })).not.toHaveAttribute('data-disabled');
    expect(screen.getByRole('slider', { name: 'Sync Interval' })).not.toHaveAttribute('data-disabled');
    expect(screen.getByText('Applies in transit mode only.')).toBeInTheDocument();
    expect(screen.getByText('Applies in transit and storage.')).toBeInTheDocument();
    expect(screen.getAllByRole('combobox')[0]).not.toHaveTextContent('15 min');
    expect(screen.queryByText(/Disabled in this mode/)).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('combobox')[0]);
    fireEvent.click(screen.getByRole('option', { name: /Storage/ }));
    expect(screen.getByRole('slider', { name: 'GPS Interval' })).toHaveAttribute('data-disabled', '');
    expect(screen.getByRole('slider', { name: 'Sync Interval' })).not.toHaveAttribute('data-disabled');
    expect(screen.getByText('Disabled in this mode. GPS interval applies in transit only.')).toBeInTheDocument();
    expect(screen.getByText('Applies in transit and storage.')).toBeInTheDocument();
    expect(screen.getAllByRole('combobox')[0]).not.toHaveTextContent('60 min');

    fireEvent.click(screen.getAllByRole('combobox')[0]);
    fireEvent.click(screen.getByRole('option', { name: /Sleep/ }));
    expect(screen.getByRole('slider', { name: 'GPS Interval' })).toHaveAttribute('data-disabled', '');
    expect(screen.getByRole('slider', { name: 'Sync Interval' })).toHaveAttribute('data-disabled', '');
    expect(screen.getByText('Disabled in this mode. GPS interval applies in transit only.')).toBeInTheDocument();
    expect(screen.getByText('Disabled in this mode. Sync interval applies in transit and storage.')).toBeInTheDocument();
  });

  it('explains that interval sliders are read-only when the viewer cannot edit', () => {
    mockUseIsAdmin.mockReturnValue({ isAdmin: false });
    mockUseUserProfile.mockReturnValue({ data: { email: 'other@test.com' } });
    mockUseDeviceConfig.mockReturnValue({
      data: { config: storedTransitIntervals },
      isLoading: false,
    });
    renderPanel({
      firmwareHost: '1.7.18',
      currentMode: 'transit',
      assignedTo: 'owner@test.com',
    });

    expect(screen.getByRole('slider', { name: 'GPS Interval' })).toHaveAttribute('data-disabled', '');
    expect(screen.getByRole('slider', { name: 'Sync Interval' })).toHaveAttribute('data-disabled', '');
    expect(screen.getByText(
      'Disabled. Only the device owner or an admin can change the GPS interval.',
    )).toBeInTheDocument();
    expect(screen.getByText(
      'Disabled. Only the device owner or an admin can change the sync interval.',
    )).toBeInTheDocument();
    expect(screen.queryByText('Applies in transit mode only.')).not.toBeInTheDocument();
    expect(screen.queryByText(/Disabled in this mode/)).not.toBeInTheDocument();
  });

  it('sends slider values for a supported device in transit and caps values above 1440', () => {
    mockUseDeviceConfig.mockReturnValue({
      data: {
        config: { ...storedTransitIntervals, gps_interval_min: 2000, sync_interval_min: 12 },
      },
      isLoading: false,
    });
    renderPanel({ firmwareHost: '1.7.18-reva', currentMode: 'transit' });

    fireEvent.click(screen.getAllByRole('combobox')[1]);
    fireEvent.click(screen.getByRole('option', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: /apply changes/i }));

    const sent = mockUpdateMutate.mock.calls[0][0].config;
    expect(sent.gps_interval_min).toBe(1440);
    expect(sent.sync_interval_min).toBe(12);
    expect(sent.mode).toBe('transit');
    expect(sent.motion_sensitivity).toBe('high');
  });

  it('omits interval keys for a supported device when the sliders are inactive or the values are legacy', () => {
    mockUseDeviceConfig.mockReturnValue({
      data: {
        config: { ...storedTransitIntervals, mode: 'demo', gps_interval_min: 0, sync_interval_min: '15x' },
      },
      isLoading: false,
    });
    renderPanel({ firmwareHost: '1.7.18', currentMode: 'demo' });

    expect(screen.getByText('GPS Interval').parentElement).toHaveTextContent('Legacy');
    expect(screen.getByText('Sync Interval').parentElement).toHaveTextContent('Legacy');

    fireEvent.click(screen.getAllByRole('combobox')[0]);
    fireEvent.click(screen.getByRole('option', { name: /Transit/ }));
    fireEvent.click(screen.getByRole('button', { name: /apply changes/i }));

    const sent = mockUpdateMutate.mock.calls[0][0].config;
    expect(sent.mode).toBe('transit');
    expect(sent).not.toHaveProperty('gps_interval_min');
    expect(sent).not.toHaveProperty('sync_interval_min');
  });

  it('sends sync but not GPS when a supported device is in storage', () => {
    mockUseDeviceConfig.mockReturnValue({
      data: {
        config: { ...storedTransitIntervals, mode: 'storage', gps_interval_min: 5, sync_interval_min: 60 },
      },
      isLoading: false,
    });
    renderPanel({ firmwareHost: '1.7.18', currentMode: 'storage' });

    fireEvent.click(screen.getAllByRole('combobox')[1]);
    fireEvent.click(screen.getByRole('option', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: /apply changes/i }));

    const sent = mockUpdateMutate.mock.calls[0][0].config;
    expect(sent.mode).toBe('storage');
    expect(sent).not.toHaveProperty('gps_interval_min');
    expect(sent.sync_interval_min).toBe(60);
  });

  it('sends the minute the operator sets on an interval slider', () => {
    mockUseDeviceConfig.mockReturnValue({
      data: { config: { ...storedTransitIntervals, gps_interval_min: undefined, sync_interval_min: undefined } },
      isLoading: false,
    });
    renderPanel({ firmwareHost: '1.7.18', currentMode: 'transit' });

    const gps = screen.getByRole('slider', { name: 'GPS Interval' });
    expect(gps).toHaveAttribute('aria-valuetext', 'Legacy');
    fireEvent.keyDown(gps, { key: 'ArrowRight' });
    fireEvent.click(screen.getByRole('button', { name: /apply changes/i }));

    const sent = mockUpdateMutate.mock.calls[0][0].config;
    expect(sent.gps_interval_min).toBe(2);
    expect(sent).not.toHaveProperty('sync_interval_min');
  });

  it('does not send interval keys for a gated device even when the stored config has them', () => {
    mockUseDeviceConfig.mockReturnValue({
      data: { config: storedTransitIntervals },
      isLoading: false,
    });
    renderPanel({ firmwareHost: '', currentMode: 'transit' });

    fireEvent.click(screen.getAllByRole('combobox')[1]);
    fireEvent.click(screen.getByRole('option', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: /apply changes/i }));

    const sent = mockUpdateMutate.mock.calls[0][0].config;
    expect(sent.mode).toBe('transit');
    expect(sent.motion_sensitivity).toBe('high');
    expect(sent).not.toHaveProperty('gps_interval_min');
    expect(sent).not.toHaveProperty('sync_interval_min');
  });
});
