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
    off: vi.fn((event: string, layerOrHandler: string | Listener, handler?: Listener) => {
      const fn = typeof layerOrHandler === 'function' ? layerOrHandler : handler;
      const key = typeof layerOrHandler === 'string' ? `${event}:${layerOrHandler}` : event;
      const list = listeners[key];
      if (!list || !fn) return;
      const index = list.lastIndexOf(fn);
      if (index >= 0) list.splice(index, 1);
    }),
    getSource: (id: string) => sources[id],
    getLayer: (id: string) => layers[id],
    addSource: vi.fn((id: string, spec: { data: GeoJSON.FeatureCollection }) => {
      if (sources[id]) {
        throw new Error(`There is already a source with ID "${id}"`);
      }
      const entry = {
        data: spec.data,
        setData: (data: GeoJSON.FeatureCollection) => {
          entry.data = data;
        },
      };
      sources[id] = entry;
    }),
    addLayer: vi.fn((layer: { id: string }) => {
      if (layers[layer.id]) {
        throw new Error(`There is already a layer with ID "${layer.id}"`);
      }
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
    const appliedStyle = React.useRef<string | undefined>(undefined);
    React.useImperativeHandle(ref, () => ({
      getMap: () => harness.map,
      flyTo: harness.map.flyTo,
      fitBounds: harness.map.fitBounds,
    }));
    React.useEffect(() => {
      onLoad?.({ target: harness.map });
    }, [onLoad]);
    // react-map-gl puts the first mapStyle into the Map constructor and calls
    // setStyle only when the prop later changes.
    React.useEffect(() => {
      if (appliedStyle.current === undefined) {
        appliedStyle.current = mapStyle;
        return;
      }
      if (appliedStyle.current !== mapStyle) {
        appliedStyle.current = mapStyle;
        harness.map.setStyle(mapStyle);
      }
    }, [mapStyle]);
    return React.createElement('div', { 'data-testid': 'map', 'data-map-style': mapStyle }, children);
  });
  const empty = () => null;
  function Marker(props: { children?: React.ReactNode }) {
    React.useEffect(() => {
      harness.markerMounts.n += 1;
    }, []);
    return React.createElement('div', { 'data-testid': 'device-marker' }, props.children);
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

  it('fits when the match set changes, and not on later keystrokes or a cleared query', async () => {
    render(
      <MemoryRouter>
        <Map mapboxToken="pk.test" />
      </MemoryRouter>,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    harness.map.flyTo.mockClear();
    harness.map.fitBounds.mockClear();

    const search = screen.getByPlaceholderText('Search devices...');

    fireEvent.change(search, { target: { value: 'a' } });

    expect(markerFeatures().map((feature) => feature.properties?.id)).toEqual(['dev:alpha', 'dev:beta']);
    expect(harness.map.fitBounds).toHaveBeenCalledTimes(1);
    expect(harness.map.fitBounds).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ maxZoom: 14 }),
    );
    expect(harness.map.flyTo).not.toHaveBeenCalled();

    fireEvent.change(search, { target: { value: 'al' } });
    fireEvent.change(search, { target: { value: 'alp' } });
    fireEvent.change(search, { target: { value: 'alpha' } });

    expect(markerFeatures().map((feature) => feature.properties?.id)).toEqual(['dev:alpha']);
    expect(harness.map.flyTo).toHaveBeenCalledTimes(1);
    expect(harness.map.flyTo).toHaveBeenCalledWith(expect.objectContaining({
      center: [-97.74, 30.27],
      zoom: 12,
    }));
    expect(harness.map.fitBounds).toHaveBeenCalledTimes(1);

    harness.map.flyTo.mockClear();
    harness.map.fitBounds.mockClear();
    fireEvent.change(search, { target: { value: 'zzzz' } });

    expect(markerFeatures()).toEqual([]);
    expect(screen.queryAllByTestId('device-marker')).toHaveLength(0);
    expect(harness.map.flyTo).not.toHaveBeenCalled();
    expect(harness.map.fitBounds).not.toHaveBeenCalled();

    fireEvent.change(search, { target: { value: '' } });

    expect(markerFeatures().map((feature) => feature.properties?.id)).toEqual(['dev:alpha', 'dev:beta']);
    expect(screen.getAllByTestId('device-marker')).toHaveLength(2);
    expect(harness.map.flyTo).not.toHaveBeenCalled();
    expect(harness.map.fitBounds).not.toHaveBeenCalled();
  });

  it('keeps one style.load handler and one device layer across repeated style changes', () => {
    const view = render(
      <MemoryRouter>
        <Map mapboxToken="pk.test" />
      </MemoryRouter>,
    );

    expect(harness.map.listeners['style.load']).toHaveLength(1);

    for (const name of ['Streets', 'Satellite', 'Streets']) {
      fireEvent.click(screen.getByRole('button', { name }));
      act(() => {
        harness.map.emit('style.load');
      });
    }

    expect(harness.map.setStyle).toHaveBeenCalledTimes(3);
    expect(harness.map.listeners['style.load']).toHaveLength(1);
    expect(Object.keys(harness.map.layers)).toEqual(['songbird-device-markers']);
    expect(screen.getAllByTestId('device-marker')).toHaveLength(2);
    expect(markerFeatures().map((feature) => feature.properties?.id)).toEqual(['dev:alpha', 'dev:beta']);

    view.unmount();
    expect(harness.map.listeners['style.load'] ?? []).toHaveLength(0);
  });

  it('applies a preference that arrives after mount until the user picks a style', () => {
    harness.preferences.map_style = 'street';
    const view = render(
      <MemoryRouter>
        <Map mapboxToken="pk.test" />
      </MemoryRouter>,
    );

    harness.preferences.map_style = 'satellite';
    view.rerender(
      <MemoryRouter>
        <Map mapboxToken="pk.test" />
      </MemoryRouter>,
    );

    expect(harness.map.setStyle).toHaveBeenCalledTimes(1);
    expect(harness.map.setStyle).toHaveBeenCalledWith(MAP_STYLES.satellite);
    expect(screen.getByTestId('map')).toHaveAttribute('data-map-style', MAP_STYLES.satellite);

    fireEvent.click(screen.getByRole('button', { name: 'Streets' }));
    harness.map.setStyle.mockClear();

    // Move the saved preference onto the user's choice, then away from it.
    // The second change would call setStyle again if the toggle did not stick.
    harness.preferences.map_style = 'street';
    view.rerender(
      <MemoryRouter>
        <Map mapboxToken="pk.test" />
      </MemoryRouter>,
    );
    harness.preferences.map_style = 'satellite';
    view.rerender(
      <MemoryRouter>
        <Map mapboxToken="pk.test" />
      </MemoryRouter>,
    );

    expect(screen.getByTestId('map')).toHaveAttribute('data-map-style', MAP_STYLES.street);
    expect(harness.map.setStyle).not.toHaveBeenCalled();
  });
});

const trailPoint = { time: '2026-01-01T00:00:00Z', lat: 30.27, lon: -97.74 };

function currentLocationPin(): SVGElement {
  const pin = screen.getByTestId('device-marker').querySelector('svg');
  if (!(pin instanceof SVGElement)) {
    throw new Error('current location pin was not rendered');
  }
  return pin;
}

describe('device location map style', () => {
  it('opens on the saved map style', () => {
    harness.preferences.map_style = 'street';
    render(
      <LocationTrail
        locations={[trailPoint]}
        mapboxToken="pk.test"
      />,
    );

    expect(screen.getByTestId('map')).toHaveAttribute('data-map-style', MAP_STYLES.street);
  });

  it('renders the current pin red for an offline device', () => {
    render(
      <LocationTrail
        locations={[trailPoint]}
        status="offline"
        mapboxToken="pk.test"
      />,
    );

    const pin = currentLocationPin();
    expect(pin).toHaveClass('text-red-500');
    expect(pin).not.toHaveClass('text-green-500');
  });

  it('renders the current pin green for an online device', () => {
    render(
      <LocationTrail
        locations={[trailPoint]}
        status="online"
        mapboxToken="pk.test"
      />,
    );

    expect(currentLocationPin()).toHaveClass('text-green-500');
  });

  it('renders the current pin gray when status is missing', () => {
    render(
      <LocationTrail
        locations={[trailPoint]}
        mapboxToken="pk.test"
      />,
    );

    const pin = currentLocationPin();
    expect(pin).toHaveClass('text-gray-400');
    expect(pin).not.toHaveClass('text-green-500');
  });
});
