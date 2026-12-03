import { useState, useMemo, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Search,
  ChevronUp,
  ChevronDown,
  Battery,
  BatteryFull,
  BatteryCharging,
  Thermometer,
  MapPin,
  AlertTriangle,
  Satellite,
  Radio,
  Lock,
  Merge,
  ArrowRight,
} from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { DeviceStatus } from '@/components/devices/DeviceStatus';
import { MergeDevicesDialog } from '@/components/devices/MergeDevicesDialog';
import { useDevices } from '@/hooks/useDevices';
import { useActiveAlerts } from '@/hooks/useAlerts';
import { useNotehubFleets } from '@/hooks/useSettings';
import { useIsAdmin, useIsViewerOnly } from '@/hooks/useAuth';
import { usePreferences } from '@/contexts/usePreferences';
import { scopeAlertsToDevices } from '@/lib/alertFleetScope';
import {
  formatTemperature,
  formatBattery,
  formatMode,
  formatRelativeTime,
} from '@/utils/formatters';
import type { Alert, Device, LocationSource, NotehubFleet } from '@/types';

type SortField = 'name' | 'serial_number' | 'owner' | 'status' | 'temperature' | 'battery' | 'last_seen';
type SortDirection = 'asc' | 'desc';

function getLocationSourceInfo(source?: LocationSource | string) {
  switch (source) {
    case 'gps':
      return { label: 'GPS', icon: Satellite, color: 'text-green-600' };
    case 'cell':
    case 'tower':
      return { label: 'Cell', icon: Radio, color: 'text-blue-600' };
    case 'wifi':
      return { label: 'Wi-Fi', icon: Radio, color: 'text-purple-600' };
    case 'triangulation':
    case 'triangulated':
      return { label: 'Tri', icon: Radio, color: 'text-orange-600' };
    default:
      return null;
  }
}

const EMPTY_DEVICES: Device[] = [];
const EMPTY_ALERTS: Alert[] = [];
const EMPTY_NOTEHUB_FLEETS: NotehubFleet[] = [];

export function Devices() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { preferences } = usePreferences();
  const tempUnit = preferences.temp_unit === 'fahrenheit' ? 'F' : 'C';

  const { data: devicesData, isLoading } = useDevices();
  const { data: alertsData } = useActiveAlerts();
  const { data: notehubFleetsData } = useNotehubFleets();
  const { isAdmin } = useIsAdmin();
  const { isViewerOnly } = useIsViewerOnly();
  const showOwner = !isViewerOnly;

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [fleetFilter, setFleetFilter] = useState<string>('all');

  // Read initial filter from URL params
  useEffect(() => {
    const status = searchParams.get('status');
    if (status) {
      setStatusFilter(status);
      // Clear the URL param after applying
      searchParams.delete('status');
      setSearchParams(searchParams, { replace: true });
    }
  }, [searchParams, setSearchParams]);
  const [sortField, setSortField] = useState<SortField>('last_seen');
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc');
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);

  const devices = devicesData?.devices ?? EMPTY_DEVICES;
  const activeAlerts = alertsData?.alerts ?? EMPTY_ALERTS;
  const notehubFleets = notehubFleetsData ?? EMPTY_NOTEHUB_FLEETS;

  // Build fleet list from Notehub API and device data
  const fleets = useMemo(() => {
    const fleetMap: Record<string, string> = {};
    // Add fleets from Notehub API
    for (const fleet of notehubFleets) {
      fleetMap[fleet.uid] = fleet.name;
    }
    // Add any additional fleets from devices (fallback)
    for (const device of devices) {
      const fleetId = (device as any).fleet || device.fleet_uid;
      if (fleetId && !fleetMap[fleetId]) {
        fleetMap[fleetId] = device.fleet_name || fleetId;
      }
    }
    return Object.entries(fleetMap).map(([uid, name]) => ({ uid, name }));
  }, [notehubFleets, devices]);

  // Build alert counts by device
  const alertsByDevice = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const alert of activeAlerts) {
      counts[alert.device_uid] = (counts[alert.device_uid] || 0) + 1;
    }
    return counts;
  }, [activeAlerts]);

  // Filter and sort devices
  const filteredDevices = useMemo(() => {
    let result = [...devices];

    // Search filter
    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      result = result.filter(
        (d) =>
          d.name?.toLowerCase().includes(query) ||
          d.serial_number?.toLowerCase().includes(query) ||
          d.device_uid.toLowerCase().includes(query) ||
          (showOwner && (
            d.assigned_to_name?.toLowerCase().includes(query) ||
            d.assigned_to?.toLowerCase().includes(query)
          )) ||
          d.location_name?.toLowerCase().includes(query)
      );
    }

    // Status filter
    if (statusFilter !== 'all') {
      if (statusFilter === 'lowBattery') {
        result = result.filter((d) => d.voltage && d.voltage < 3.4);
      } else {
        result = result.filter((d) => d.status === statusFilter);
      }
    }

    // Fleet filter
    if (fleetFilter !== 'all') {
      result = result.filter((d) => {
        const fleetId = (d as any).fleet || d.fleet_uid;
        return fleetId === fleetFilter;
      });
    }

    // Sort
    result.sort((a, b) => {
      let comparison = 0;

      switch (sortField) {
        case 'name': {
          const nameA = a.name || a.serial_number || a.device_uid;
          const nameB = b.name || b.serial_number || b.device_uid;
          comparison = nameA.localeCompare(nameB);
          break;
        }
        case 'serial_number':
          comparison = (a.serial_number || a.device_uid).localeCompare(b.serial_number || b.device_uid);
          break;
        case 'owner': {
          if (!showOwner) break;
          const ownerA = a.assigned_to_name || a.assigned_to || '';
          const ownerB = b.assigned_to_name || b.assigned_to || '';
          comparison = ownerA.localeCompare(ownerB);
          break;
        }
        case 'status':
          comparison = (a.status || '').localeCompare(b.status || '');
          break;
        case 'temperature':
          comparison = (a.temperature || 0) - (b.temperature || 0);
          break;
        case 'battery':
          comparison = (a.voltage || 0) - (b.voltage || 0);
          break;
        case 'last_seen': {
          const timeA = a.last_seen ? new Date(a.last_seen).getTime() : 0;
          const timeB = b.last_seen ? new Date(b.last_seen).getTime() : 0;
          // Oldest first, like the other columns. desc flips this to newest first.
          // A missing last_seen is epoch 0, so it stays at the old end.
          comparison = timeA - timeB;
          break;
        }
      }

      return sortDirection === 'asc' ? comparison : -comparison;
    });

    return result;
  }, [devices, searchQuery, statusFilter, fleetFilter, sortField, sortDirection, showOwner]);

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  const SortIcon = ({ field }: { field: SortField }) => {
    if (sortField !== field) return null;
    return sortDirection === 'asc' ? (
      <ChevronUp className="h-4 w-4 inline ml-1" />
    ) : (
      <ChevronDown className="h-4 w-4 inline ml-1" />
    );
  };

  const handleRowClick = (serialNumber: string) => {
    navigate(`/devices/${serialNumber}`);
  };

  // Stats. "devices with alerts" is distinct devices in this list, not the
  // number of alert records and not a device_uid that has no device row.
  const onlineCount = devices.filter((d) => d.status === 'online').length;
  const offlineCount = devices.filter((d) => d.status === 'offline').length;
  const devicesWithAlerts = useMemo(
    () => scopeAlertsToDevices(activeAlerts, devices, false).devicesWithAlerts,
    [activeAlerts, devices]
  );

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold">Devices</h1>
          <p className="text-muted-foreground mt-1">
            {devices.length} device{devices.length !== 1 ? 's' : ''} total
            {' '}&bull;{' '}
            <span className="text-green-600">{onlineCount} online</span>
            {' '}&bull;{' '}
            <span className="text-red-600">{offlineCount} offline</span>
            {devicesWithAlerts > 0 && (
              <>
                {' '}&bull;{' '}
                <span className="text-orange-600">
                  {devicesWithAlerts} device{devicesWithAlerts !== 1 ? 's' : ''} with alerts
                </span>
              </>
            )}
          </p>
        </div>
        {isAdmin && devices.length >= 2 && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setMergeDialogOpen(true)}
          >
            <Merge className="h-4 w-4 mr-2" />
            Merge Devices
          </Button>
        )}
      </div>

      {/* Filters */}
      <div className="flex flex-wrap gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Search devices..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9"
          />
        </div>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-[140px]">
            <SelectValue placeholder="Status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Status</SelectItem>
            <SelectItem value="online">Online</SelectItem>
            <SelectItem value="offline">Offline</SelectItem>
            <SelectItem value="lowBattery">Low Battery</SelectItem>
          </SelectContent>
        </Select>
        <Select
          value={fleetFilter}
          onValueChange={setFleetFilter}
          disabled={fleets.length === 0}
        >
          <SelectTrigger className="w-[150px]">
            <SelectValue placeholder="Fleet" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Fleets</SelectItem>
            {fleets.map((fleet) => (
              <SelectItem key={fleet.uid} value={fleet.uid}>
                {fleet.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={`${showOwner || sortField !== 'owner' ? sortField : 'last_seen'}:${sortDirection}`}
          onValueChange={(val) => {
            const [field, dir] = val.split(':') as [SortField, SortDirection];
            setSortField(field);
            setSortDirection(dir);
          }}
        >
          <SelectTrigger className="w-[170px] sm:hidden">
            <SelectValue placeholder="Sort by" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="last_seen:desc">Last Activity ↓</SelectItem>
            <SelectItem value="last_seen:asc">Last Activity ↑</SelectItem>
            <SelectItem value="name:asc">Device Name A–Z</SelectItem>
            <SelectItem value="name:desc">Device Name Z–A</SelectItem>
            <SelectItem value="serial_number:asc">Serial Number A–Z</SelectItem>
            <SelectItem value="serial_number:desc">Serial Number Z–A</SelectItem>
            {showOwner && <SelectItem value="owner:asc">Owner A–Z</SelectItem>}
            {showOwner && <SelectItem value="owner:desc">Owner Z–A</SelectItem>}
            <SelectItem value="status:asc">Status A–Z</SelectItem>
            <SelectItem value="temperature:desc">Temp High–Low</SelectItem>
            <SelectItem value="temperature:asc">Temp Low–High</SelectItem>
            <SelectItem value="battery:desc">Battery High–Low</SelectItem>
            <SelectItem value="battery:asc">Battery Low–High</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {/* Mobile Card View */}
      <div className="sm:hidden space-y-3">
        {isLoading ? (
          [...Array(3)].map((_, i) => (
            <div key={i} className="border rounded-lg p-4">
              <div className="h-20 bg-muted animate-pulse rounded" />
            </div>
          ))
        ) : filteredDevices.length === 0 ? (
          <div className="text-center py-8 text-muted-foreground border rounded-lg">
            {searchQuery || statusFilter !== 'all' || fleetFilter !== 'all'
              ? 'No devices match your filters'
              : 'No devices found'}
          </div>
        ) : (
          filteredDevices.map((device) => {
            const battery = formatBattery(device.voltage);
            const alertCount = alertsByDevice[device.device_uid] || 0;
            const sourceInfo = getLocationSourceInfo(device.location_source);

            return (
              <div
                key={device.device_uid}
                className="border rounded-lg p-4 cursor-pointer hover:bg-muted/50 active:bg-muted transition-colors"
                onClick={() => handleRowClick(device.serial_number)}
              >
                {/* Header row: Name + Status */}
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div className="flex items-center gap-2 min-w-0">
                    {device.usb_powered ? (
                      <BatteryCharging className="h-4 w-4 text-blue-500 flex-shrink-0" />
                    ) : (
                      <BatteryFull className="h-4 w-4 text-green-500 flex-shrink-0" />
                    )}
                    <span className="font-medium truncate">
                      {device.name || device.serial_number || device.device_uid}
                    </span>
                    {alertCount > 0 && (
                      <Badge variant="destructive" className="gap-1 text-xs flex-shrink-0">
                        <AlertTriangle className="h-3 w-3" />
                        {alertCount}
                      </Badge>
                    )}
                  </div>
                  <DeviceStatus status={device.status} />
                </div>

                {/* Assigned to + Mode. Viewers do not see assignee identity. */}
                <div className="text-sm text-muted-foreground mb-3">
                  {showOwner && (device.assigned_to_name || device.assigned_to || (
                    <span className="italic">Unassigned</span>
                  ))}
                  {device.mode && (
                    <Badge
                      variant={device.transit_locked || device.demo_locked ? "default" : "outline"}
                      className={`ml-2 text-xs ${
                        device.transit_locked
                          ? "gap-1 bg-amber-500 hover:bg-amber-600"
                          : device.demo_locked
                          ? "gap-1 bg-green-500 hover:bg-green-600"
                          : ""
                      }`}
                    >
                      {(device.transit_locked || device.demo_locked) && <Lock className="h-2.5 w-2.5" />}
                      {formatMode(device.mode)}
                    </Badge>
                  )}
                  {device.pending_mode && device.pending_mode !== device.mode && (
                    <Badge variant="outline" className="ml-1 text-xs gap-1 border-blue-300 bg-blue-50 text-blue-700 animate-pulse">
                      <ArrowRight className="h-2.5 w-2.5" />
                      {formatMode(device.pending_mode)}
                    </Badge>
                  )}
                </div>

                {/* Stats row */}
                <div className="flex items-center justify-between text-sm">
                  <div className="flex items-center gap-4">
                    {/* Temperature */}
                    <div className="flex items-center gap-1">
                      <Thermometer className="h-3.5 w-3.5 text-muted-foreground" />
                      <span className={device.temperature && device.temperature > 35 ? 'text-orange-600 font-medium' : ''}>
                        {formatTemperature(device.temperature, tempUnit)}
                      </span>
                    </div>

                    {/* Battery */}
                    <div className="flex items-center gap-1">
                      <Battery
                        className={`h-3.5 w-3.5 ${
                          battery.level === 'critical'
                            ? 'text-red-500'
                            : battery.level === 'low'
                            ? 'text-yellow-500'
                            : 'text-green-500'
                        }`}
                      />
                      <span
                        className={
                          battery.level === 'critical'
                            ? 'text-red-600 font-medium'
                            : battery.level === 'low'
                            ? 'text-yellow-600'
                            : ''
                        }
                      >
                        {battery.percentage}%
                      </span>
                    </div>

                    {/* Location source */}
                    {sourceInfo && (
                      <div className={`flex items-center gap-1 ${sourceInfo.color}`}>
                        <sourceInfo.icon className="h-3.5 w-3.5" />
                        <span className="text-xs">{sourceInfo.label}</span>
                      </div>
                    )}
                  </div>

                  {/* Last seen */}
                  <span className="text-muted-foreground">
                    {device.last_seen ? formatRelativeTime(device.last_seen) : 'Never'}
                  </span>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Desktop Table View */}
      <div className="hidden sm:block border rounded-lg">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead
                className="cursor-pointer hover:bg-muted/50"
                onClick={() => handleSort('name')}
              >
                Device
                <SortIcon field="name" />
              </TableHead>
              <TableHead
                className="cursor-pointer hover:bg-muted/50"
                onClick={() => handleSort('serial_number')}
              >
                Serial #
                <SortIcon field="serial_number" />
              </TableHead>
              {showOwner && (
                <TableHead
                  className="cursor-pointer hover:bg-muted/50"
                  onClick={() => handleSort('owner')}
                >
                  Owner
                  <SortIcon field="owner" />
                </TableHead>
              )}
              <TableHead
                className="cursor-pointer hover:bg-muted/50"
                onClick={() => handleSort('status')}
              >
                Status
                <SortIcon field="status" />
              </TableHead>
              <TableHead>Location</TableHead>
              <TableHead
                className="cursor-pointer hover:bg-muted/50"
                onClick={() => handleSort('temperature')}
              >
                <Thermometer className="h-4 w-4 inline mr-1" />
                Temp
                <SortIcon field="temperature" />
              </TableHead>
              <TableHead
                className="cursor-pointer hover:bg-muted/50"
                onClick={() => handleSort('battery')}
              >
                <Battery className="h-4 w-4 inline mr-1" />
                Battery
                <SortIcon field="battery" />
              </TableHead>
              <TableHead
                className="cursor-pointer hover:bg-muted/50"
                onClick={() => handleSort('last_seen')}
              >
                Last Seen
                <SortIcon field="last_seen" />
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              [...Array(5)].map((_, i) => (
                <TableRow key={i}>
                  <TableCell colSpan={showOwner ? 8 : 7}>
                    <div className="h-12 bg-muted animate-pulse rounded" />
                  </TableCell>
                </TableRow>
              ))
            ) : filteredDevices.length === 0 ? (
              <TableRow>
                <TableCell colSpan={showOwner ? 8 : 7} className="text-center py-8 text-muted-foreground">
                  {searchQuery || statusFilter !== 'all' || fleetFilter !== 'all'
                    ? 'No devices match your filters'
                    : 'No devices found'}
                </TableCell>
              </TableRow>
            ) : (
              filteredDevices.map((device) => {
                const battery = formatBattery(device.voltage);
                const alertCount = alertsByDevice[device.device_uid] || 0;
                const sourceInfo = getLocationSourceInfo(device.location_source);

                return (
                  <TableRow
                    key={device.device_uid}
                    className="cursor-pointer hover:bg-muted/50"
                    onClick={() => handleRowClick(device.serial_number)}
                  >
                    <TableCell>
                      <div className="flex items-center gap-2">
                        {device.usb_powered ? (
                          <span title="USB Powered"><BatteryCharging className="h-4 w-4 text-blue-500 flex-shrink-0" /></span>
                        ) : (
                          <span title="Battery Powered"><BatteryFull className="h-4 w-4 text-green-500 flex-shrink-0" /></span>
                        )}
                        <div>
                          <div className="font-medium flex items-center gap-2">
                            {device.name || device.serial_number || device.device_uid}
                            {alertCount > 0 && (
                              <Badge variant="destructive" className="gap-1 text-xs">
                                <AlertTriangle className="h-3 w-3" />
                                {alertCount}
                              </Badge>
                            )}
                          </div>
                          {device.mode && (
                            <div className="flex items-center gap-1 mt-0.5">
                              <Badge
                                variant={device.transit_locked || device.demo_locked ? "default" : "outline"}
                                className={`text-xs ${
                                  device.transit_locked
                                    ? "gap-1 bg-amber-500 hover:bg-amber-600"
                                    : device.demo_locked
                                    ? "gap-1 bg-green-500 hover:bg-green-600"
                                    : ""
                                }`}
                              >
                                {(device.transit_locked || device.demo_locked) && <Lock className="h-2.5 w-2.5" />}
                                {formatMode(device.mode)}
                              </Badge>
                              {device.pending_mode && device.pending_mode !== device.mode && (
                                <Badge variant="outline" className="text-xs gap-1 border-blue-300 bg-blue-50 text-blue-700 animate-pulse">
                                  <ArrowRight className="h-2.5 w-2.5" />
                                  {formatMode(device.pending_mode)}
                                </Badge>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      <span className="text-sm text-muted-foreground font-mono">
                        {device.serial_number || '—'}
                      </span>
                    </TableCell>
                    {showOwner && (
                      <TableCell>
                        <span className="text-sm">
                          {device.assigned_to_name || device.assigned_to || (
                            <span className="text-muted-foreground italic">Unassigned</span>
                          )}
                        </span>
                      </TableCell>
                    )}
                    <TableCell>
                      <DeviceStatus status={device.status} />
                    </TableCell>
                    <TableCell>
                      {device.latitude && device.longitude ? (
                        <div className="flex items-center gap-1.5">
                          <MapPin className="h-3.5 w-3.5 text-muted-foreground flex-shrink-0" />
                          <div>
                            <div className="text-sm truncate max-w-[150px]">
                              {device.location_name ||
                                `${device.latitude.toFixed(3)}, ${device.longitude.toFixed(3)}`}
                            </div>
                            {sourceInfo && (
                              <div className={`flex items-center gap-1 ${sourceInfo.color}`}>
                                <sourceInfo.icon className="h-3 w-3" />
                                <span className="text-xs">{sourceInfo.label}</span>
                              </div>
                            )}
                          </div>
                        </div>
                      ) : (
                        <span className="text-muted-foreground text-sm">No location</span>
                      )}
                    </TableCell>
                    <TableCell>
                      <span className={device.temperature && device.temperature > 35 ? 'text-orange-600 font-medium' : ''}>
                        {formatTemperature(device.temperature, tempUnit)}
                      </span>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1.5">
                        <Battery
                          className={`h-4 w-4 ${
                            battery.level === 'critical'
                              ? 'text-red-500'
                              : battery.level === 'low'
                              ? 'text-yellow-500'
                              : 'text-green-500'
                          }`}
                        />
                        <span
                          className={
                            battery.level === 'critical'
                              ? 'text-red-600 font-medium'
                              : battery.level === 'low'
                              ? 'text-yellow-600'
                              : ''
                          }
                        >
                          {battery.percentage}%
                        </span>
                      </div>
                    </TableCell>
                    <TableCell>
                      {device.last_seen ? (
                        <span className="text-sm text-muted-foreground">
                          {formatRelativeTime(device.last_seen)}
                        </span>
                      ) : (
                        <span className="text-sm text-muted-foreground">Never</span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      {/* Results count */}
      {!isLoading && filteredDevices.length > 0 && (
        <p className="text-sm text-muted-foreground text-center">
          Showing {filteredDevices.length} of {devices.length} devices
        </p>
      )}

      {/* Merge Devices Dialog (Admin only) */}
      <MergeDevicesDialog
        open={mergeDialogOpen}
        onOpenChange={setMergeDialogOpen}
        devices={devices}
      />
    </div>
  );
}
