import type { Device } from '@/types';

export const DEVICE_MARKER_SOURCE_ID = 'songbird-devices';
export const DEVICE_MARKER_LAYER_ID = 'songbird-device-markers';

export interface DeviceMarkerClickEvent {
  features?: Array<{ properties?: { id?: string } | null } | null>;
  originalEvent?: { stopPropagation?: () => void };
}

type MarkerHandler = (event: DeviceMarkerClickEvent) => void;

export interface DeviceMarkerMap {
  getSource: (id: string) => { setData: (data: GeoJSON.FeatureCollection) => void } | undefined;
  getLayer: (id: string) => unknown;
  addSource: (id: string, source: { type: 'geojson'; data: GeoJSON.FeatureCollection }) => void;
  addLayer: (layer: {
    id: string;
    type: 'circle';
    source: string;
    paint: Record<string, unknown>;
  }) => void;
  on: (
    event: string,
    layerOrHandler: string | MarkerHandler | (() => void),
    handler?: MarkerHandler | (() => void),
  ) => void;
  off: (
    event: string,
    layerOrHandler: string | MarkerHandler | (() => void),
    handler?: MarkerHandler | (() => void),
  ) => void;
  getCanvas?: () => { style: { cursor: string } };
}

export function deviceFeatureCollection(
  devices: Device[],
  selectedId?: string | null,
): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: devices
      .filter((device) => device.latitude != null && device.longitude != null)
      .map((device) => ({
        type: 'Feature' as const,
        properties: {
          id: device.device_uid,
          status: device.status,
          selected: device.device_uid === selectedId,
        },
        geometry: {
          type: 'Point' as const,
          coordinates: [device.longitude as number, device.latitude as number],
        },
      })),
  };
}

/**
 * Add or update the fleet device layer. `setStyle` drops custom sources, so
 * callers invoke this again from `style.load`.
 */
export function syncDeviceMarkers(
  map: DeviceMarkerMap,
  devices: Device[],
  selectedId?: string | null,
) {
  const data = deviceFeatureCollection(devices, selectedId);
  const source = map.getSource(DEVICE_MARKER_SOURCE_ID);
  if (source) {
    source.setData(data);
  } else {
    map.addSource(DEVICE_MARKER_SOURCE_ID, { type: 'geojson', data });
  }

  if (!map.getLayer(DEVICE_MARKER_LAYER_ID)) {
    map.addLayer({
      id: DEVICE_MARKER_LAYER_ID,
      type: 'circle',
      source: DEVICE_MARKER_SOURCE_ID,
      paint: {
        // The visible pins are DOM markers. This layer is the same filtered
        // set, restored after setStyle wipes custom sources. Radius 0 keeps
        // it from drawing a second dot under each pin.
        'circle-radius': 0,
        'circle-opacity': 0,
        'circle-color': [
          'match',
          ['get', 'status'],
          'online',
          '#22c55e',
          'offline',
          '#ef4444',
          '#9ca3af',
        ],
      },
    });
  }
}
