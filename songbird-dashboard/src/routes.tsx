import type { ReactElement } from 'react';
import { Route, Routes } from 'react-router-dom';
import { Alerts } from '@/pages/Alerts';
import { Analytics } from '@/pages/Analytics';
import { Commands } from '@/pages/Commands';
import { Dashboard } from '@/pages/Dashboard';
import { DeviceDetail } from '@/pages/DeviceDetail';
import { Devices } from '@/pages/Devices';
import { Map } from '@/pages/Map';
import { NotFoundPage, PublicNotFoundPage } from '@/pages/NotFound';
import { PublicDeviceView } from '@/pages/PublicDeviceView';
import { Settings } from '@/pages/Settings';

/**
 * Top-level switch. Public URLs stay outside the signed-in shell. Everything
 * else is rendered by `shell` (the authenticator plus the dashboard routes).
 */
export function AppRoutes({
  mapboxToken,
  shell,
}: {
  mapboxToken: string;
  shell: ReactElement;
}) {
  return (
    <Routes>
      <Route
        path="/public/device/:serialNumber"
        element={<PublicDeviceView mapboxToken={mapboxToken} />}
      />
      <Route path="/public/*" element={<PublicNotFoundPage />} />
      <Route path="/*" element={shell} />
    </Routes>
  );
}

/** Signed-in pages. The catch-all renders inside `layout`, so the nav stays up. */
export function DashboardRoutes({
  layout,
  mapboxToken,
  notehubProjectUID,
  selectedFleet,
}: {
  layout: ReactElement;
  mapboxToken: string;
  notehubProjectUID: string;
  selectedFleet: string;
}) {
  return (
    <Routes>
      <Route element={layout}>
        <Route
          index
          element={<Dashboard mapboxToken={mapboxToken} selectedFleet={selectedFleet} />}
        />
        <Route path="/devices" element={<Devices />} />
        <Route
          path="/devices/:serialNumber"
          element={
            <DeviceDetail mapboxToken={mapboxToken} notehubProjectUID={notehubProjectUID} />
          }
        />
        <Route
          path="/map"
          element={<Map mapboxToken={mapboxToken} selectedFleet={selectedFleet} />}
        />
        <Route path="/alerts" element={<Alerts />} />
        <Route path="/commands" element={<Commands />} />
        <Route path="/analytics" element={<Analytics mapboxToken={mapboxToken} />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
