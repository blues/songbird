import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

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

const mockUseNotehubFleets = vi.fn();
const mockUseFleetDefaults = vi.fn();
const mockMutate = vi.fn();

vi.mock('@/hooks/useSettings', () => ({
  useNotehubFleets: () => mockUseNotehubFleets(),
  useFleetDefaults: () => mockUseFleetDefaults(),
  useUpdateFleetDefaults: () => ({
    mutate: mockMutate,
    isPending: false,
    isSuccess: false,
    isError: false,
  }),
}));

vi.mock('@/contexts/usePreferences', () => ({
  usePreferences: () => ({
    preferences: { temp_unit: 'celsius' },
    isLoading: false,
  }),
}));

const { FleetDefaults } = await import('./FleetDefaults');

const storedConfig = {
  mode: 'transit' as const,
  gps_interval_min: 5,
  sync_interval_min: 15,
  heartbeat_hours: 12,
  temp_alert_high_c: 41,
  temp_alert_low_c: 2,
  humidity_alert_high: 77,
  humidity_alert_low: 18,
  voltage_alert_low: 3.4,
  motion_sensitivity: 'medium' as const,
  audio_enabled: true,
  led_enabled: false,
  gps_power_save_enabled: true,
  gps_signal_timeout_min: 20,
  gps_retry_interval_min: 45,
};

function renderDefaults(config: Record<string, unknown> = storedConfig) {
  mockUseNotehubFleets.mockReturnValue({
    data: [{ uid: 'fleet:west', name: 'West fleet', created: '2026-01-01' }],
    isLoading: false,
  });
  mockUseFleetDefaults.mockReturnValue({
    data: {
      fleet_uid: 'fleet:west',
      config,
      updated_at: 1_700_000_000_000,
      updated_by: 'ada@example.com',
    },
    isLoading: false,
  });
  return render(<FleetDefaults />);
}

function modeSelect() {
  return screen.getAllByRole('combobox')[1];
}

describe('FleetDefaults intervals', () => {
  beforeEach(() => {
    mockMutate.mockReset();
    mockUseNotehubFleets.mockReset();
    mockUseFleetDefaults.mockReset();
  });

  it.each([
    ['demo', 'Off', 'Immediate'],
    ['transit', '60 sec', '15 min'],
    ['storage', 'Off', '60 min'],
    ['sleep', 'Off', 'On motion'],
  ] as const)(
    'shows the %s firmware interval preset instead of stored custom intervals',
    (mode, gps, sync) => {
      renderDefaults({
        ...storedConfig,
        mode,
        gps_interval_min: 5,
        sync_interval_min: 15,
      });

      expect(screen.getByText(/fixed by the selected operating mode/i)).toBeInTheDocument();

      const gpsGroup = screen.getByRole('group', { name: 'GPS Interval' });
      const syncGroup = screen.getByRole('group', { name: 'Sync Interval' });
      expect(gpsGroup).toHaveTextContent(gps);
      expect(syncGroup).toHaveTextContent(sync);
      expect(gpsGroup).toHaveAttribute('aria-disabled', 'true');
      expect(syncGroup).toHaveAttribute('aria-disabled', 'true');
      expect(within(gpsGroup).queryByRole('slider')).not.toBeInTheDocument();
      expect(within(syncGroup).queryByRole('slider')).not.toBeInTheDocument();
      expect(gpsGroup).not.toHaveTextContent('5 min');
      if (sync !== '15 min') {
        expect(syncGroup).not.toHaveTextContent('15 min');
      }
    },
  );

  it('shows the demo preset when the fleet has no saved mode', () => {
    renderDefaults({
      gps_interval_min: 5,
      sync_interval_min: 15,
      temp_alert_high_c: 41,
    });

    expect(modeSelect()).toHaveTextContent('Demo');
    expect(screen.getByRole('group', { name: 'GPS Interval' })).toHaveTextContent('Off');
    expect(screen.getByRole('group', { name: 'Sync Interval' })).toHaveTextContent('Immediate');
  });

  it('updates the interval preset when the default mode changes', () => {
    renderDefaults();
    expect(screen.getByRole('group', { name: 'GPS Interval' })).toHaveTextContent('60 sec');
    expect(screen.getByRole('group', { name: 'Sync Interval' })).toHaveTextContent('15 min');

    fireEvent.click(modeSelect());
    fireEvent.click(screen.getByRole('option', { name: 'Storage' }));

    expect(modeSelect()).toHaveTextContent('Storage');
    const gpsGroup = screen.getByRole('group', { name: 'GPS Interval' });
    const syncGroup = screen.getByRole('group', { name: 'Sync Interval' });
    expect(gpsGroup).toHaveTextContent('Off');
    expect(gpsGroup).not.toHaveTextContent('5 min');
    expect(syncGroup).toHaveTextContent('60 min');
    expect(syncGroup).not.toHaveTextContent('15 min');
    expect(within(gpsGroup).queryByRole('slider')).not.toBeInTheDocument();
  });

  it('saves the other fleet settings without the interval env vars', () => {
    renderDefaults();

    fireEvent.click(screen.getAllByRole('combobox')[2]);
    fireEvent.click(screen.getByRole('option', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: /save fleet defaults/i }));

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0].fleetUid).toBe('fleet:west');
    const sent = mockMutate.mock.calls[0][0].config;
    expect(sent).toEqual({
      mode: 'transit',
      heartbeat_hours: 12,
      temp_alert_high_c: 41,
      temp_alert_low_c: 2,
      humidity_alert_high: 77,
      humidity_alert_low: 18,
      voltage_alert_low: 3.4,
      motion_sensitivity: 'high',
      audio_enabled: true,
      led_enabled: false,
      gps_power_save_enabled: true,
      gps_signal_timeout_min: 20,
      gps_retry_interval_min: 45,
    });
    expect(sent).not.toHaveProperty('gps_interval_min');
    expect(sent).not.toHaveProperty('sync_interval_min');
  });

  it('sends the newly selected mode and still omits the stored intervals', () => {
    renderDefaults();

    fireEvent.click(modeSelect());
    fireEvent.click(screen.getByRole('option', { name: 'Sleep' }));
    fireEvent.click(screen.getByRole('button', { name: /save fleet defaults/i }));

    const sent = mockMutate.mock.calls[0][0].config;
    expect(sent.mode).toBe('sleep');
    expect(sent.temp_alert_high_c).toBe(41);
    expect(sent.temp_alert_low_c).toBe(2);
    expect(sent.humidity_alert_high).toBe(77);
    expect(sent.humidity_alert_low).toBe(18);
    expect(sent.voltage_alert_low).toBe(3.4);
    expect(sent.motion_sensitivity).toBe('medium');
    expect(sent.audio_enabled).toBe(true);
    expect(sent.led_enabled).toBe(false);
    expect(sent.gps_power_save_enabled).toBe(true);
    expect(sent.gps_signal_timeout_min).toBe(20);
    expect(sent.gps_retry_interval_min).toBe(45);
    expect(sent.heartbeat_hours).toBe(12);
    expect(sent).not.toHaveProperty('gps_interval_min');
    expect(sent).not.toHaveProperty('sync_interval_min');
  });
});
