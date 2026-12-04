import { useState, useEffect, useRef } from 'react';
import { Lock, Satellite, Wifi, Eye, EyeOff, Info } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Slider } from '@/components/ui/slider';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useDeviceConfig, useUpdateDeviceConfig, useSetDeviceWifi } from '@/hooks/useConfig';
import { useIsAdmin } from '@/hooks/useAuth';
import { useUserProfile } from '@/hooks/useUserProfile';
import { usePreferences } from '@/contexts/usePreferences';
import { formatMode } from '@/utils/formatters';
import type { DeviceConfig, OperatingMode, MotionSensitivity } from '@/types';
import { IntervalSliders } from '@/components/mode-intervals/IntervalSliders';
import { ModeIntervalPreset } from '@/components/mode-intervals/ModeIntervalPreset';
import {
  CUSTOM_INTERVALS_FIRMWARE_NOTE,
  gpsDisabledReason,
  intervalsForSave,
  operatingModeLabel,
  syncDisabledReason,
} from '@/components/mode-intervals/intervalControls';
import { isOperatingMode, modeShownInConfig, INTERVAL_PRESET_SUMMARY } from '@/components/mode-intervals/modeIntervals';
import { fwSupportsIntervals } from '@/utils/fwSupportsIntervals';

// Temperature conversion helpers
const celsiusToFahrenheit = (c: number) => Math.round((c * 9) / 5 + 32);
const fahrenheitToCelsius = (f: number) => Math.round(((f - 32) * 5) / 9);

interface ConfigPanelProps {
  serialNumber: string;
  assignedTo?: string; // Email of the user the device is assigned to
  pendingMode?: string | null;
  currentMode?: string;
  /**
   * Host firmware from the device record. The API field is `firmware_version`:
   * ingest parses `_session.qo` `firmware_host` and stores the version string.
   * 1.7.18 and newer (including `1.7.18-reva`) can edit intervals.
   */
  firmwareHost?: unknown;
  onClose?: () => void;
}

export function ConfigPanel({
  serialNumber,
  assignedTo,
  pendingMode,
  currentMode,
  firmwareHost,
  onClose,
}: ConfigPanelProps) {
  const { data: configData, isLoading } = useDeviceConfig(serialNumber);
  const updateConfig = useUpdateDeviceConfig();
  const setWifi = useSetDeviceWifi();
  const { isAdmin } = useIsAdmin();
  const { data: userProfile } = useUserProfile();
  const { preferences } = usePreferences();

  // Check if user can edit: Admin OR device is assigned to them
  const canEdit = isAdmin || (userProfile?.email && assignedTo === userProfile.email);

  // Check if current user is the device owner (for Wi-Fi section - only owners, not admins viewing others' devices)
  const isDeviceOwner = userProfile?.email && assignedTo === userProfile.email;

  // Temperature unit preference
  const useFahrenheit = preferences.temp_unit === 'fahrenheit';
  const tempUnit = useFahrenheit ? '°F' : '°C';

  // Convert display temperature based on preference
  const displayTemp = (celsius: number) => useFahrenheit ? celsiusToFahrenheit(celsius) : celsius;

  // Slider ranges based on unit
  const tempHighMin = useFahrenheit ? 68 : 20;   // 20°C = 68°F
  const tempHighMax = useFahrenheit ? 140 : 60;  // 60°C = 140°F
  const tempLowMin = useFahrenheit ? -4 : -20;   // -20°C = -4°F
  const tempLowMax = useFahrenheit ? 68 : 20;    // 20°C = 68°F

  const [localConfig, setLocalConfig] = useState<Partial<DeviceConfig>>({});
  const [hasChanges, setHasChanges] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const hasChangesRef = useRef(false);
  hasChangesRef.current = hasChanges;

  // Wi-Fi configuration state
  const [wifiSsid, setWifiSsid] = useState('');
  const [wifiPassword, setWifiPassword] = useState('');
  const [showWifiPassword, setShowWifiPassword] = useState(false);
  const [wifiSuccess, setWifiSuccess] = useState(false);

  // Initialize local config when data loads. A pending mode replaces the saved
  // mode so the select and the interval preset describe the same schedule.
  // Skip that reset once the user has edited: a device poll can clear
  // pending_mode while this dialog is still open.
  useEffect(() => {
    if (!configData?.config || hasChangesRef.current) {
      return;
    }
    const mode = modeShownInConfig({
      savedMode: configData.config.mode,
      pendingMode,
      currentMode,
    });
    setLocalConfig({ ...configData.config, mode });
    setHasChanges(false);
    setApplyError(null);
  }, [configData, pendingMode, currentMode]);

  const updateLocalConfig = <K extends keyof DeviceConfig>(
    key: K,
    value: DeviceConfig[K]
  ) => {
    setLocalConfig((prev) => ({ ...prev, [key]: value }));
    setHasChanges(true);
  };

  const selectedMode: OperatingMode = isOperatingMode(localConfig.mode)
    ? localConfig.mode
    : modeShownInConfig({
        savedMode: configData?.config?.mode,
        pendingMode,
        currentMode,
      });

  const supportsIntervals = fwSupportsIntervals(firmwareHost);
  const editable = Boolean(canEdit);
  const gpsReason = supportsIntervals ? gpsDisabledReason(selectedMode, editable) : null;
  const syncReason = supportsIntervals ? syncDisabledReason(selectedMode, editable) : null;

  const handleApply = () => {
    setApplyError(null);
    // Interval keys are sent only from sliders the user can edit: firmware
    // 1.7.18+ and a mode that applies that interval. Older firmware keeps
    // the legacy schedule, so those keys are left out of the Notehub update.
    const { gps_interval_min: gps, sync_interval_min: sync, ...rest } = localConfig;
    const config: Partial<DeviceConfig> = {
      ...rest,
      ...intervalsForSave({
        enabled: supportsIntervals,
        mode: selectedMode,
        gps,
        sync,
        respectMode: true,
      }),
    };
    updateConfig.mutate(
      { serialNumber, config },
      {
        onSuccess: () => {
          setHasChanges(false);
          onClose?.();
        },
        onError: (error) => {
          const message = error instanceof Error
            ? error.message
            : 'Failed to apply changes. Please try again.';
          setApplyError(message);
        },
      }
    );
  };

  if (isLoading) {
    return (
      <div className="py-8 text-center text-muted-foreground">
        Loading configuration...
      </div>
    );
  }

  return (
    <div className="space-y-6">
        {/* Read-only notice */}
        {!canEdit && (
          <div className="flex items-center gap-2 p-3 bg-muted rounded-lg text-sm text-muted-foreground">
            <Lock className="h-4 w-4" />
            <span>You can view this configuration but only the device owner or an admin can make changes.</span>
          </div>
        )}

        {/* Operating Mode */}
        <div className="space-y-2">
          <label className="text-sm font-medium">Operating Mode</label>
          <Select
            value={selectedMode}
            onValueChange={(value) =>
              updateLocalConfig('mode', value as OperatingMode)
            }
            disabled={!canEdit}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="demo">{operatingModeLabel('demo', supportsIntervals)}</SelectItem>
              <SelectItem value="transit">{operatingModeLabel('transit', supportsIntervals)}</SelectItem>
              <SelectItem value="storage">{operatingModeLabel('storage', supportsIntervals)}</SelectItem>
              <SelectItem value="sleep">{operatingModeLabel('sleep', supportsIntervals)}</SelectItem>
            </SelectContent>
          </Select>
          {pendingMode && pendingMode !== currentMode && (
            <div className="flex items-center gap-2 p-2 bg-blue-50 border border-blue-200 rounded-md text-xs text-blue-700">
              <Info className="h-3.5 w-3.5 flex-shrink-0" />
              <span>Mode change to "{formatMode(pendingMode as OperatingMode)}" is pending — waiting for device to sync</span>
            </div>
          )}
        </div>

        <div className="space-y-4 border-t pt-4">
          <div className="space-y-1">
            <h4 className="text-sm font-medium">Intervals</h4>
            {supportsIntervals ? (
              <p className="text-xs text-muted-foreground">
                1 to 1440 minutes. GPS applies in transit only, and sync applies in transit and storage. Unset, 0, or invalid keeps the legacy schedule.
              </p>
            ) : (
              <>
                <p className="text-xs text-muted-foreground">{INTERVAL_PRESET_SUMMARY}</p>
                <p className="text-xs text-muted-foreground">{CUSTOM_INTERVALS_FIRMWARE_NOTE}</p>
              </>
            )}
          </div>

          {supportsIntervals ? (
            <IntervalSliders
              gps={localConfig.gps_interval_min}
              sync={localConfig.sync_interval_min}
              gpsDisabled={gpsReason !== null}
              syncDisabled={syncReason !== null}
              gpsDisabledReason={gpsReason}
              syncDisabledReason={syncReason}
              onGpsChange={(minutes) => updateLocalConfig('gps_interval_min', minutes)}
              onSyncChange={(minutes) => updateLocalConfig('sync_interval_min', minutes)}
            />
          ) : (
            <ModeIntervalPreset mode={selectedMode} />
          )}
        </div>

        {/* Alert Thresholds */}
        <div className="space-y-4 border-t pt-4">
          <h4 className="text-sm font-medium">Alert Thresholds</h4>

          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <label className="text-sm text-muted-foreground">Temp High ({tempUnit})</label>
              <Slider
                value={[displayTemp(localConfig.temp_alert_high_c || 35)]}
                onValueChange={([value]) => {
                  // Convert back to Celsius for storage
                  const celsius = useFahrenheit ? fahrenheitToCelsius(value) : value;
                  updateLocalConfig('temp_alert_high_c', celsius);
                }}
                min={tempHighMin}
                max={tempHighMax}
                step={1}
                disabled={!canEdit}
              />
              <span className="text-xs">{displayTemp(localConfig.temp_alert_high_c || 35)}{tempUnit}</span>
            </div>

            <div className="space-y-2">
              <label className="text-sm text-muted-foreground">Temp Low ({tempUnit})</label>
              <Slider
                value={[displayTemp(localConfig.temp_alert_low_c || 0)]}
                onValueChange={([value]) => {
                  // Convert back to Celsius for storage
                  const celsius = useFahrenheit ? fahrenheitToCelsius(value) : value;
                  updateLocalConfig('temp_alert_low_c', celsius);
                }}
                min={tempLowMin}
                max={tempLowMax}
                step={1}
                disabled={!canEdit}
              />
              <span className="text-xs">{displayTemp(localConfig.temp_alert_low_c || 0)}{tempUnit}</span>
            </div>

            <div className="space-y-2">
              <label className="text-sm text-muted-foreground">Humidity High (%)</label>
              <Slider
                value={[localConfig.humidity_alert_high || 80]}
                onValueChange={([value]) =>
                  updateLocalConfig('humidity_alert_high', value)
                }
                min={50}
                max={100}
                step={5}
                disabled={!canEdit}
              />
              <span className="text-xs">{localConfig.humidity_alert_high || 80}%</span>
            </div>

            <div className="space-y-2">
              <label className="text-sm text-muted-foreground">Humidity Low (%)</label>
              <Slider
                value={[localConfig.humidity_alert_low || 20]}
                onValueChange={([value]) =>
                  updateLocalConfig('humidity_alert_low', value)
                }
                min={0}
                max={50}
                step={5}
                disabled={!canEdit}
              />
              <span className="text-xs">{localConfig.humidity_alert_low || 20}%</span>
            </div>
          </div>
        </div>

        {/* Audio Settings */}
        <div className="space-y-4 border-t pt-4">
          <h4 className="text-sm font-medium">Audio Settings</h4>

          <div className="flex items-center justify-between">
            <label className="text-sm">Audio Enabled</label>
            <Switch
              checked={localConfig.audio_enabled !== false}
              onCheckedChange={(checked) =>
                updateLocalConfig('audio_enabled', checked)
              }
              disabled={!canEdit}
            />
          </div>

          <div className="space-y-2">
            <div className="flex justify-between text-sm">
              <span>Volume</span>
              <span>{localConfig.audio_volume || 50}%</span>
            </div>
            <Slider
              value={[localConfig.audio_volume || 50]}
              onValueChange={([value]) =>
                updateLocalConfig('audio_volume', value)
              }
              min={0}
              max={100}
              step={10}
              disabled={!canEdit || localConfig.audio_enabled === false}
            />
          </div>

          <div className="flex items-center justify-between">
            <label className="text-sm">Alerts Only</label>
            <Switch
              checked={localConfig.audio_alerts_only === true}
              onCheckedChange={(checked) =>
                updateLocalConfig('audio_alerts_only', checked)
              }
              disabled={!canEdit || localConfig.audio_enabled === false}
            />
          </div>
        </div>

        {/* Motion Settings */}
        <div className="space-y-4 border-t pt-4">
          <h4 className="text-sm font-medium">Motion Settings</h4>

          <div className="space-y-2">
            <label className="text-sm text-muted-foreground">Sensitivity</label>
            <Select
              value={localConfig.motion_sensitivity || 'medium'}
              onValueChange={(value) =>
                updateLocalConfig('motion_sensitivity', value as MotionSensitivity)
              }
              disabled={!canEdit}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="low">Low</SelectItem>
                <SelectItem value="medium">Medium</SelectItem>
                <SelectItem value="high">High</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center justify-between">
            <label className="text-sm">Motion Wake Enabled</label>
            <Switch
              checked={localConfig.motion_wake_enabled !== false}
              onCheckedChange={(checked) =>
                updateLocalConfig('motion_wake_enabled', checked)
              }
              disabled={!canEdit}
            />
          </div>
        </div>

        {/* Other Settings */}
        <div className="space-y-4 border-t pt-4">
          <h4 className="text-sm font-medium">Other Settings</h4>

          <div className="flex items-center justify-between">
            <label className="text-sm">LED Enabled</label>
            <Switch
              checked={localConfig.led_enabled !== false}
              onCheckedChange={(checked) =>
                updateLocalConfig('led_enabled', checked)
              }
              disabled={!canEdit}
            />
          </div>

          <div className="flex items-center justify-between">
            <label className="text-sm">Debug Mode</label>
            <Switch
              checked={localConfig.debug_mode === true}
              onCheckedChange={(checked) =>
                updateLocalConfig('debug_mode', checked)
              }
              disabled={!canEdit}
            />
          </div>
        </div>

        {/* GPS Power Management */}
        <div className="space-y-4 border-t pt-4">
          <h4 className="text-sm font-medium flex items-center gap-2">
            <Satellite className="h-4 w-4" />
            GPS Power Management (Transit Mode)
          </h4>
          <p className="text-xs text-muted-foreground">
            When enabled, GPS is disabled after no signal is acquired within the timeout period
          </p>

          <div className="flex items-center justify-between">
            <label className="text-sm">GPS Power Management</label>
            <Switch
              checked={localConfig.gps_power_save_enabled !== false}
              onCheckedChange={(checked) =>
                updateLocalConfig('gps_power_save_enabled', checked)
              }
              disabled={!canEdit}
            />
          </div>

          <div className="space-y-2">
            <div className="flex justify-between text-sm">
              <span>Signal Timeout</span>
              <span>{localConfig.gps_signal_timeout_min || 15} min</span>
            </div>
            <Slider
              value={[localConfig.gps_signal_timeout_min || 15]}
              onValueChange={([value]) =>
                updateLocalConfig('gps_signal_timeout_min', value)
              }
              min={10}
              max={30}
              step={5}
              disabled={!canEdit || localConfig.gps_power_save_enabled === false}
            />
            <span className="text-xs text-muted-foreground">
              Time to wait for GPS signal before disabling GPS
            </span>
          </div>

          <div className="space-y-2">
            <div className="flex justify-between text-sm">
              <span>Retry Interval</span>
              <span>{localConfig.gps_retry_interval_min || 30} min</span>
            </div>
            <Slider
              value={[localConfig.gps_retry_interval_min || 30]}
              onValueChange={([value]) =>
                updateLocalConfig('gps_retry_interval_min', value)
              }
              min={5}
              max={120}
              step={5}
              disabled={!canEdit || localConfig.gps_power_save_enabled === false}
            />
            <span className="text-xs text-muted-foreground">
              Time between attempts to re-enable GPS after disabling
            </span>
          </div>
        </div>

        {/* Apply Button */}
        {canEdit && (
          <div className="border-t pt-4">
            <Button
              onClick={handleApply}
              disabled={!hasChanges || updateConfig.isPending}
              className="w-full"
            >
              {updateConfig.isPending ? 'Applying...' : 'Apply Changes'}
            </Button>
            {hasChanges && (
              <p className="text-xs text-muted-foreground text-center mt-2">
                Changes will take effect on next device sync
              </p>
            )}
            {applyError && (
              <p role="alert" className="text-xs text-red-600 text-center mt-2">
                {applyError}
              </p>
            )}
          </div>
        )}

        {/* Wi-Fi Configuration - Only visible to device owner */}
        {isDeviceOwner && (
          <div className="space-y-4 border-t pt-4">
            <h4 className="text-sm font-medium flex items-center gap-2">
              <Wifi className="h-4 w-4" />
              Wi-Fi Configuration
            </h4>
            <p className="text-xs text-muted-foreground">
              Configure Wi-Fi credentials for this device.
            </p>

            <div className="space-y-3">
              <div className="space-y-1">
                <label className="text-sm text-muted-foreground">Network Name (SSID)</label>
                <Input
                  type="text"
                  placeholder="Enter Wi-Fi network name"
                  value={wifiSsid}
                  onChange={(e) => {
                    setWifiSsid(e.target.value);
                    setWifiSuccess(false);
                  }}
                />
              </div>

              <div className="space-y-1">
                <label className="text-sm text-muted-foreground">Password</label>
                <div className="relative">
                  <Input
                    type={showWifiPassword ? 'text' : 'password'}
                    placeholder="Enter Wi-Fi password"
                    value={wifiPassword}
                    onChange={(e) => {
                      setWifiPassword(e.target.value);
                      setWifiSuccess(false);
                    }}
                    className="pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowWifiPassword(!showWifiPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    {showWifiPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              <Button
                onClick={() => {
                  setWifi.mutate(
                    { serialNumber, ssid: wifiSsid, password: wifiPassword },
                    {
                      onSuccess: () => {
                        setWifiSsid('');
                        setWifiPassword('');
                        setWifiSuccess(true);
                      },
                    }
                  );
                }}
                disabled={!wifiSsid.trim() || setWifi.isPending}
                variant="secondary"
                className="w-full"
              >
                {setWifi.isPending ? 'Setting Wi-Fi...' : 'Set Wi-Fi Credentials'}
              </Button>

              {wifiSuccess && (
                <p className="text-xs text-green-600 text-center">
                  Wi-Fi credentials set. Changes will take effect on next device sync.
                </p>
              )}
              {setWifi.isError && (
                <p className="text-xs text-red-600 text-center">
                  Failed to set Wi-Fi credentials. Please try again.
                </p>
              )}
            </div>
          </div>
        )}
    </div>
  );
}
