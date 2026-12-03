import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Device } from '@/types';
import { MAP_STYLES } from '@/config/mapConfig';
import { DEVICE_MARKER_SOURCE_ID } from '@/components/maps/deviceMarkerLayer';
import { Map } from './Map';
import { LocationTrail } from '@/components/maps/LocationTrail';

type Listener = () => void;

const harness = vi.hoisted(() => {
  const listeners: Record<string, Listener[]> = {};
  const sources: Record<string, { data: GeoJSON.FeatureCollection; setData: (data: GeoJSON.FeatureCollection) => void }> = {};
  const layers: Record<string, unknown> = {};

  const map = {
    listeners,
    sources,
    layers,
    setStyle: vi.fn(() => {
      for (const key of Object.keys(sources)) delete sources[key];
      for (const key of Object.keys(layers)) delete layers[key];
    }),
    on: vi.fn((event: string, layerOrHandler: string | Listener, handler?: Listener) => {
      const fn = typeof layerOrHandler === 'function' ? layerOrHandler : handler;
      const key = typeof layerOrHandler === 'string' ? `${event}:${layerOrHandler}` : event;
      if (!fn) return;
      (listeners[key] ??= []).push(fn);
    }),
    off: vi.fn(),
    getSource: (id: string) => sources[id],
    getLayer: (id: string) => layers[id],
    addSource: vi.fn((id: string, spec: { data: GeoJSON.FeatureCollection }) => {
      const entry = {
        data: spec.data,
        setData: (data: GeoJSON.FeatureCollection) => {
          entry.data = data;
        },
      };
      sources[id] = entry;
    }),
    addLayer: vi.fn((layer: { id: string }) => {
      layers[layer.id] = layer;
    }),
    getCanvas: () => ({ style: { cursor: '' } }),
    flyTo: vi.fn(),
    fitBounds: vi.fn(),
    emit(event: string) {
      for (const fn of listeners[event] ?? []) fn();
    },
  };

  const preferences = { map_style: 'satellite' as 'street' | 'satellite' };
  const markerMounts = { n: 0 };

  return { map, preferences, markerMounts };
});

vi.mock('mapbox-gl', () => ({ default: {} }));

vi.mock('react-map-gl', async () => {
  const React = await import('react');
  const MapGL = React.forwardRef(function MapGL(
    props: { mapStyle?: string; onLoad?: (event: { target: typeof harness.map }) => void; children?: React.ReactNode },
    ref: React.Ref<{ getMap: () => typeof harness.map; flyTo: typeof harness.map.flyTo; fitBounds: typeof harness.map.fitBounds }>,
  ) {
    const { mapStyle, onLoad, children } = props;
    React.useImperativeHandle(ref, () => ({
      getMap: () => harness.map,
      flyTo: harness.map.flyTo,
      fitBounds: harness.map.fitBounds,
    }));
    React.useEffect(() => {
      onLoad?.({ target: harness.map });
    }, [onLoad]);
    return React.createElement('div', { 'data-testid': 'map', 'data-map-style': mapStyle }, children);
  });
  const empty = () => null;
  function Marker() {
    React.useEffect(() => {
      harness.markerMounts.n += 1;
    }, []);
    return React.createElement('div', { 'data-testid': 'device-marker' });
  }
  return {
    default: MapGL,
    Marker,
    Popup: empty,
    NavigationControl: empty,
    Source: empty,
    Layer: empty,
  };
});

vi.mock('@/contexts/usePreferences', () => ({
  usePreferences: () => ({
    preferences: {
      map_style: harness.preferences.map_style,
      temp_unit: 'celsius',
      time_format: '24h',
      default_time_range: '24',
      distance_unit: 'km',
    },
    isLoading: false,
  }),
}));

const devices: Device[] = [
  {
    serial_number: 'alpha-1',
    device_uid: 'dev:alpha',
    name: 'Alpha',
    status: 'online',
    mode: 'demo',
    latitude: 30.27,
    longitude: -97.74,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  {
    serial_number: 'beta-2',
    device_uid: 'dev:beta',
    name: 'Beta',
    status: 'offline',
    mode: 'transit',
    latitude: 40.71,
    longitude: -74.0,
    location_name: 'New York',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  {
    serial_number: 'gamma-3',
    device_uid: 'dev:gamma',
    name: 'Gamma',
    status: 'unknown',
    mode: 'storage',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
];

vi.mock('@/hooks/useDevices', () => ({
  useDevices: () => ({ data: { devices }, isLoading: false }),
}));

vi.mock('@/hooks/useSettings', () => ({
  useNotehubFleets: () => ({ data: [] }),
}));

vi.mock('@/hooks/useCommands', () => ({
  useSendPing: () => ({ mutate: vi.fn(), isPending: false }),
  useSendLocate: () => ({ mutate: vi.fn(), isPending: false }),
}));

function markerFeatures(): GeoJSON.Feature[] {
  return harness.map.sources[DEVICE_MARKER_SOURCE_ID]?.data.features ?? [];
}

function resetMap() {
  harness.map.setStyle.mockClear();
  harness.map.addSource.mockClear();
  harness.map.addLayer.mockClear();
  harness.map.flyTo.mockClear();
  harness.map.fitBounds.mockClear();
  harness.markerMounts.n = 0;
  harness.map.on.mockClear();
  for (const key of Object.keys(harness.map.listeners)) delete harness.map.listeners[key];
  for (const key of Object.keys(harness.map.sources)) delete harness.map.sources[key];
  for (const key of Object.keys(harness.map.layers)) delete harness.map.layers[key];
}

beforeEach(() => {
  harness.preferences.map_style = 'satellite';
  resetMap();
});

describe('Fleet map controls', () => {
  it('uses the saved map style, filters markers with search, and restores them after a style switch', () => {
    render(
      <MemoryRouter>
        <Map mapboxToken="pk.test" />
      </MemoryRouter>,
    );

    expect(screen.getByTestId('map')).toHaveAttribute('data-map-style', MAP_STYLES.satellite);
    expect(markerFeatures().map((feature) => feature.properties?.id)).toEqual(['dev:alpha', 'dev:beta']);

    fireEvent.change(screen.getByPlaceholderText('Search devices...'), { target: { value: 'beta' } });

    expect(markerFeatures().map((feature) => feature.properties?.id)).toEqual(['dev:beta']);
    expect(harness.map.flyTo).toHaveBeenCalledWith(expect.objectContaining({
      center: [-74, 40.71],
    }));

    const sourcesBeforeToggle = harness.map.addSource.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Streets' }));

    expect(harness.map.setStyle).toHaveBeenCalledWith(MAP_STYLES.street);
    expect(screen.getByTestId('map')).toHaveAttribute('data-map-style', MAP_STYLES.street);
    expect(screen.getAllByTestId('device-marker')).toHaveLength(1);
    const mountsBeforeReload = harness.markerMounts.n;

    act(() => {
      harness.map.emit('style.load');
    });

    expect(harness.map.addSource.mock.calls.length).toBeGreaterThan(sourcesBeforeToggle);
    expect(markerFeatures().map((feature) => feature.properties?.id)).toEqual(['dev:beta']);
    expect(harness.map.layers['songbird-device-markers']).toBeTruthy();
    expect(screen.getAllByTestId('device-marker')).toHaveLength(1);
    expect(harness.markerMounts.n).toBeGreaterThan(mountsBeforeReload);
  });
});

describe('device location map style', () => {
  it('opens on the saved map style', () => {
    harness.preferences.map_style = 'street';
    render(
      <LocationTrail
        locations={[{ time: '2026-01-01T00:00:00Z', lat: 30.27, lon: -97.74 }]}
        mapboxToken="pk.test"
      />,
    );

    expect(screen.getByTestId('map')).toHaveAttribute('data-map-style', MAP_STYLES.street);
  });
});
