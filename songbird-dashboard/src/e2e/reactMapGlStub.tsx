/**
 * Stand-in for `react-map-gl`, installed only by the Vite dev server when
 * Playwright sets VITE_E2E_AUTH=1. Map pages render a plain div instead of
 * Mapbox GL, so the suite does not need WebGL, a Mapbox token, or tile traffic.
 * Production builds do not alias this module.
 */

import { forwardRef, useImperativeHandle, type CSSProperties, type ReactNode, type Ref } from 'react';

type MapHandle = {
  flyTo: () => void;
  fitBounds: () => void;
  easeTo: () => void;
  getMap: () => MapHandle;
};

const mapHandle: MapHandle = {
  flyTo: () => undefined,
  fitBounds: () => undefined,
  easeTo: () => undefined,
  getMap: () => mapHandle,
};

interface MapStubProps {
  children?: ReactNode;
  style?: CSSProperties;
}

const MapView = forwardRef(function MapView(props: MapStubProps, ref: Ref<MapHandle>) {
  useImperativeHandle(ref, () => mapHandle, []);
  return (
    <div data-testid="mapbox-stub" style={{ width: '100%', height: '100%', ...props.style }}>
      {props.children}
    </div>
  );
});

export default MapView;
export { MapView as Map };

export function Marker(props: { children?: ReactNode }) {
  return <div data-testid="map-marker">{props.children}</div>;
}

export function Popup(props: { children?: ReactNode }) {
  return <div>{props.children}</div>;
}

export function NavigationControl() {
  return null;
}

export function Source() {
  return null;
}

export function Layer() {
  return null;
}
