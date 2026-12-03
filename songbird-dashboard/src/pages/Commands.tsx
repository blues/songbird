import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Terminal,
  Send,
  Clock,
  CheckCircle,
  XCircle,
  Loader2,
  AlertCircle,
  Bell,
  MapPin,
  Music,
  Trash2,
  Unlock,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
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
import { useAllCommands, useSendPing, useSendLocate, useSendPlayMelody, useDeleteCommand } from '@/hooks/useCommands';
import { useDevices } from '@/hooks/useDevices';
import { useCanSendCommands } from '@/hooks/useAuth';
import { formatRelativeTime } from '@/utils/formatters';
import { sendToDevicesResilient } from './sendToDevices';
import type { Command, CommandStatus, CommandType, Device } from '@/types';

const commandTypeLabels: Record<CommandType, string> = {
  ping: 'Ping',
  locate: 'Locate',
  play_melody: 'Play Melody',
  test_audio: 'Test Audio',
  set_volume: 'Set Volume',
  unlock: 'Unlock',
};

const commandTypeIcons: Record<CommandType, React.ReactNode> = {
  ping: <Bell className="h-4 w-4" />,
  locate: <MapPin className="h-4 w-4" />,
  play_melody: <Music className="h-4 w-4" />,
  test_audio: <Music className="h-4 w-4" />,
  set_volume: <Music className="h-4 w-4" />,
  unlock: <Unlock className="h-4 w-4" />,
};

function StatusBadge({ status }: { status: CommandStatus }) {
  switch (status) {
    case 'ok':
      return (
        <Badge variant="default" className="bg-green-500">
          <CheckCircle className="h-3 w-3 mr-1" />
          OK
        </Badge>
      );
    case 'error':
      return (
        <Badge variant="destructive">
          <XCircle className="h-3 w-3 mr-1" />
          Error
        </Badge>
      );
    case 'queued':
      return (
        <Badge variant="secondary">
          <Clock className="h-3 w-3 mr-1" />
          Queued
        </Badge>
      );
    case 'sent':
      return (
        <Badge variant="outline" className="border-blue-500 text-blue-500">
          <Loader2 className="h-3 w-3 mr-1 animate-spin" />
          Sent
        </Badge>
      );
    case 'ignored':
      return (
        <Badge variant="outline">
          <AlertCircle className="h-3 w-3 mr-1" />
          Ignored
        </Badge>
      );
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}

interface CommandRowProps {
  command: Command;
  deviceName?: string;
  serialNumber?: string;
  onDeviceClick: (serialNumber: string) => void;
  onDelete: (commandId: string, deviceUid: string) => void;
  isDeleting: boolean;
  canDelete: boolean;
}

function deviceOptionValue(device: Device): string | null {
  return device.device_uid || device.serial_number || null;
}

function deviceOptionLabel(device: Device): string {
  if (device.name) return device.name;
  if (device.serial_number) return device.serial_number;
  if (device.device_uid) return device.device_uid.slice(0, 12);
  return 'Unknown device';
}

/** Device ack text. Ingest stores it on `message`; `ack_message` is legacy. */
function commandAckText(command: Command): string {
  for (const value of [command.message, command.ack_message]) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return '-';
}

function CommandRow({ command, deviceName, serialNumber, onDeviceClick, onDelete, isDeleting, canDelete }: CommandRowProps) {
  const ackText = commandAckText(command);
  const uidLabel = command.device_uid
    ? `${command.device_uid.slice(0, 12)}...`
    : 'Unknown device';

  return (
    <TableRow>
      <TableCell>
        <div className="flex items-center gap-2">
          {command.cmd ? commandTypeIcons[command.cmd] : null}
          <span className="font-medium">{(command.cmd && commandTypeLabels[command.cmd]) || command.cmd || 'Unknown'}</span>
        </div>
      </TableCell>
      <TableCell>
        {serialNumber ? (
          <button
            onClick={() => onDeviceClick(serialNumber)}
            className="text-blue-500 hover:underline"
          >
            {deviceName || serialNumber}
          </button>
        ) : (
          <span className="text-muted-foreground">
            {deviceName || uidLabel}
          </span>
        )}
      </TableCell>
      <TableCell>
        <StatusBadge status={command.status} />
      </TableCell>
      <TableCell className="text-muted-foreground">
        <span className="inline-block max-w-xs truncate align-middle" title={ackText === '-' ? undefined : ackText}>
          {ackText}
        </span>
      </TableCell>
      <TableCell className="text-muted-foreground">
        {formatRelativeTime(command.created_at)}
      </TableCell>
      <TableCell>
        {canDelete && (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => onDelete(command.command_id, command.device_uid)}
            disabled={isDeleting}
            className="h-8 w-8 text-muted-foreground hover:text-destructive"
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        )}
      </TableCell>
    </TableRow>
  );
}

const melodies = [
  { value: 'connected', label: 'Connected' },
  { value: 'power_on', label: 'Power On' },
  { value: 'alert', label: 'Alert' },
  { value: 'ping', label: 'Ping' },
];

export function Commands() {
  const navigate = useNavigate();
  const [selectedDevice, setSelectedDevice] = useState<string>('all');
  const [commandType, setCommandType] = useState<CommandType>('ping');
  const [selectedMelody, setSelectedMelody] = useState('connected');
  const [targetDevice, setTargetDevice] = useState<string>('');
  const [sendResult, setSendResult] = useState<{ succeeded: number; failed: number } | null>(null);

  const { canSend: canSendCommands } = useCanSendCommands();
  const { data: devicesData } = useDevices();
  const { data: commandsData, isLoading, error } = useAllCommands(
    selectedDevice === 'all' ? undefined : selectedDevice
  );

  const pingMutation = useSendPing();
  const locateMutation = useSendLocate();
  const melodyMutation = useSendPlayMelody();
  const deleteMutation = useDeleteCommand();

  const devices = (Array.isArray(devicesData?.devices) ? devicesData.devices : []).filter(
    (device): device is Device => device != null
  );
  // Ack-only rows (and other partial records) must not be assumed to be a
  // dense array of fully populated commands. A single bad element used to
  // throw during render and blank the app.
  const commands = (Array.isArray(commandsData?.commands) ? commandsData.commands : []).filter(
    (command): command is Command => command != null
  );

  // Create maps for device names and serial numbers
  // deviceNameMap: shows device name if set, otherwise serial number
  // deviceSerialMap: maps device_uid to serial_number for navigation
  const deviceNameMap = new Map<string, string>();
  const deviceSerialMap = new Map<string, string>();
  devices.forEach((d: Device) => {
    if (!d.device_uid) return;
    // Prefer showing name, fall back to serial_number
    deviceNameMap.set(d.device_uid, d.name || d.serial_number);
    if (d.serial_number) {
      deviceSerialMap.set(d.device_uid, d.serial_number);
    }
  });

  const handleDeleteCommand = (commandId: string, deviceUid: string) => {
    const serialNumber = deviceSerialMap.get(deviceUid);
    if (serialNumber) {
      deleteMutation.mutate({ commandId, serialNumber });
    }
  };

  const handleDeviceClick = (serialNumber: string) => {
    navigate(`/devices/${serialNumber}`);
  };

  const isSending = pingMutation.isPending || locateMutation.isPending || melodyMutation.isPending;

  const handleSendCommand = async () => {
    setSendResult(null);
    const targets =
      !targetDevice || targetDevice === 'all'
        ? devices.map((d) => d.device_uid)
        : [targetDevice];

    // Send to each device independently: one failure must not abort the rest.
    const summary = await sendToDevicesResilient(targets, (uid) => sendToDevice(uid));
    setSendResult({ succeeded: summary.succeeded, failed: summary.failed });
  };

  const sendToDevice = async (deviceUid: string) => {
    const serialNumber = deviceSerialMap.get(deviceUid);
    if (!serialNumber) {
      throw new Error(`No serial number found for device: ${deviceUid}`);
    }
    switch (commandType) {
      case 'ping':
        await pingMutation.mutateAsync(serialNumber);
        break;
      case 'locate':
        await locateMutation.mutateAsync({ serialNumber, durationSec: 30 });
        break;
      case 'play_melody':
        await melodyMutation.mutateAsync({ serialNumber, melody: selectedMelody });
        break;
    }
  };

  // Stats
  const okCount = commands.filter((c) => c.status === 'ok').length;
  const pendingCount = commands.filter((c) => c.status === 'queued' || c.status === 'sent').length;
  const errorCount = commands.filter((c) => c.status === 'error').length;

  if (error) {
    return (
      <div className="text-center py-12">
        <Terminal className="h-12 w-12 text-red-500 mx-auto mb-4" />
        <h2 className="text-xl font-semibold mb-2">Error Loading Commands</h2>
        <p className="text-muted-foreground">
          {error instanceof Error ? error.message : 'Failed to load commands'}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Commands</h1>
        <p className="text-muted-foreground">
          Send commands and view command history across all devices
        </p>
      </div>

      {/* Stats Cards */}
      <div className="grid gap-4 grid-cols-2 md:grid-cols-4">
        <Card>
          <CardContent className="pt-6">
            <div className="text-center">
              <div className="text-3xl font-bold">{commands.length}</div>
              <div className="text-sm text-muted-foreground">Total Commands</div>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-6">
            <div className="text-center">
              <div className="text-3xl font-bold text-green-500">{okCount}</div>
              <div className="text-sm text-muted-foreground">Successful</div>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-6">
            <div className="text-center">
              <div className="text-3xl font-bold text-yellow-500">{pendingCount}</div>
              <div className="text-sm text-muted-foreground">Pending</div>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-6">
            <div className="text-center">
              <div className="text-3xl font-bold text-red-500">{errorCount}</div>
              <div className="text-sm text-muted-foreground">Failed</div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Send Command Panel - Only visible to non-Viewer roles */}
      {canSendCommands && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Send className="h-5 w-5" />
              Send Command
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap gap-4 items-end">
              <div className="space-y-2">
                <label className="text-sm font-medium">Target Device</label>
                <Select value={targetDevice} onValueChange={setTargetDevice}>
                  <SelectTrigger className="w-[200px]">
                    <SelectValue placeholder="Select device" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Devices ({devices.length})</SelectItem>
                    {devices.map((device: Device) => {
                      const value = deviceOptionValue(device);
                      if (!value) return null;
                      return (
                        <SelectItem key={value} value={value}>
                          {deviceOptionLabel(device)}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <label className="text-sm font-medium">Command</label>
                <Select value={commandType} onValueChange={(v) => setCommandType(v as CommandType)}>
                  <SelectTrigger className="w-[160px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ping">Ping</SelectItem>
                    <SelectItem value="locate">Locate</SelectItem>
                    <SelectItem value="play_melody">Play Melody</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {commandType === 'play_melody' && (
                <div className="space-y-2">
                  <label className="text-sm font-medium">Melody</label>
                  <Select value={selectedMelody} onValueChange={setSelectedMelody}>
                    <SelectTrigger className="w-[140px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {melodies.map((m) => (
                        <SelectItem key={m.value} value={m.value}>
                          {m.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              <Button
                onClick={handleSendCommand}
                disabled={!targetDevice || isSending}
              >
                {isSending ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    Sending...
                  </>
                ) : (
                  <>
                    <Send className="h-4 w-4 mr-2" />
                    Send Command
                  </>
                )}
              </Button>
            </div>
            {sendResult && (
              <p
                className={`mt-3 text-sm ${
                  sendResult.failed > 0 ? 'text-destructive' : 'text-green-600'
                }`}
              >
                {sendResult.failed === 0
                  ? `Command sent to ${sendResult.succeeded} device(s).`
                  : `Command sent to ${sendResult.succeeded} device(s); ${sendResult.failed} failed.`}
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {/* Filters and Command History */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="flex items-center gap-2">
              <Terminal className="h-5 w-5" />
              Command History
            </CardTitle>
            <Select value={selectedDevice} onValueChange={setSelectedDevice}>
              <SelectTrigger className="w-[200px]">
                <SelectValue placeholder="Filter by device" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Devices</SelectItem>
                {devices.map((device: Device) => {
                  const value = deviceOptionValue(device);
                  if (!value) return null;
                  return (
                    <SelectItem key={`filter-${value}`} value={value}>
                      {deviceOptionLabel(device)}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="space-y-4">
              {[1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="animate-pulse flex items-center gap-4">
                  <div className="h-4 bg-muted rounded w-24" />
                  <div className="h-4 bg-muted rounded w-32" />
                  <div className="h-4 bg-muted rounded w-16" />
                  <div className="h-4 bg-muted rounded w-20" />
                  <div className="h-4 bg-muted rounded w-24" />
                </div>
              ))}
            </div>
          ) : commands.length === 0 ? (
            <div className="text-center py-12">
              <Terminal className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
              <h3 className="text-lg font-semibold mb-2">No Commands Yet</h3>
              <p className="text-muted-foreground">
                Send a command to a device to see it appear here.
              </p>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Command</TableHead>
                  <TableHead>Device</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Message</TableHead>
                  <TableHead>Time</TableHead>
                  <TableHead className="w-12"></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {commands.map((command) => (
                  <CommandRow
                    key={command.command_id}
                    command={command}
                    deviceName={deviceNameMap.get(command.device_uid)}
                    serialNumber={command.serial_number || deviceSerialMap.get(command.device_uid)}
                    onDeviceClick={handleDeviceClick}
                    onDelete={handleDeleteCommand}
                    isDeleting={deleteMutation.isPending}
                    canDelete={canSendCommands}
                  />
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
