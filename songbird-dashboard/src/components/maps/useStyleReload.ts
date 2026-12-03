import { useCallback, useEffect, useRef, useState } from 'react';

interface StyleLoadMap {
  on: (event: 'style.load', handler: () => void) => void;
  off: (event: 'style.load', handler: () => void) => void;
}

/**
 * Bumps `styleEpoch` after each `style.load`. Map children keyed with it
 * remount, which re-adds sources, layers, and markers wiped by `setStyle`.
 */
export function useStyleReload(onMapLoad?: () => void) {
  const [styleEpoch, setStyleEpoch] = useState(0);
  const detach = useRef<(() => void) | null>(null);

  const onLoad = useCallback((event: { target: StyleLoadMap }) => {
    onMapLoad?.();
    const map = event.target;
    const reload = () => setStyleEpoch((epoch) => epoch + 1);
    map.on('style.load', reload);
    detach.current = () => map.off('style.load', reload);
  }, [onMapLoad]);

  useEffect(() => () => {
    detach.current?.();
  }, []);

  return { styleEpoch, onLoad };
}
