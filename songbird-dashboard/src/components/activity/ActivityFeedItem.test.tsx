import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DEFAULT_PREFERENCES } from '@/config/preferences';
import { PreferencesContext } from '@/contexts/usePreferences';
import { ActivityFeedItem } from './ActivityFeedItem';
import type { ActivityItem } from '@/types';

const rawDict =
  "{'org':'Blues Inc.', 'product':'Songbird', 'version':'1.2.3', 'built':'Jan 1 2026', 'description':'Sales demo asset tracker'}";

function item(message: string): ActivityItem {
  return {
    id: 'health-1',
    type: 'health',
    device_uid: 'dev:860322068371289',
    device_name: 'Songbird 01',
    message,
    timestamp: '2026-12-01T15:00:00.000Z',
  };
}

describe('ActivityFeedItem', () => {
  it('does not render a raw firmware dict', () => {
    const { container } = render(
      <ActivityFeedItem
        item={item(`Firmware update: ${rawDict}`)}
        onSelect={vi.fn()}
      />,
    );

    expect(container.textContent).not.toContain('{');
    expect(screen.getByText('Firmware 1.2.3')).toBeInTheDocument();
    expect(container.textContent).toContain('Songbird · Jan 1 2026');
    expect(screen.getByTitle(/Blues Inc\./)).toBeInTheDocument();
    expect(container.textContent).toContain('Firmware update:');
  });

  it('leaves ordinary activity copy unchanged', () => {
    render(<ActivityFeedItem item={item('Journey started')} onSelect={vi.fn()} />);
    expect(screen.getByText('Journey started')).toBeInTheDocument();
    expect(screen.queryByText(/Firmware/)).not.toBeInTheDocument();
  });

  it('keeps prefix and suffix around a dict that contains an apostrophe', () => {
    const message =
      "Firmware update: {'org':'Blues Inc.'s', 'product':'Songbird', 'version':'1.2.3'} (applied)";
    const { container } = render(<ActivityFeedItem item={item(message)} onSelect={vi.fn()} />);

    expect(container.textContent).toContain('Firmware update:');
    expect(container.textContent).toContain('(applied)');
    expect(container.textContent).not.toContain('{');
    expect(screen.getByText('Firmware 1.2.3')).toBeInTheDocument();
    expect(screen.getByTitle(/Blues Inc\.'s/)).toBeInTheDocument();
  });

  it('renders markup in a firmware field as text', () => {
    const message =
      "Firmware update: {'org':'<img src=x onerror=alert(1)>', 'description':'<script>alert(1)</script>', 'version':'1.2.3'}";
    const { container } = render(<ActivityFeedItem item={item(message)} onSelect={vi.fn()} />);

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(screen.getByText('Firmware 1.2.3')).toBeInTheDocument();
    expect(screen.getByTitle(/<img src=x onerror=alert\(1\)>/)).toBeInTheDocument();
    expect(screen.getByTitle(/<script>alert\(1\)<\/script>/)).toBeInTheDocument();
  });

  it('shows hPa on a pressure-change activity row', () => {
    render(
      <ActivityFeedItem
        item={{
          id: 'alert-pressure',
          type: 'alert',
          device_uid: 'dev:1',
          device_name: 'Lobby Kit',
          message: 'Pressure change alert: 892.9',
          timestamp: '2026-12-01T15:00:00.000Z',
          data: { alert_type: 'pressure_change', value: 892.89, threshold: 10 },
        }}
        onSelect={vi.fn()}
      />,
    );

    expect(screen.getByText('Pressure 892.89 hPa changed by more than 10 hPa')).toBeInTheDocument();
    expect(screen.queryByText('Pressure change alert: 892.9')).not.toBeInTheDocument();
  });

  it('formats an alert in Fahrenheit and shortens a raw device uid', () => {
    render(
      <PreferencesContext.Provider
        value={{
          preferences: { ...DEFAULT_PREFERENCES, temp_unit: 'fahrenheit' },
          isLoading: false,
        }}
      >
        <ActivityFeedItem
          item={{
            id: 'alert-1',
            type: 'alert',
            device_uid: 'dev:868531061598350',
            device_name: 'dev:868531061598350',
            message: 'Temperature 22.0C exceeds 20.0C threshold',
            timestamp: '2026-12-01T15:00:00.000Z',
            data: { alert_type: 'temp_high', value: 22, threshold: 20 },
          }}
          onSelect={vi.fn()}
        />
      </PreferencesContext.Provider>,
    );

    expect(screen.getByText('Temperature 71.6°F exceeds 68.0°F threshold')).toBeInTheDocument();
    expect(screen.queryByText(/22\.0C/)).not.toBeInTheDocument();
    expect(screen.getByTitle('dev:868531061598350')).toHaveTextContent('...61598350');
  });
});
