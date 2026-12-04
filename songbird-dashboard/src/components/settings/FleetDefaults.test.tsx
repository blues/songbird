import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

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

  it.each(['demo', 'transit', 'storage', 'sleep'] as const)(
    'shows editable interval sliders for the %s default mode',
    (mode) => {
      renderDefaults({
        ...storedConfig,
        mode,
        gps_interval_min: 5,
        sync_interval_min: 15,
      });

      expect(screen.getByText(
        'Applies only to devices on firmware 1.7.18 or newer; older units use the fixed per-mode schedule.',
      )).toBeInTheDocument();
      expect(screen.queryByRole('group', { name: 'GPS Interval' })).not.toBeInTheDocument();

      const gps = screen.getByRole('slider', { name: 'GPS Interval' });
      const sync = screen.getByRole('slider', { name: 'Sync Interval' });
      expect(gps).toHaveAttribute('aria-valuemin', '1');
      expect(gps).toHaveAttribute('aria-valuemax', '1440');
      expect(gps).toHaveAttribute('aria-valuenow', '5');
      expect(gps).toHaveAttribute('aria-valuetext', '5 min');
      expect(sync).toHaveAttribute('aria-valuenow', '15');
      expect(gps).not.toHaveAttribute('data-disabled');
      expect(sync).not.toHaveAttribute('data-disabled');
      expect(screen.getByText('Applies in transit mode only.')).toBeInTheDocument();
      expect(screen.getByText('Applies in transit and storage.')).toBeInTheDocument();
    },
  );

  it('shows legacy readouts when the fleet has no saved intervals', () => {
    renderDefaults({
      temp_alert_high_c: 41,
    });

    expect(modeSelect()).toHaveTextContent('Demo');
    expect(screen.getByRole('slider', { name: 'GPS Interval' })).toHaveAttribute('aria-valuetext', 'Legacy');
    expect(screen.getByRole('slider', { name: 'Sync Interval' })).toHaveAttribute('aria-valuetext', 'Legacy');
  });

  it('keeps the interval sliders when the default mode changes', () => {
    renderDefaults();
    expect(screen.getByRole('slider', { name: 'GPS Interval' })).toHaveAttribute('aria-valuetext', '5 min');

    fireEvent.click(modeSelect());
    fireEvent.click(screen.getByRole('option', { name: 'Storage' }));

    expect(modeSelect()).toHaveTextContent('Storage');
    expect(screen.getByRole('slider', { name: 'GPS Interval' })).toHaveAttribute('aria-valuetext', '5 min');
    expect(screen.getByRole('slider', { name: 'Sync Interval' })).toHaveAttribute('aria-valuetext', '15 min');
    expect(screen.getByRole('slider', { name: 'GPS Interval' })).not.toHaveAttribute('data-disabled');
  });

  it('saves slider values with the other fleet settings', () => {
    renderDefaults();

    fireEvent.click(screen.getAllByRole('combobox')[2]);
    fireEvent.click(screen.getByRole('option', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: /save fleet defaults/i }));

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0].fleetUid).toBe('fleet:west');
    const sent = mockMutate.mock.calls[0][0].config;
    expect(sent).toEqual({
      mode: 'transit',
      gps_interval_min: 5,
      sync_interval_min: 15,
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
  });

  it('sends the newly selected mode and the stored intervals', () => {
    renderDefaults();

    fireEvent.click(modeSelect());
    fireEvent.click(screen.getByRole('option', { name: 'Sleep' }));
    fireEvent.click(screen.getByRole('button', { name: /save fleet defaults/i }));

    const sent = mockMutate.mock.calls[0][0].config;
    expect(sent.mode).toBe('sleep');
    expect(sent.gps_interval_min).toBe(5);
    expect(sent.sync_interval_min).toBe(15);
    expect(sent.temp_alert_high_c).toBe(41);
    expect(sent.heartbeat_hours).toBe(12);
  });

  it('omits unset, zero, and non-numeric intervals and caps values above 1440', () => {
    renderDefaults({
      ...storedConfig,
      gps_interval_min: 0,
      sync_interval_min: 2000,
    });

    fireEvent.click(screen.getAllByRole('combobox')[2]);
    fireEvent.click(screen.getByRole('option', { name: 'High' }));
    fireEvent.click(screen.getByRole('button', { name: /save fleet defaults/i }));

    const sent = mockMutate.mock.calls[0][0].config;
    expect(sent).not.toHaveProperty('gps_interval_min');
    expect(sent.sync_interval_min).toBe(1440);
    expect(sent.motion_sensitivity).toBe('high');
  });

  it('sends the minute the operator sets on a slider', () => {
    renderDefaults({
      ...storedConfig,
      gps_interval_min: undefined,
      sync_interval_min: undefined,
    });

    const gps = screen.getByRole('slider', { name: 'GPS Interval' });
    expect(gps).toHaveAttribute('aria-valuetext', 'Legacy');
    fireEvent.keyDown(gps, { key: 'ArrowRight' });
    fireEvent.click(screen.getByRole('button', { name: /save fleet defaults/i }));

    const sent = mockMutate.mock.calls[0][0].config;
    expect(sent.gps_interval_min).toBe(2);
    expect(sent).not.toHaveProperty('sync_interval_min');
  });
});
