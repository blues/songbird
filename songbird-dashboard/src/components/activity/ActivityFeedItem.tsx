import { FirmwareMessage } from '@/components/firmware/FirmwareVersionLabel';
import { usePreferences } from '@/contexts/usePreferences';
import { displayDeviceName, formatActivityAlertMessage, type TemperatureUnit } from '@/lib/alertDisplay';
import { formatRelativeTime } from '@/utils/formatters';
import type { ActivityItem } from '@/types';

interface ActivityFeedItemProps {
  item: ActivityItem;
  onSelect: (deviceUid: string) => void;
}

export function ActivityFeedItem({ item, onSelect }: ActivityFeedItemProps) {
  const { preferences } = usePreferences();
  const tempUnit: TemperatureUnit = preferences.temp_unit === 'fahrenheit' ? 'F' : 'C';
  const device = displayDeviceName(item.device_name, item.device_uid);
  const message = formatActivityAlertMessage(item, tempUnit);

  return (
    <div
      className="flex items-start gap-3 cursor-pointer hover:bg-muted p-2 rounded-md -mx-2"
      onClick={() => onSelect(item.device_uid)}
    >
      <div className="text-lg">
        {item.type === 'alert' && '⚠️'}
        {item.type === 'health' && '💓'}
        {item.type === 'command' && '📡'}
        {item.type === 'journey' && '🗺️'}
        {item.type === 'mode_change' && '🔄'}
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium truncate" title={device.title}>{device.label}</p>
        <p className="text-xs text-muted-foreground break-words">
          <FirmwareMessage text={message} />
        </p>
        <p className="text-xs text-muted-foreground">{formatRelativeTime(item.timestamp)}</p>
      </div>
    </div>
  );
}
