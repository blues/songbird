import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { DeviceDetail } from './DeviceDetail';

// Radix tabs and dialogs touch browser APIs jsdom does not implement.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
HTMLElement.prototype.hasPointerCapture ??= () => false;
HTMLElement.prototype.setPointerCapture ??= () => {};
HTMLElement.prototype.releasePointerCapture ??= () => {};
Element.prototype.scrollIntoView ??= () => {};

const state = vi.hoisted(() => {
  const fahrenheitToCelsius = (fahrenheit: number) => ((fahrenheit - 32) * 5) / 9;
  const sample = (tempF: number, humidity: number, pressure: number, time: string) => ({
    time,
    temperature: fahrenheitToCelsius(tempF),
    humidity,
    pressure,
  });

  // Newest-first, matching the telemetry API. The last point is the oldest.
  const recent = [
    sample(81.4, 40.1, 1002, '2026-06-02T12:00:00Z'),
    sample(70, 30, 990, '2026-06-01T00:00:00Z'),
  ];
  const week = [
    sample(75.2, 22, 980, '2026-05-28T00:00:00Z'),
    sample(60, 18, 970, '2026-05-20T00:00:00Z'),
  ];

  return {
    preferencesLoading: false,
    preferences: {
      temp_unit: 'fahrenheit' as 'fahrenheit' | 'celsius',
      time_format: '24h' as const,
      default_time_range: '24' as string | undefined,
      map_style: 'street' as const,
      distance_unit: 'km' as const,
    },
    liveTemperature: fahrenheitToCelsius(84.1),
    device: {
      serial_number: 'songbird-01',
      device_uid: 'dev:1',
      status: 'online' as const,
      mode: 'demo' as const,
      temperature: fahrenheitToCelsius(84.1) as number | undefined,
      humidity: 55.5 as number | undefined,
      pressure: 1013 as number | undefined,
      voltage: 3.96 as number | undefined,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
    telemetryFor(hours: number) {
      return hours >= 168 ? week : recent;
    },
    telemetryCalls: [] as { hours: number; enabled: boolean }[],
    locationCalls: [] as { hours: number; enabled: boolean }[],
    powerCalls: [] as { hours: number; enabled: boolean }[],
    locationFullCalls: [] as { hours: number; enabled: boolean }[],
  };
});

function recordRange(
  calls: { hours: number; enabled: boolean }[],
  hours: number,
  options?: { enabled?: boolean },
) {
  calls.push({ hours, enabled: options?.enabled !== false });
}

function enabledHours(calls: { hours: number; enabled: boolean }[]) {
  return calls.filter((call) => call.enabled).map((call) => call.hours);
}

vi.mock('@/contexts/usePreferences', () => ({
  usePreferences: () => ({
    preferences: state.preferences,
    isLoading: state.preferencesLoading,
  }),
}));

vi.mock('@/hooks/useDevices', () => ({
  useDevice: () => ({
    data: state.device,
    isLoading: false,
  }),
}));

vi.mock('@/hooks/useTelemetry', () => ({
  useTelemetry: (_serial: string, hours: number, _limit?: number, options?: { enabled?: boolean }) => {
    const enabled = options?.enabled !== false;
    recordRange(state.telemetryCalls, hours, options);
    return {
      data: { telemetry: enabled ? state.telemetryFor(hours) : [] },
      isLoading: false,
    };
  },
  useLocationHistory: (_serial: string, hours: number, options?: { enabled?: boolean }) => {
    recordRange(state.locationCalls, hours, options);
    return { data: { locations: [] }, isLoading: false };
  },
  usePowerHistory: (_serial: string, hours: number, _limit?: number, options?: { enabled?: boolean }) => {
    recordRange(state.powerCalls, hours, options);
    return { data: { power: [] }, isLoading: false };
  },
  useHealthHistory: () => ({ data: { health: [] }, isLoading: false }),
}));

vi.mock('@/hooks/useJourneys', () => ({
  useJourneys: () => ({ data: { journeys: [] }, isLoading: false }),
  useJourneyDetail: () => ({ data: undefined, isLoading: false }),
  useLocationHistoryFull: (_serial: string, hours: number, _source?: string, options?: { enabled?: boolean }) => {
    recordRange(state.locationFullCalls, hours, options);
    return { data: { locations: [] }, isLoading: false };
  },
  useLatestJourney: () => ({ data: undefined }),
  useMapMatch: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteJourney: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('@/hooks/useVisitedCities', () => ({
  useVisitedCities: () => ({ data: { cities: [] }, isLoading: false }),
}));

vi.mock('@/hooks/useCommands', () => ({
  useCommands: () => ({ data: { commands: [] } }),
}));

vi.mock('@/hooks/useAlerts', () => ({
  useDeviceAlerts: () => ({ data: { alerts: [] }, isLoading: false }),
  useAcknowledgeAlert: () => ({ mutate: vi.fn(), isPending: false }),
  useBulkAcknowledgeAlerts: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('@/hooks/useAuth', () => ({
  useIsAdmin: () => ({ isAdmin: false, isLoading: false }),
  useCanSendCommands: () => ({ canSend: false, isLoading: false }),
  useIsViewerOnly: () => ({ isViewerOnly: true, isLoading: false }),
}));

vi.mock('aws-amplify/auth', () => ({
  fetchAuthSession: vi.fn(() => Promise.resolve({})),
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
vi.mock('@/components/commands/CommandPanel', () => ({ CommandPanel: () => null }));

function page() {
  return (
    <MemoryRouter initialEntries={['/devices/songbird-01']}>
      <Routes>
        <Route
          path="/devices/:serialNumber"
          element={<DeviceDetail mapboxToken="pk.test" notehubProjectUID="app:test" />}
        />
      </Routes>
    </MemoryRouter>
  );
}

/** Radix tabs select on mouseDown, not click. */
function selectRange(name: string) {
  fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0, ctrlKey: false });
}

function cardValue(title: string): string {
  const heading = screen.getByRole('heading', { name: title });
  const card = heading.closest('div.rounded-lg');
  const value = card?.querySelector('.text-4xl');
  if (!value) throw new Error(`No reading for ${title}`);
  return value.textContent ?? '';
}

beforeEach(() => {
  state.preferencesLoading = false;
  state.preferences.temp_unit = 'fahrenheit';
  state.preferences.default_time_range = '24';
  state.device.temperature = state.liveTemperature;
  state.device.humidity = 55.5;
  state.device.pressure = 1013;
  state.device.voltage = 3.96;
  state.telemetryCalls = [];
  state.locationCalls = [];
  state.powerCalls = [];
  state.locationFullCalls = [];
});

describe('DeviceDetail live stat cards', () => {
  it('shows the device latest values when every series point, including the last, differs', () => {
    render(page());

    // 24h series is newest-first: 81.4°F then 70.0°F. The device record is 84.1°F.
    expect(cardValue('Temperature')).toBe('84.1°F');
    expect(cardValue('Humidity')).toBe('55.5%');
    expect(cardValue('Pressure')).toBe('1013hPa');
    expect(cardValue('Battery')).toBe('80%');
  });

  it('keeps the device readings when the chart range changes the series', () => {
    render(page());

    expect(cardValue('Temperature')).toBe('84.1°F');

    selectRange('7d');

    expect(screen.getByRole('tab', { name: '7d' })).toHaveAttribute('data-state', 'active');
    // 7d series starts at 75.2°F and ends at 60.0°F. The cards stay on the device.
    expect(cardValue('Temperature')).toBe('84.1°F');
    expect(cardValue('Humidity')).toBe('55.5%');
    expect(cardValue('Pressure')).toBe('1013hPa');
    expect(cardValue('Battery')).toBe('80%');
  });

  it('uses the newest series sample when the device record has no reading', () => {
    state.device.temperature = undefined;

    render(page());

    expect(cardValue('Temperature')).toBe('81.4°F');
    expect(cardValue('Temperature')).not.toBe('70.0°F');
  });

  it('converts the device Celsius reading with the user preference', () => {
    state.preferences.temp_unit = 'celsius';

    render(page());

    // 84.1°F stored as Celsius on the device, shown without a second conversion.
    expect(cardValue('Temperature')).toBe('28.9°C');
  });
});

describe('DeviceDetail default chart range', () => {
  it('waits for the profile and does not fetch the 24h placeholder first', async () => {
    // While the profile loads, the context still publishes the 24h placeholder.
    state.preferencesLoading = true;
    state.preferences.default_time_range = '24';
    const view = render(page());

    expect(screen.getByRole('tab', { name: '24h' })).toHaveAttribute('data-state', 'inactive');
    expect(screen.getByRole('tab', { name: '4h' })).toHaveAttribute('data-state', 'inactive');
    expect(screen.getByText('Loading chart...')).toBeInTheDocument();
    expect(enabledHours(state.telemetryCalls)).toEqual([]);
    expect(enabledHours(state.locationCalls)).toEqual([]);
    expect(enabledHours(state.powerCalls)).toEqual([]);
    expect(enabledHours(state.locationFullCalls)).toEqual([]);

    state.preferencesLoading = false;
    state.preferences.default_time_range = '4';
    view.rerender(page());

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '4h' })).toHaveAttribute('data-state', 'active');
    });
    expect(screen.getByRole('tab', { name: '24h' })).toHaveAttribute('data-state', 'inactive');
    for (const calls of [
      state.telemetryCalls,
      state.locationCalls,
      state.powerCalls,
      state.locationFullCalls,
    ]) {
      const hours = enabledHours(calls);
      expect(hours.length).toBeGreaterThan(0);
      expect(hours.every((value) => value === 4)).toBe(true);
    }
  });

  it('opens on a saved preference that is already loaded', () => {
    state.preferencesLoading = false;
    state.preferences.default_time_range = '4';

    render(page());

    expect(screen.getByRole('tab', { name: '4h' })).toHaveAttribute('data-state', 'active');
  });

  it('opens on 24h when no default chart range is saved', () => {
    state.preferencesLoading = false;
    state.preferences.default_time_range = undefined;

    render(page());

    expect(screen.getByRole('tab', { name: '24h' })).toHaveAttribute('data-state', 'active');
  });

  it('keeps an explicit range selection when the saved preference arrives later', async () => {
    state.preferencesLoading = true;
    state.preferences.default_time_range = '24';
    const view = render(page());

    selectRange('7d');
    expect(screen.getByRole('tab', { name: '7d' })).toHaveAttribute('data-state', 'active');

    state.preferencesLoading = false;
    state.preferences.default_time_range = '4';
    view.rerender(page());

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '7d' })).toHaveAttribute('data-state', 'active');
    });
    expect(screen.getByRole('tab', { name: '4h' })).toHaveAttribute('data-state', 'inactive');
    expect(enabledHours(state.telemetryCalls)).not.toContain(4);
    expect(enabledHours(state.telemetryCalls)).toContain(168);
  });

  it('keeps a manual range when the saved preference changes after load', async () => {
    state.preferencesLoading = false;
    state.preferences.default_time_range = '4';
    const view = render(page());

    expect(screen.getByRole('tab', { name: '4h' })).toHaveAttribute('data-state', 'active');

    selectRange('7d');
    expect(screen.getByRole('tab', { name: '7d' })).toHaveAttribute('data-state', 'active');

    state.preferences.default_time_range = '1';
    view.rerender(page());

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '7d' })).toHaveAttribute('data-state', 'active');
    });
    expect(screen.getByRole('tab', { name: '1h' })).toHaveAttribute('data-state', 'inactive');
    expect(enabledHours(state.telemetryCalls)).not.toContain(1);
  });
});
